/** Simulação autoritativa de uma sala: o servidor decide tudo. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WebSocket } from 'ws';
import {
  DISCOVERIES,
  FUELS,
  ITEMS,
  NODES,
  SMELTS,
  buildDef,
  itemName,
  recipeById,
  toolTier,
} from '../shared/data.ts';
import {
  BUILD_RANGE,
  DIG_RANGE,
  GROW_BAND,
  GROW_MARGIN,
  MAP_H,
  MAP_W,
  digHeight,
  INTERACT_RANGE,
  MAX_CUT,
  PLAYER_COLORS,
  PLAYER_SPEED,
  SEA_LEVEL,
  TICK_MS,
} from '../shared/constants.ts';
import {
  TILE_FOREST,
  TILE_GRASS,
  TILE_HILL,
  TILE_ROCK,
  TILE_WATER,
  type ChatMsg,
  type ClientMsg,
  type FurnaceInfo,
  type Inventory,
  type NodeInfo,
  type PlayerInfo,
  type TerrainEdit,
  type TickMsg,
  type WelcomeMsg,
  type WorldMsg,
} from '../shared/types.ts';
import { generateWorld, type World } from '../shared/worldgen.ts';

interface SNode {
  id: number;
  type: string;
  x: number;
  y: number;
  gone: boolean;
  regrowAt: number;
}

interface SStruct {
  id: number;
  kind: string;
  x: number;
  y: number;
  items?: Inventory;
  furnace?: FurnaceInfo;
}

interface Waypoint {
  x: number;
  y: number;
}

/** Trecho de caminho compartilhado por andar-até e coletar. */
interface Route {
  /** Caminho em tiles (centros), já simplificado. Vazio/ausente = linha reta. */
  path?: Waypoint[];
  /** Índice do próximo ponto do caminho. */
  wi?: number;
  /** Ticks seguidos sem sair do lugar (para detectar que travou). */
  stuck?: number;
}

interface MoveIntent extends Route {
  mode: 'vec' | 'goto';
  dx: number;
  dy: number;
}

interface GatherJob extends Route {
  nodeId: number;
  progress: number;
}

/** Um corte de escavação ou um aterro em andamento. */
interface DigJob {
  x: number;
  y: number;
  fill: boolean;
  progress: number;
}

/** Vizinhança de 8 tiles para a busca de caminho. */
const NB: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

/** Fila de prioridade mínima (array binário) para o A*. */
class MinHeap {
  private ids: number[] = [];
  private pri: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  push(id: number, pri: number): void {
    const ids = this.ids;
    const pr = this.pri;
    ids.push(id);
    pr.push(pri);
    let i = ids.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (pr[p] <= pr[i]) break;
      [ids[p], ids[i]] = [ids[i], ids[p]];
      [pr[p], pr[i]] = [pr[i], pr[p]];
      i = p;
    }
  }

  pop(): number {
    const ids = this.ids;
    const pr = this.pri;
    const top = ids[0];
    const lastId = ids.pop() as number;
    const lastPri = pr.pop() as number;
    const n = ids.length;
    if (n > 0) {
      ids[0] = lastId;
      pr[0] = lastPri;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        if (l >= n) break;
        const r = l + 1;
        const c = r < n && pr[r] < pr[l] ? r : l;
        if (pr[c] >= pr[i]) break;
        [ids[c], ids[i]] = [ids[i], ids[c]];
        [pr[c], pr[i]] = [pr[i], pr[c]];
        i = c;
      }
    }
    return top;
  }
}

export interface SP {
  id: string;
  token: string;
  name: string;
  color: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
  move: MoveIntent | null;
  job: GatherJob | null;
  dig: DigJob | null;
  /** No barco: anda só na água. */
  boat: boolean;
  inv: Inventory;
  dirtyInv: boolean;
  lastChat: number;
}

interface SavedPlayer {
  name: string;
  inv: Inventory;
  x: number;
  y: number;
  boat?: boolean;
}

interface SaveFile {
  seed: number;
  /** Retângulo atual do mundo (o mapa cresce). */
  ox?: number;
  oy?: number;
  w?: number;
  h?: number;
  spawnX?: number;
  spawnY?: number;
  /** Tiles cavados: [índice, cortes]. */
  cuts?: [number, number][];
  /** Veios enterrados já encontrados (índices), para não nascerem de novo. */
  veins?: number[];
  /** Árvores plantadas por mudas: nascem de novo ao carregar a sala. */
  planted?: { id: number; x: number; y: number }[];
  nodes: { id: number; gone: boolean; regrowAt: number }[];
  structures: SStruct[];
  tech: string[];
  crafted: string[];
  players: Record<string, SavedPlayer>;
  chat: ChatMsg[];
}

const SAVE_DIR = join(process.cwd(), 'data', 'rooms');

export function clampName(name: unknown): string {
  const s = String(name ?? '')
    .replace(/[\u0000-\u001f<>]/g, '')
    .trim()
    .slice(0, 16);
  return s || 'Anônimo';
}

export function cleanRoom(id: string): string {
  return id
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 24);
}

export class Room {
  readonly id: string;
  seed: number;
  world: World;
  /** Canto do mundo na grade atual: muda quando o mapa cresce. */
  ox = 0;
  oy = 0;
  /** Nascimento em coordenadas do mundo (não muda ao crescer). */
  spawnX = Math.floor(MAP_W / 2);
  spawnY = Math.floor(MAP_H / 2);
  nodes = new Map<number, SNode>();
  /** Próximo id de recurso: árvores plantadas entram depois das do mapa. */
  private nextNodeId = 0;
  structures = new Map<number, SStruct>();
  players = new Map<string, SP>();
  tech = new Set<string>();
  crafted = new Set<string>();
  chat: ChatMsg[] = [];
  sockets = new Map<string, WebSocket>();
  dirtyNodes = new Set<number>();
  dirtyStructs = new Set<number>();
  dirtyMeta = false;
  nextStructId = 1;
  nextChatId = 1;
  savedPlayers: Record<string, SavedPlayer> = {};
  /** Cortes de escavação por tile (0 = chão original). */
  cuts: number[] = [];
  /** Chão original: aterrar nunca sobe acima disso. */
  private baseTiles: number[] = [];
  private baseHeights: number[] = [];
  /** Veios escondidos por índice de tile. */
  private buried = new Map<number, { type: string; depth: number; taken: boolean }>();
  /** Tiles do chão que mudaram desde o último tick. */
  private dirtyTerrain = new Set<number>();
  /** O mapa cresceu neste tick: o cliente precisa refazer o chão. */
  private dirtyWorld: WorldMsg | null = null;
  private saveTimer = 0;
  /** Tile livre (1) ou bloqueado (0): água, árvore de pé e construção sólida. */
  private walk = new Uint8Array(0);

  constructor(id: string) {
    this.id = cleanRoom(id) || 'colonia';
    const saved = this.load();
    this.seed = saved?.seed ?? Math.floor(Math.random() * 1_000_000_000);
    this.ox = saved?.ox ?? 0;
    this.oy = saved?.oy ?? 0;
    this.spawnX = saved?.spawnX ?? Math.floor(MAP_W / 2);
    this.spawnY = saved?.spawnY ?? Math.floor(MAP_H / 2);
    this.world = generateWorld(
      this.seed,
      saved?.w ?? MAP_W,
      saved?.h ?? MAP_H,
      this.ox,
      this.oy,
      this.spawnX,
      this.spawnY,
    );
    this.baseTiles = this.world.tiles.slice();
    this.baseHeights = this.world.heights.slice();
    this.cuts = new Array<number>(this.world.w * this.world.h).fill(0);
    for (const v of this.world.buried) {
      this.buried.set(v.y * this.world.w + v.x, { type: v.type, depth: v.depth, taken: false });
    }
    this.world.nodes.forEach((n) => {
      this.nodes.set(n.id, { id: n.id, type: n.type, x: n.x, y: n.y, gone: false, regrowAt: 0 });
    });
    if (saved) {
      for (const t of saved.planted ?? []) {
        // Árvores plantadas usam ids negativos: nunca colidem com o mapa.
        const id = t.id < 0 ? t.id : this.nextNodeId--;
        this.nodes.set(id, { id, type: 'tree', x: t.x, y: t.y, gone: false, regrowAt: 0 });
        this.nextNodeId = Math.min(this.nextNodeId, id - 1);
      }
      // Chão escavado: a mesma conta do corte reconstrói altura e cova.
      for (const [i, c] of saved.cuts ?? []) {
        if (!Number.isInteger(i) || i < 0 || i >= this.cuts.length) continue;
        const cut = Math.max(0, Math.min(MAX_CUT, Math.floor(c)));
        if (!cut) continue;
        this.cuts[i] = cut;
        this.world.heights[i] = digHeight(this.baseHeights[i], cut);
      }
      for (const i of saved.veins ?? []) {
        const v = this.buried.get(i);
        if (!v) continue;
        v.taken = true;
        this.world.tiles[i] = TILE_ROCK;
      }
      for (const s of saved.nodes) {
        const n = this.nodes.get(s.id);
        if (n) {
          n.gone = s.gone;
          n.regrowAt = s.regrowAt;
        }
      }
      for (const st of saved.structures) {
        this.structures.set(st.id, st);
        this.nextStructId = Math.max(this.nextStructId, st.id + 1);
      }
      for (const t of saved.tech) this.tech.add(t);
      for (const c of saved.crafted) this.crafted.add(c);
      this.chat = saved.chat.slice(-40);
      this.nextChatId = this.chat.length + 1;
      this.savedPlayers = saved.players ?? {};
    }
    this.buildWalk();
  }

  // ---------- colisão ----------

  /** Monta a grade de colisão de uma vez (consultar tile a tile seria caro no
   *  tick: `walkable` roda várias vezes por jogador por segundo). */
  private buildWalk(): void {
    const n = this.world.w * this.world.h;
    const walk = new Uint8Array(n);
    for (let i = 0; i < n; i++) walk[i] = this.world.tiles[i] === TILE_WATER ? 0 : 1;
    for (const node of this.nodes.values()) {
      if (node.type === 'tree' && !node.gone) walk[node.y * this.world.w + node.x] = 0;
    }
    for (const st of this.structures.values()) {
      if (buildDef(st.kind)?.blocks) walk[st.y * this.world.w + st.x] = 0;
    }
    this.walk = walk;
  }

  /** Recalcula a colisão de um tile depois de colher, nascer ou construir. */
  private refreshWalk(tx: number, ty: number): void {
    if (tx < 0 || ty < 0 || tx >= this.world.w || ty >= this.world.h) return;
    let free = this.tileAt(tx + 0.5, ty + 0.5) !== TILE_WATER;
    if (free) {
      const st = this.structAt(tx, ty);
      if (st && buildDef(st.kind)?.blocks) free = false;
    }
    if (free) {
      const node = this.nodeAt(tx, ty);
      if (node && !node.gone && node.type === 'tree') free = false;
    }
    this.walk[ty * this.world.w + tx] = free ? 1 : 0;
  }

  // ---------- persistência ----------

  private file(): string {
    return join(SAVE_DIR, `${this.id}.json`);
  }

  private load(): SaveFile | null {
    const f = this.file();
    if (!existsSync(f)) return null;
    try {
      const data = JSON.parse(readFileSync(f, 'utf8')) as SaveFile;
      if (!data || typeof data.seed !== 'number' || !Array.isArray(data.nodes)) return null;
      return data;
    } catch {
      return null;
    }
  }

  save(): void {
    const players: Record<string, SavedPlayer> = { ...this.savedPlayers };
    for (const p of this.players.values()) {
      players[p.token] = { name: p.name, inv: p.inv, x: p.x, y: p.y, boat: p.boat };
    }
    this.savedPlayers = players;
    const cuts: [number, number][] = [];
    for (let i = 0; i < this.cuts.length; i++) if (this.cuts[i] > 0) cuts.push([i, this.cuts[i]]);
    const veins: number[] = [];
    for (const [i, v] of this.buried) if (v.taken) veins.push(i);
    const planted: { id: number; x: number; y: number }[] = [];
    for (const n of this.nodes.values()) {
      if (n.id < 0) planted.push({ id: n.id, x: n.x, y: n.y });
    }
    const payload: SaveFile = {
      seed: this.seed,
      ox: this.ox,
      oy: this.oy,
      w: this.world.w,
      h: this.world.h,
      spawnX: this.spawnX,
      spawnY: this.spawnY,
      cuts,
      veins,
      planted,
      nodes: [...this.nodes.values()].map((n) => ({ id: n.id, gone: n.gone, regrowAt: n.regrowAt })),
      structures: [...this.structures.values()],
      tech: [...this.tech],
      crafted: [...this.crafted],
      players,
      chat: this.chat.slice(-40),
    };
    try {
      mkdirSync(dirname(this.file()), { recursive: true });
      writeFileSync(this.file(), JSON.stringify(payload));
    } catch (err) {
      console.error('falha ao salvar sala', this.id, err);
    }
  }

  // ---------- mundo ----------

  tileAt(x: number, y: number): number {
    const tx = Math.floor(x);
    const ty = Math.floor(y);
    if (tx < 0 || ty < 0 || tx >= this.world.w || ty >= this.world.h) return -1;
    return this.world.tiles[ty * this.world.w + tx];
  }

  nodeAt(tx: number, ty: number): SNode | undefined {
    for (const n of this.nodes.values()) {
      if (n.x === tx && n.y === ty) return n;
    }
    return undefined;
  }

  structAt(tx: number, ty: number): SStruct | undefined {
    for (const s of this.structures.values()) {
      if (s.x === tx && s.y === ty) return s;
    }
    return undefined;
  }

  walkable(x: number, y: number): boolean {
    return this.freeAt(x, y, false);
  }

  /** Passagem livre para quem anda a pé ou no barco. */
  private freeAt(x: number, y: number, boat: boolean): boolean {
    const tx = Math.floor(x);
    const ty = Math.floor(y);
    if (tx < 0 || ty < 0 || tx >= this.world.w || ty >= this.world.h) return false;
    const i = ty * this.world.w + tx;
    return boat ? this.world.tiles[i] === TILE_WATER : this.walk[i] === 1;
  }

  // ---------- caminho ----------

  /** Tile livre mais próximo de (tx, ty), em anéis de 1 em 1. Serve para
   *  clicar na água ou numa árvore e ainda assim andar até a margem. */
  private nearestFree(tx: number, ty: number, boat: boolean): Waypoint | null {
    const w = this.world.w;
    const h = this.world.h;
    for (let r = 0; r <= 6; r++) {
      let best: Waypoint | null = null;
      let bestD = Infinity;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const x = tx + dx;
          const y = ty + dy;
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          if (!this.freeAt(x + 0.5, y + 0.5, boat)) continue;
          const d = Math.abs(dx) + Math.abs(dy);
          if (d < bestD) {
            bestD = d;
            best = { x: x + 0.5, y: y + 0.5 };
          }
        }
      }
      if (best) return best;
    }
    return null;
  }

  /** A* em 8 direções, sem cortar quina. Devolve centros de tile até o destino. */
  private astar(sx: number, sy: number, tx: number, ty: number, boat: boolean): Waypoint[] | null {
    const w = this.world.w;
    const h = this.world.h;
    const start = sy * w + sx;
    const goal = ty * w + tx;
    if (start === goal) return [];
    if (!this.freeAt(tx + 0.5, ty + 0.5, boat)) return null;
    const n = w * h;
    const g = new Float32Array(n).fill(1e9);
    const came = new Int32Array(n).fill(-1);
    const closed = new Uint8Array(n);
    const open = new MinHeap();
    const heur = (i: number): number => {
      const dx = Math.abs((i % w) - tx);
      const dy = Math.abs(((i / w) | 0) - ty);
      return dx + dy + (Math.SQRT2 - 2) * Math.min(dx, dy);
    };
    g[start] = 0;
    open.push(start, heur(start));
    let guard = 0;
    while (open.size) {
      const cur = open.pop();
      if (closed[cur]) continue;
      if (cur === goal) break;
      closed[cur] = 1;
      if (++guard > 20000) return null;
      const cx = cur % w;
      const cy = (cur / w) | 0;
      for (const [dx, dy] of NB) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny * w + nx;
        if (!this.freeAt(nx + 0.5, ny + 0.5, boat)) continue;
        if (
          dx !== 0 &&
          dy !== 0 &&
          (!this.freeAt(nx + 0.5, cy + 0.5, boat) || !this.freeAt(cx + 0.5, ny + 0.5, boat))
        )
          continue;
        const ng = g[cur] + (dx !== 0 && dy !== 0 ? Math.SQRT2 : 1);
        if (ng + 1e-4 < g[ni]) {
          g[ni] = ng;
          came[ni] = cur;
          open.push(ni, ng + heur(ni));
        }
      }
    }
    if (came[goal] === -1) return null;
    const pts: Waypoint[] = [];
    for (let i = goal; i !== start; i = came[i]) {
      if (i < 0) return null;
      pts.push({ x: (i % w) + 0.5, y: ((i / w) | 0) + 0.5 });
    }
    pts.reverse();
    return pts;
  }

  /** A linha entre dois pontos passa só por tiles livres? */
  private clearLine(x0: number, y0: number, x1: number, y1: number, boat: boolean): boolean {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 0.2));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      if (!this.freeAt(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, boat)) return false;
    }
    return true;
  }

  /** Corta os pontos do A* que não precisam: sem isso ele anda em zigue-zague
   *  de tile em tile. */
  private simplify(px: number, py: number, pts: Waypoint[], boat: boolean): Waypoint[] {
    const out: Waypoint[] = [];
    let cx = px;
    let cy = py;
    let i = 0;
    while (i < pts.length) {
      let j = pts.length - 1;
      while (j > i && !this.clearLine(cx, cy, pts[j].x, pts[j].y, boat)) j--;
      out.push(pts[j]);
      cx = pts[j].x;
      cy = pts[j].y;
      i = j + 1;
    }
    return out;
  }

  /** Caminho andável do ponto atual até (x, y), ou null se não houver. */
  private routeTo(px: number, py: number, x: number, y: number, boat: boolean): Waypoint[] | null {
    const goal = this.nearestFree(Math.floor(x), Math.floor(y), boat);
    if (!goal) return null;
    const start = this.nearestFree(Math.floor(px), Math.floor(py), boat);
    if (!start) return null;
    const path = this.astar(
      Math.floor(start.x),
      Math.floor(start.y),
      Math.floor(goal.x),
      Math.floor(goal.y),
      boat,
    );
    if (!path) return null;
    return this.simplify(px, py, path, boat);
  }

  /** Segue o caminho guardado em `r`. Devolve se está andando, chegou ou travou. */
  private follow(p: SP, r: Route, dt: number): 'moving' | 'arrived' | 'blocked' {
    const path = r.path;
    if (!path || !path.length) return 'arrived';
    let wi = r.wi ?? 0;
    while (wi < path.length) {
      const wp = path[wi];
      const dx = wp.x - p.x;
      const dy = wp.y - p.y;
      if (Math.hypot(dx, dy) > 0.16) {
        const bx = p.x;
        const by = p.y;
        this.step(p, dx, dy, dt);
        if (Math.hypot(p.x - bx, p.y - by) < 1e-4) {
          r.stuck = (r.stuck ?? 0) + 1;
          return (r.stuck ?? 0) >= 3 ? 'blocked' : 'moving';
        }
        r.stuck = 0;
        r.wi = wi;
        return 'moving';
      }
      wi++;
      r.wi = wi;
    }
    return 'arrived';
  }

  // ---------- jogadores ----------

  addPlayer(token: string, name: string, ws: WebSocket): SP {
    const existing = [...this.players.values()].find((p) => p.token === token);
    if (existing) {
      // Reconexão: retoma o personagem.
      this.sockets.set(existing.id, ws);
      existing.name = name;
      existing.dirtyInv = true;
      this.dirtyMeta = true;
      return existing;
    }
    const saved = this.savedPlayers[token];
    const id = token;
    let x = this.world.spawn.x + 0.5;
    let y = this.world.spawn.y + 0.5;
    let boat = false;
    if (saved && Number.isFinite(saved.x) && this.freeAt(saved.x, saved.y, !!saved.boat)) {
      x = saved.x;
      y = saved.y;
      boat = !!saved.boat;
    }
    const colorIdx = Math.abs(hashString(token)) % PLAYER_COLORS.length;
    const p: SP = {
      id,
      token,
      name,
      color: PLAYER_COLORS[colorIdx],
      x,
      y,
      dx: 0,
      dy: 1,
      move: null,
      job: null,
      dig: null,
      boat,
      inv: saved ? { ...saved.inv } : {},
      dirtyInv: true,
      lastChat: 0,
    };
    this.players.set(id, p);
    this.sockets.set(id, ws);
    this.dirtyMeta = true;
    this.systemChat(`${name} entrou na colônia.`);
    return p;
  }

  removeSocket(ws: WebSocket): void {
    for (const [id, s] of this.sockets) {
      if (s === ws) {
        this.sockets.delete(id);
        const p = this.players.get(id);
        if (p) {
          this.savedPlayers[p.token] = { name: p.name, inv: p.inv, x: p.x, y: p.y, boat: p.boat };
          this.save();
          this.systemChat(`${p.name} saiu.`);
          this.players.delete(id);
          this.dirtyMeta = true;
        }
        return;
      }
    }
  }

  socketFor(id: string): WebSocket | undefined {
    return this.sockets.get(id);
  }

  playerInfo(p: SP): PlayerInfo {
    const act = p.dig
      ? { kind: 'dig' as const, nodeId: -1, progress: p.dig.progress, x: p.dig.x, y: p.dig.y }
      : p.job
        ? { kind: 'gather' as const, nodeId: p.job.nodeId, progress: p.job.progress }
        : null;
    return {
      id: p.id,
      name: p.name,
      color: p.color,
      x: p.x,
      y: p.y,
      dx: p.dx,
      dy: p.dy,
      moving: !!p.move || !!p.job || !!p.dig,
      boat: p.boat,
      act,
    };
  }

  welcomeFor(p: SP): WelcomeMsg {
    return {
      t: 'welcome',
      youId: p.id,
      roomId: this.id,
      seed: this.seed,
      w: this.world.w,
      h: this.world.h,
      ox: this.ox,
      oy: this.oy,
      spawnX: this.spawnX,
      spawnY: this.spawnY,
      tiles: this.world.tiles,
      heights: this.world.heights,
      cuts: this.cuts,
      nodes: [...this.nodes.values()].map((n) => ({ ...n })),
      structures: [...this.structures.values()].map((s) => ({ ...s })),
      players: [...this.players.values()].map((q) => this.playerInfo(q)),
      inv: p.inv,
      tech: [...this.tech],
      era: this.era(),
      objective: this.objective(),
      chat: this.chat,
      serverTime: Date.now(),
    };
  }

  // ---------- progressão ----------

  era(): number {
    let era = 0;
    for (const d of this.tech) era = Math.max(era, DISCOVERIES[d]?.era ?? 0);
    return era;
  }

  unlock(d: string, by?: SP): void {
    if (this.tech.has(d) || !DISCOVERIES[d]) return;
    this.tech.add(d);
    this.dirtyMeta = true;
    const label = DISCOVERIES[d].name;
    const who = by ? `${by.name} descobriu` : 'Descoberto';
    this.broadcastToast(`${who}: ${label}!`, 'good');
    this.systemChat(`${who} ${label}.`);
  }

  objective(): string {
    if (!this.tech.has('tools_stone')) {
      return 'Cate pedra, gravetos e fibra. Aperte C e faça uma corda e uma machadinha.';
    }
    if (!this.hasStructure('workbench')) {
      return 'Derrube árvores com a machadinha e construa uma bancada (B).';
    }
    if (!this.tech.has('fire')) {
      return 'Construa uma fogueira (B): com ela você faz carvão vegetal.';
    }
    if (!this.tech.has('ceramics')) {
      return 'Junte 12 pedras e 5 argilas (margem do rio) e construa um forno (B).';
    }
    if (!this.tech.has('copper')) {
      return 'Minere cobre nas rochas verdes. Cave fundo no morro: os veios maiores ficam embaixo.';
    }
    return 'Cobre dominado. Faça fios e o martelo — ferro e eletricidade são a próxima fase.';
  }

  hasStructure(kind: string): boolean {
    for (const s of this.structures.values()) if (s.kind === kind) return true;
    return false;
  }

  nearStation(p: SP, kind: string): boolean {
    for (const s of this.structures.values()) {
      if (s.kind !== kind) continue;
      if (Math.hypot(s.x + 0.5 - p.x, s.y + 0.5 - p.y) <= INTERACT_RANGE + 0.8) return true;
    }
    return false;
  }

  // ---------- inventário ----------

  addItem(p: SP, item: string, count: number): void {
    p.inv[item] = (p.inv[item] ?? 0) + count;
    p.dirtyInv = true;
  }

  has(p: SP, cost: Record<string, number>): boolean {
    return Object.entries(cost).every(([id, n]) => (p.inv[id] ?? 0) >= n);
  }

  pay(p: SP, cost: Record<string, number>): void {
    for (const [id, n] of Object.entries(cost)) {
      const left = (p.inv[id] ?? 0) - n;
      if (left > 0) p.inv[id] = left;
      else delete p.inv[id];
    }
    p.dirtyInv = true;
  }

  // ---------- ações ----------

  toast(p: SP, text: string, kind: 'good' | 'bad' | 'info' = 'info'): void {
    const ws = this.sockets.get(p.id);
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'toast', text, kind }));
  }

  broadcastToast(text: string, kind: 'good' | 'bad' | 'info' = 'info'): void {
    const msg = JSON.stringify({ t: 'toast', text, kind });
    for (const ws of this.sockets.values()) if (ws.readyState === 1) ws.send(msg);
  }

  systemChat(text: string): void {
    const entry: ChatMsg = { id: this.nextChatId++, from: '', color: '', text, ts: Date.now() };
    this.chat.push(entry);
    if (this.chat.length > 60) this.chat.shift();
    const payload = JSON.stringify({ t: 'chat', from: entry.from, color: entry.color, text: entry.text, ts: entry.ts });
    for (const ws of this.sockets.values()) if (ws.readyState === 1) ws.send(payload);
  }

  say(p: SP, text: string): void {
    const now = Date.now();
    if (now - p.lastChat < 600) return;
    p.lastChat = now;
    const clean = String(text ?? '')
      .replace(/[\u0000-\u001f]/g, ' ')
      .trim()
      .slice(0, 160);
    if (!clean) return;
    const entry: ChatMsg = {
      id: this.nextChatId++,
      from: p.name,
      color: p.color,
      text: clean,
      ts: now,
    };
    this.chat.push(entry);
    if (this.chat.length > 60) this.chat.shift();
    const payload = JSON.stringify({ t: 'chat', from: entry.from, color: entry.color, text: entry.text, ts: entry.ts });
    for (const ws of this.sockets.values()) if (ws.readyState === 1) ws.send(payload);
  }

  move(p: SP, dx: number, dy: number): void {
    const len = Math.hypot(dx, dy);
    if (!Number.isFinite(len)) return;
    if (len < 0.01) {
      if (p.move?.mode === 'vec') p.move = null;
      return;
    }
    p.job = null;
    p.dig = null;
    p.move = { mode: 'vec', dx: dx / len, dy: dy / len };
  }

  goto(p: SP, x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < 0 || y < 0 || x >= this.world.w || y >= this.world.h) return;
    p.job = null;
    p.dig = null;
    const path = this.routeTo(p.x, p.y, x, y, p.boat);
    if (!path) {
      p.move = null;
      this.toast(p, 'Não tem caminho até aí.', 'bad');
      return;
    }
    const end = path.length ? path[path.length - 1] : { x, y };
    p.move = { mode: 'goto', dx: end.x, dy: end.y, path, wi: 0, stuck: 0 };
  }

  /** Entra ou sai do barco. O barco fica no inventário: não se perde na água. */
  toggleBoat(p: SP): void {
    this.stop(p);
    if (p.boat) {
      const spot = this.nearestFree(Math.floor(p.x), Math.floor(p.y), false);
      if (!spot || Math.hypot(spot.x - p.x, spot.y - p.y) > 3.2) {
        this.toast(p, 'Precisa de terra por perto para desembarcar.', 'bad');
        return;
      }
      p.x = spot.x;
      p.y = spot.y;
      p.boat = false;
      this.toast(p, 'Você desceu do barco.', 'good');
      return;
    }
    if ((p.inv.boat ?? 0) <= 0) {
      this.toast(p, 'Você não tem barco. Fabrique um na bancada.', 'bad');
      return;
    }
    const spot = this.nearestFree(Math.floor(p.x), Math.floor(p.y), true);
    if (!spot || Math.hypot(spot.x - p.x, spot.y - p.y) > 3.2) {
      this.toast(p, 'Chegue perto da água para entrar no barco.', 'bad');
      return;
    }
    p.x = spot.x;
    p.y = spot.y;
    p.boat = true;
    this.toast(p, 'Barco na água. Ande pelo mar e aperte V para descer numa ilha.', 'good');
  }

  stop(p: SP): void {
    p.job = null;
    p.dig = null;
    p.move = null;
  }

  gather(p: SP, nodeId: number): void {
    if (p.boat) {
      this.toast(p, 'Desça do barco (V) para coletar.', 'bad');
      return;
    }
    const node = this.nodes.get(nodeId);
    if (!node) return;
    if (node.gone) {
      this.toast(
        p,
        node.regrowAt > 0 ? 'Esse recurso foi coletado. Ele volta a crescer.' : 'Isso não volta mais.',
        'bad',
      );
      return;
    }
    const def = NODES[node.type];
    if (!def) return;
    if (def.tool) {
      const tier = toolTier(p.inv, def.tool);
      if (tier < def.tier) {
        this.toast(p, `Precisa de ${toolLabel(def.tool, def.tier)}.`, 'bad');
        return;
      }
    }
    if (Math.hypot(node.x + 0.5 - p.x, node.y + 0.5 - p.y) > 30) {
      this.toast(p, 'Recurso longe demais — ande até perto dele.', 'bad');
      return;
    }
    p.move = null;
    p.dig = null;
    // Coletar também anda: sem caminho o personagem travava na árvore vizinha.
    p.job = { nodeId, progress: 0, path: this.routeTo(p.x, p.y, node.x + 0.5, node.y + 0.5, false) ?? undefined, wi: 0, stuck: 0 };
  }

  // ---------- edição do terreno ----------

  /** Começa a cavar (ou aterrar) um tile. O corte acontece ao fim do golpe. */
  private startTerrain(p: SP, x: number, y: number, fill: boolean): void {
    if (p.boat) {
      this.toast(p, 'Desça do barco (V) para mexer no chão.', 'bad');
      return;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y)) return;
    if (x < 0 || y < 0 || x >= this.world.w || y >= this.world.h) return;
    if (p.dig) return;
    const i = y * this.world.w + x;
    const tile = this.world.tiles[i];
    if (tile === TILE_WATER) {
      this.toast(p, 'Não dá para mexer no chão da água.', 'bad');
      return;
    }
    if (Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) > DIG_RANGE) {
      this.toast(p, 'Chegue mais perto do chão.', 'bad');
      return;
    }
    const node = this.nodeAt(x, y);
    if (node && !node.gone) {
      this.toast(p, 'Tem um recurso aí. Colete antes.', 'bad');
      return;
    }
    if (this.structAt(x, y)) {
      this.toast(p, 'Tem uma construção aí.', 'bad');
      return;
    }
    const cut = this.cuts[i];
    if (fill) {
      if (cut <= 0) {
        this.toast(p, 'Este chão já está no nível original.', 'bad');
        return;
      }
      if ((p.inv.soil ?? 0) <= 0) {
        this.toast(p, 'Falta terra. Escave em chão macio para juntar.', 'bad');
        return;
      }
      this.pay(p, { soil: 1 });
    } else {
      if (cut >= MAX_CUT) {
        this.toast(p, 'A cova já está funda. Aterre para cavar de novo.', 'bad');
        return;
      }
      if (digHeight(this.baseHeights[i], cut + 1) < SEA_LEVEL + 0.02) {
        this.toast(p, 'Aqui não cavo mais fundo: a água entraria.', 'bad');
        return;
      }
      if (tile === TILE_ROCK && toolTier(p.inv, 'pickaxe') < 1) {
        this.toast(p, 'Rocha precisa de picareta de pedra.', 'bad');
        return;
      }
      const vein = this.buried.get(i);
      if (vein && !vein.taken && cut + 1 === vein.depth) {
        if (toolTier(p.inv, 'pickaxe') < 1) {
          this.toast(p, 'Bateu em minério: precisa de picareta de pedra.', 'bad');
          return;
        }
        if (vein.type === 'iron' && toolTier(p.inv, 'pickaxe') < 3) {
          this.toast(p, 'Ferro duro demais: precisa de picareta de bronze.', 'bad');
          return;
        }
      }
    }
    p.move = null;
    p.job = null;
    p.dig = { x, y, fill, progress: 0 };
  }

  dig(p: SP, x: number, y: number): void {
    this.startTerrain(p, x, y, false);
  }

  fill(p: SP, x: number, y: number): void {
    this.startTerrain(p, x, y, true);
  }

  /** Planta uma muda: nasce uma árvore nova, ou o toco volta a crescer. */
  plant(p: SP, x: number, y: number): void {
    if (p.boat) {
      this.toast(p, 'Desça do barco (V) para plantar.', 'bad');
      return;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y)) return;
    if (x < 0 || y < 0 || x >= this.world.w || y >= this.world.h) return;
    if ((p.inv.sapling ?? 0) <= 0) {
      this.toast(p, 'Falta muda. Derrube árvores para juntar.', 'bad');
      return;
    }
    if (Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) > DIG_RANGE) {
      this.toast(p, 'Chegue mais perto do chão.', 'bad');
      return;
    }
    if (Math.abs(x + 0.5 - p.x) < 0.5 && Math.abs(y + 0.5 - p.y) < 0.5) {
      this.toast(p, 'Saia de cima do tile.', 'bad');
      return;
    }
    const i = y * this.world.w + x;
    const base = this.baseTiles[i];
    if (base !== TILE_GRASS && base !== TILE_FOREST && base !== TILE_HILL) {
      this.toast(p, 'Árvore só nasce em campo, floresta ou morro.', 'bad');
      return;
    }
    if (this.cuts[i] > 0) {
      this.toast(p, 'Aterre a cova antes de plantar.', 'bad');
      return;
    }
    if (this.structAt(x, y)) {
      this.toast(p, 'Tem uma construção aí.', 'bad');
      return;
    }
    const node = this.nodeAt(x, y);
    if (node && !node.gone) {
      this.toast(p, 'Já tem um recurso aí.', 'bad');
      return;
    }
    if (node && node.type !== 'tree') {
      this.toast(p, 'Esse chão já deu pedra e não volta.', 'bad');
      return;
    }
    this.pay(p, { sapling: 1 });
    if (node) {
      node.gone = false;
      node.regrowAt = 0;
      this.dirtyNodes.add(node.id);
    } else {
      const id = this.nextNodeId++;
      this.nodes.set(id, { id, type: 'tree', x, y, gone: false, regrowAt: 0 });
      this.dirtyNodes.add(id);
    }
    this.refreshWalk(x, y);
    this.toast(p, 'Muda plantada. Nasceu uma árvore.', 'good');
  }

  private tickDig(p: SP, dt: number): void {
    const d = p.dig;
    if (!d) return;
    p.dx = d.x + 0.5 - p.x;
    p.dy = d.y + 0.5 - p.y;
    d.progress = Math.min(1, d.progress + dt * (d.fill ? 1.7 : 1.05));
    if (d.progress < 1) return;
    p.dig = null;
    if (d.fill) this.applyFill(p, d.x, d.y);
    else this.applyCut(p, d.x, d.y);
  }

  /** Um corte: o chão desce, sai terra ou pedra, e o veio pode aparecer. */
  private applyCut(p: SP, x: number, y: number): void {
    const i = y * this.world.w + x;
    const cut = this.cuts[i];
    if (cut >= MAX_CUT) return;
    const tile = this.world.tiles[i];
    const vein = this.buried.get(i);
    const hitVein = !!vein && !vein.taken && cut + 1 === vein.depth;
    this.cuts[i] = cut + 1;
    this.world.heights[i] = digHeight(this.baseHeights[i], cut + 1);
    if (tile === TILE_ROCK) this.addItem(p, 'stone', 1);
    else this.addItem(p, 'soil', 1);
    if (hitVein && vein) {
      vein.taken = true;
      this.world.tiles[i] = TILE_ROCK;
      const def = NODES[vein.type];
      const drop = def?.yields[0];
      // Veio fundo é maior: rende 2 a 3 vezes mais que um veio de superfície.
      const bonus = vein.depth >= 6 ? 3 : vein.depth >= 3 ? 2 : 1;
      if (drop) {
        const count = drop.count * bonus;
        this.addItem(p, drop.item, count);
        this.toast(p, `Veio encontrado: +${count} ${itemName(drop.item)}!`, 'good');
      }
      this.systemChat(`${p.name} achou ${def?.name ?? vein.type} ao cavar.`);
    } else if (tile === TILE_ROCK) {
      this.toast(p, '+1 Pedra', 'good');
    } else {
      this.toast(p, '+1 Terra', 'good');
    }
    // Prospecção: no primeiro corte, avisa se tem veio escondido por perto.
    // Sem isso o jogador cava no escuro e nunca descobre onde procurar.
    if (!hitVein && cut === 0) {
      const near = this.nearbyVein(x, y);
      if (near) {
        const where = near.depth > 3 ? 'no fundo' : 'por perto';
        this.toast(p, `Sinal de ${NODES[near.type]?.name ?? near.type} ${where}. Cave ao redor.`, 'info');
      }
    }
    this.dirtyTerrain.add(i);
    this.refreshWalk(x, y);
  }

  /** Veio escondido mais próximo (até 2 tiles) e a profundidade dele. */
  private nearbyVein(x: number, y: number): { type: string; depth: number } | null {
    let best: { type: string; depth: number } | null = null;
    let bestD = 99;
    for (const [i, v] of this.buried) {
      if (v.taken) continue;
      const vx = i % this.world.w;
      const vy = (i / this.world.w) | 0;
      const d = Math.max(Math.abs(vx - x), Math.abs(vy - y));
      if (d === 0 || d > 2) continue;
      if (d < bestD) {
        bestD = d;
        best = { type: v.type, depth: v.depth };
      }
    }
    return best;
  }

  /** Devolve um corte de terra: o chão sobe até o nível original. */
  private applyFill(p: SP, x: number, y: number): void {
    const i = y * this.world.w + x;
    const cut = this.cuts[i];
    if (cut <= 0) return;
    this.cuts[i] = cut - 1;
    this.world.heights[i] = digHeight(this.baseHeights[i], cut - 1);
    if (cut - 1 === 0) this.world.tiles[i] = this.baseTiles[i];
    this.dirtyTerrain.add(i);
    this.refreshWalk(x, y);
    this.toast(p, cut - 1 === 0 ? 'Chão aterrado.' : 'Mais um pouco de terra.', 'good');
  }

  craft(p: SP, recipeId: string): void {
    const r = recipeById(recipeId);
    if (!r) return;
    if (r.requires && !r.requires.every((d) => this.tech.has(d))) {
      this.toast(p, 'Essa receita ainda não foi descoberta.', 'bad');
      return;
    }
    if (r.station && !this.nearStation(p, r.station)) {
      this.toast(p, `Precisa de ${stationName(r.station)} por perto.`, 'bad');
      return;
    }
    if (!this.has(p, r.cost)) {
      this.toast(p, 'Faltam materiais.', 'bad');
      return;
    }
    this.pay(p, r.cost);
    this.addItem(p, r.out.item, r.out.count);
    this.crafted.add(r.out.item);
    if (r.unlock) this.unlock(r.unlock, p);
    if (r.out.item === 'copper_bar') this.unlock('copper', p);
    this.toast(p, `+${r.out.count} ${itemName(r.out.item)}`, 'good');
  }

  build(p: SP, kind: string, x: number, y: number): void {
    const def = buildDef(kind);
    if (!def) return;
    if (p.boat) {
      this.toast(p, 'Desça do barco (V) para construir.', 'bad');
      return;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y)) return;
    if (def.requires && !def.requires.every((d) => this.tech.has(d))) {
      this.toast(p, 'Você ainda não sabe construir isso.', 'bad');
      return;
    }
    if (Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) > BUILD_RANGE) {
      this.toast(p, 'Longe demais para construir ali.', 'bad');
      return;
    }
    const t = this.tileAt(x, y);
    if (t < 0 || t === TILE_WATER) {
      this.toast(p, 'Não dá para construir na água.', 'bad');
      return;
    }
    if (this.structAt(x, y)) {
      this.toast(p, 'Já existe algo nesse tile.', 'bad');
      return;
    }
    const node = this.nodeAt(x, y);
    if (node && !node.gone) {
      this.toast(p, 'Tem um recurso aí. Colete antes de construir.', 'bad');
      return;
    }
    if (Math.abs(x + 0.5 - p.x) < 0.5 && Math.abs(y + 0.5 - p.y) < 0.5) {
      this.toast(p, 'Você está em cima do tile.', 'bad');
      return;
    }
    if (!this.has(p, def.cost)) {
      this.toast(p, `Faltam materiais: ${costLabel(def.cost)}.`, 'bad');
      return;
    }
    this.pay(p, def.cost);
    const st: SStruct = { id: this.nextStructId++, kind, x, y };
    if (def.storage) st.items = {};
    if (def.furnace) {
      st.furnace = { input: null, inputN: 0, fuel: null, fuelN: 0, out: null, outN: 0, progress: 0 };
    }
    this.structures.set(st.id, st);
    this.dirtyStructs.add(st.id);
    this.refreshWalk(x, y);
    if (def.unlock) this.unlock(def.unlock, p);
    this.toast(p, `${def.name} construída.`, 'good');
  }

  demolish(p: SP, sid: number): void {
    const st = this.structures.get(sid);
    if (!st) return;
    if (Math.hypot(st.x + 0.5 - p.x, st.y + 0.5 - p.y) > BUILD_RANGE) {
      this.toast(p, 'Longe demais para demolir.', 'bad');
      return;
    }
    const def = buildDef(st.kind);
    if (!def) return;
    // Devolve metade dos materiais.
    for (const [id, n] of Object.entries(def.cost)) this.addItem(p, id, Math.max(1, Math.floor(n / 2)));
    if (st.items) for (const [id, n] of Object.entries(st.items)) this.addItem(p, id, n);
    if (st.furnace) {
      if (st.furnace.input) this.addItem(p, st.furnace.input, st.furnace.inputN);
      if (st.furnace.fuel) this.addItem(p, st.furnace.fuel, st.furnace.fuelN);
      if (st.furnace.out) this.addItem(p, st.furnace.out, st.furnace.outN);
    }
    this.structures.delete(sid);
    this.dirtyStructs.add(sid);
    this.refreshWalk(st.x, st.y);
    this.toast(p, `${def.name} demolida; metade dos materiais voltou.`);
  }

  furnaceAction(p: SP, sid: number, op: 'load' | 'take', item?: string): void {
    const st = this.structures.get(sid);
    if (!st?.furnace) return;
    const def = buildDef(st.kind);
    if (!def || Math.hypot(st.x + 0.5 - p.x, st.y + 0.5 - p.y) > INTERACT_RANGE + 0.8) return;
    const f = st.furnace;
    if (op === 'take') {
      if (!f.out || f.outN <= 0) return;
      this.addItem(p, f.out, f.outN);
      f.out = null;
      f.outN = 0;
      this.dirtyStructs.add(sid);
      return;
    }
    if (!item) return;
    if ((p.inv[item] ?? 0) <= 0) return;
    if (FUELS.has(item)) {
      if (f.fuel && f.fuel !== item && f.fuelN > 0) {
        this.toast(p, 'Esvazie o combustível atual antes de trocar.', 'bad');
        return;
      }
      f.fuel = item;
      f.fuelN += 1;
    } else if (SMELTS[item]) {
      if (f.input && f.input !== item && f.inputN > 0) {
        this.toast(p, 'Termine a fornada atual antes de trocar o minério.', 'bad');
        return;
      }
      f.input = item;
      f.inputN += 1;
    } else {
      this.toast(p, 'O forno só aceita minério de cobre, argila ou combustível.', 'bad');
      return;
    }
    this.pay(p, { [item]: 1 });
    this.dirtyStructs.add(sid);
  }

  chestAction(p: SP, sid: number, op: 'deposit' | 'withdraw', item: string, count?: number): void {
    const st = this.structures.get(sid);
    if (!st?.items) return;
    const def = buildDef(st.kind);
    if (!def || Math.hypot(st.x + 0.5 - p.x, st.y + 0.5 - p.y) > INTERACT_RANGE + 0.8) return;
    const n = Math.max(1, Math.min(99, Math.floor(count ?? 1)));
    if (op === 'deposit') {
      const have = p.inv[item] ?? 0;
      if (have <= 0) return;
      const move = Math.min(n, have);
      this.pay(p, { [item]: move });
      st.items[item] = (st.items[item] ?? 0) + move;
    } else {
      const have = st.items[item] ?? 0;
      if (have <= 0) return;
      const move = Math.min(n, have);
      st.items[item] = have - move;
      if (st.items[item] <= 0) delete st.items[item];
      this.addItem(p, item, move);
    }
    this.dirtyStructs.add(sid);
  }

  // ---------- crescimento do mapa ----------

  /** Chegou perto da borda: o mundo ganha uma faixa nova daquele lado. */
  private maybeGrow(): void {
    let addL = 0;
    let addT = 0;
    let addR = 0;
    let addB = 0;
    for (const p of this.players.values()) {
      if (p.x < GROW_MARGIN) addL = GROW_BAND;
      if (p.y < GROW_MARGIN) addT = GROW_BAND;
      if (p.x > this.world.w - GROW_MARGIN) addR = GROW_BAND;
      if (p.y > this.world.h - GROW_MARGIN) addB = GROW_BAND;
    }
    if (!addL && !addT && !addR && !addB) return;
    this.grow(addL, addT, addR, addB);
  }

  /** Refaz o mundo num retângulo maior e muda tudo junto para a nova grade. */
  private grow(addL: number, addT: number, addR: number, addB: number): void {
    const ow = this.world.w;
    const oh = this.world.h;
    const nw = ow + addL + addR;
    const nh = oh + addT + addB;
    const ox = this.ox - addL;
    const oy = this.oy - addT;
    this.world = generateWorld(this.seed, nw, nh, ox, oy, this.spawnX, this.spawnY);
    this.ox = ox;
    this.oy = oy;
    this.baseTiles = this.world.tiles.slice();
    this.baseHeights = this.world.heights.slice();
    const cuts = new Array<number>(nw * nh).fill(0);
    for (let y = 0; y < oh; y++) {
      for (let x = 0; x < ow; x++) cuts[(y + addT) * nw + (x + addL)] = this.cuts[y * ow + x];
    }
    this.cuts = cuts;
    const buried = new Map<number, { type: string; depth: number; taken: boolean }>();
    for (const [i, v] of this.buried) {
      const x = i % ow;
      const y = (i / ow) | 0;
      buried.set((y + addT) * nw + (x + addL), v);
    }
    this.buried = buried;
    // As covas e os veios já abertos continuam abertos no chão novo.
    for (let i = 0; i < cuts.length; i++) {
      if (cuts[i] <= 0) continue;
      this.world.heights[i] = digHeight(this.baseHeights[i], cuts[i]);
      if (buried.get(i)?.taken) this.world.tiles[i] = TILE_ROCK;
    }
    // Entidades antigas andam junto com a grade...
    for (const n of this.nodes.values()) {
      n.x += addL;
      n.y += addT;
    }
    for (const s of this.structures.values()) {
      s.x += addL;
      s.y += addT;
    }
    for (const p of this.players.values()) {
      p.x += addL;
      p.y += addT;
      if (p.move?.path) for (const w of p.move.path) { w.x += addL; w.y += addT; }
      if (p.move?.mode === 'goto') { p.move.dx += addL; p.move.dy += addT; }
      if (p.job?.path) for (const w of p.job.path) { w.x += addL; w.y += addT; }
      if (p.dig) { p.dig.x += addL; p.dig.y += addT; }
    }
    // ...e os recursos da faixa nova já vêm na grade certa.
    for (const n of this.world.nodes) {
      if (this.nodes.has(n.id)) continue;
      this.nodes.set(n.id, { id: n.id, type: n.type, x: n.x, y: n.y, gone: false, regrowAt: 0 });
    }
    this.buildWalk();
    this.dirtyWorld = { w: nw, h: nh, ox, oy };
  }

  // ---------- tick ----------

  tick(dt: number): void {
    const now = Date.now();
    for (const p of this.players.values()) {
      if (p.dig) this.tickDig(p, dt);
      else if (p.job) this.tickJob(p, dt);
      else this.tickIntent(p, dt);
    }
    this.maybeGrow();
    for (const n of this.nodes.values()) {
      if (n.gone && n.regrowAt > 0 && now >= n.regrowAt) {
        n.gone = false;
        n.regrowAt = 0;
        this.dirtyNodes.add(n.id);
        this.refreshWalk(n.x, n.y);
      }
    }
    for (const s of this.structures.values()) {
      if (s.furnace) this.tickFurnace(s, dt);
    }
    this.saveTimer += dt * 1000;
    if (this.saveTimer >= 30_000) {
      this.saveTimer = 0;
      this.save();
    }
  }

  private tickFurnace(s: SStruct, dt: number): void {
    const f = s.furnace;
    if (!f) return;
    if (!f.input || f.inputN <= 0 || !f.fuel || f.fuelN <= 0) return;
    const recipe = SMELTS[f.input];
    if (!recipe) return;
    if (f.out && f.out !== recipe.out) return;
    if (f.outN >= 24) return;
    if (f.progress <= 0) f.progress = 0.0001;
    f.progress += dt / recipe.time;
    this.dirtyStructs.add(s.id);
    if (f.progress >= 1) {
      f.progress = 0;
      f.inputN -= 1;
      f.fuelN -= 1;
      f.out = recipe.out;
      f.outN += 1;
      if (f.inputN <= 0) f.input = null;
      if (f.fuelN <= 0) f.fuel = null;
      if (f.out === 'copper_bar') this.unlock('copper');
    }
  }

  private tickJob(p: SP, dt: number): void {
    const job = p.job;
    if (!job) return;
    const node = this.nodes.get(job.nodeId);
    if (!node || node.gone) {
      p.job = null;
      return;
    }
    const def = NODES[node.type];
    if (!def) {
      p.job = null;
      return;
    }
    const cx = node.x + 0.5;
    const cy = node.y + 0.5;
    const dist = Math.hypot(cx - p.x, cy - p.y);
    if (dist > 1.55) {
      const r = this.follow(p, job, dt);
      if (r === 'moving') return;
      if (r === 'blocked') {
        job.path = undefined;
        job.wi = 0;
        job.stuck = 0;
      }
      this.step(p, cx - p.x, cy - p.y, dt);
      return;
    }
    // Coleta em progresso.
    let rate = 1 / def.duration;
    if (def.tool && toolTier(p.inv, def.tool) > def.tier) rate *= 1.3;
    job.progress = Math.min(1, job.progress + dt * rate);
    p.dx = cx - p.x;
    p.dy = cy - p.y;
    if (job.progress >= 1) {
      for (const y of def.yields) this.addItem(p, y.item, y.count);
      node.gone = true;
      node.regrowAt = def.respawn > 0 ? Date.now() + def.respawn * 1000 : 0;
      this.dirtyNodes.add(node.id);
      this.refreshWalk(node.x, node.y);
      p.job = null;
      this.toast(p, `${def.yields.map((y) => `+${y.count} ${itemName(y.item)}`).join(' · ')}`, 'good');
      if (def.respawn <= 0) {
        this.toast(
          p,
          node.type === 'tree' ? 'Derrubada. Plante uma muda para nascer outra.' : 'Não volta mais.',
          'info',
        );
      }
    }
  }

  private tickIntent(p: SP, dt: number): void {
    const m = p.move;
    if (!m) return;
    if (m.mode === 'vec') {
      this.step(p, m.dx, m.dy, dt);
      return;
    }
    const r = this.follow(p, m, dt);
    if (r === 'arrived') {
      p.move = null;
      return;
    }
    if (r === 'blocked') {
      // Algo entrou no caminho (árvore colhida, construção): recalcula.
      const path = this.routeTo(p.x, p.y, m.dx, m.dy, p.boat);
      if (path && path.length) {
        m.path = path;
        m.wi = 0;
        m.stuck = 0;
      } else {
        p.move = null;
      }
    }
  }

  /** Inclinação (altura por tile) no sentido do passo: >0 subindo, <0 descendo. */
  private slopeAt(x: number, y: number, dx: number, dy: number): number {
    const w = this.world.w;
    const h = this.world.h;
    const tx = Math.max(0, Math.min(w - 1, Math.floor(x)));
    const ty = Math.max(0, Math.min(h - 1, Math.floor(y)));
    const hs = this.world.heights;
    const l = hs[ty * w + Math.max(0, tx - 1)];
    const r = hs[ty * w + Math.min(w - 1, tx + 1)];
    const u = hs[Math.max(0, ty - 1) * w + tx];
    const d = hs[Math.min(h - 1, ty + 1) * w + tx];
    return ((r - l) * 0.5) * dx + ((d - u) * 0.5) * dy;
  }

  private step(p: SP, dx: number, dy: number, dt: number): boolean {
    const len = Math.hypot(dx, dy);
    if (len < 1e-5) return false;
    p.dx = dx / len;
    p.dy = dy / len;
    // Sobe mais devagar, desce um pouco mais rápido: o morro ganha peso.
    const rise = this.slopeAt(p.x, p.y, p.dx, p.dy);
    const pace = Math.max(0.72, Math.min(1.12, 1 - rise * 4.5));
    const dist = PLAYER_SPEED * dt * pace;
    const vx = p.dx * dist;
    const vy = p.dy * dist;
    let moved = false;
    if (this.freeAt(p.x + vx, p.y + vy, p.boat)) {
      p.x += vx;
      p.y += vy;
      moved = true;
    } else if (this.freeAt(p.x + vx, p.y, p.boat)) {
      p.x += vx;
      moved = true;
    } else if (this.freeAt(p.x, p.y + vy, p.boat)) {
      p.y += vy;
      moved = true;
    }
    p.x = Math.max(0.2, Math.min(this.world.w - 0.2, p.x));
    p.y = Math.max(0.2, Math.min(this.world.h - 0.2, p.y));
    return moved;
  }

  // ---------- mensagens ----------

  handle(p: SP, msg: ClientMsg): void {
    switch (msg.t) {
      case 'move':
        this.move(p, msg.dx, msg.dy);
        break;
      case 'goto':
        this.goto(p, msg.x, msg.y);
        break;
      case 'gather':
        this.gather(p, msg.nodeId);
        break;
      case 'dig':
        this.dig(p, msg.x, msg.y);
        break;
      case 'fill':
        this.fill(p, msg.x, msg.y);
        break;
      case 'plant':
        this.plant(p, msg.x, msg.y);
        break;
      case 'boat':
        this.toggleBoat(p);
        break;
      case 'stop':
        this.stop(p);
        break;
      case 'craft':
        this.craft(p, msg.recipe);
        break;
      case 'build':
        this.build(p, msg.kind, msg.x, msg.y);
        break;
      case 'demolish':
        this.demolish(p, msg.sid);
        break;
      case 'furnace':
        this.furnaceAction(p, msg.sid, msg.op, msg.item);
        break;
      case 'chest':
        this.chestAction(p, msg.sid, msg.op, msg.item, msg.count);
        break;
      case 'chat':
        this.say(p, msg.text);
        break;
      default:
        break;
    }
  }

  // ---------- rede ----------

  broadcastTick(): void {
    const players = [...this.players.values()].map((p) => this.playerInfo(p));
    const nodes = [...this.dirtyNodes].map((id) => {
      const n = this.nodes.get(id);
      return n ? ({ ...n } as NodeInfo) : null;
    });
    const structs = [...this.dirtyStructs]
      .map((id) => this.structures.get(id))
      .filter((s): s is SStruct => !!s);
    const goneStructs = [...this.dirtyStructs].filter((id) => !this.structures.has(id));
    const base: TickMsg = { t: 'tick', players };
    if (this.dirtyWorld) base.world = this.dirtyWorld;
    if (nodes.length) base.nodes = nodes.filter((n): n is NodeInfo => !!n);
    if (this.dirtyTerrain.size) {
      const terrain: TerrainEdit[] = [...this.dirtyTerrain].map((i) => ({
        i,
        h: this.world.heights[i],
        t: this.world.tiles[i],
        c: this.cuts[i],
      }));
      base.terrain = terrain;
    }
    if (structs.length) base.structures = structs.map((s) => ({ ...s }));
    if (goneStructs.length) base.removed = goneStructs;
    if (this.dirtyMeta) {
      base.tech = [...this.tech];
      base.era = this.era();
      base.objective = this.objective();
    }
    for (const [id, p] of this.players) {
      const ws = this.sockets.get(id);
      if (!ws || ws.readyState !== 1) continue;
      const msg: TickMsg = { ...base };
      if (p.dirtyInv) msg.inv = p.inv;
      ws.send(JSON.stringify(msg));
      p.dirtyInv = false;
    }
    this.dirtyNodes.clear();
    this.dirtyStructs.clear();
    this.dirtyTerrain.clear();
    this.dirtyMeta = false;
    this.dirtyWorld = null;
  }
}

function toolLabel(kind: 'axe' | 'pickaxe', tier: number): string {
  const names = kind === 'axe' ? ['mãos', 'machadinha', 'machado de cobre', 'machado de bronze'] : ['mãos', 'picareta de pedra', 'picareta de cobre', 'picareta de bronze'];
  return names[Math.min(tier, names.length - 1)];
}

function stationName(station: string): string {
  if (station === 'workbench') return 'bancada';
  if (station === 'campfire') return 'fogueira';
  if (station === 'furnace') return 'forno';
  return station;
}

function costLabel(cost: Record<string, number>): string {
  return Object.entries(cost)
    .map(([id, n]) => `${n} ${ITEMS[id]?.name ?? id}`)
    .join(', ');
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}

// Reexports para o index do servidor.
export { TICK_MS };
