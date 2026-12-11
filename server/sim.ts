/** Authoritative simulation of a room: the server decides everything. */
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
  MAX_MOUND,
  MOUND_LIFT,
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

/** Path segment shared by walk-to and gather. */
interface Route {
  /** Path in tiles (centers), already simplified. Empty/missing = straight line. */
  path?: Waypoint[];
  /** Index of the next path point. */
  wi?: number;
  /** Ticks in a row without moving (to detect that it is stuck). */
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

/** A dig cut or a fill in progress. */
interface DigJob {
  x: number;
  y: number;
  fill: boolean;
  progress: number;
}

/** 8-tile neighborhood for path finding. */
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

/** Min priority queue (binary heap) for A*. */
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
  /** In the boat: moves only on water. */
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
  /** Current world rectangle (the map grows). */
  ox?: number;
  oy?: number;
  w?: number;
  h?: number;
  spawnX?: number;
  spawnY?: number;
  /** Dug tiles: [index, cuts]. */
  cuts?: [number, number][];
  /** Buried veins already found (indices), so they do not appear again. */
  veins?: number[];
  /** Trees planted from saplings: they grow again when the room loads. */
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
  return s || 'Anonymous';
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
  /** World corner in the current grid: changes when the map grows. */
  ox = 0;
  oy = 0;
  /** Spawn in world coordinates (does not change when it grows). */
  spawnX = Math.floor(MAP_W / 2);
  spawnY = Math.floor(MAP_H / 2);
  nodes = new Map<number, SNode>();
  /** Next resource id: planted trees come after the map ones. */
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
  /** Dig cuts per tile (0 = original ground). */
  cuts: number[] = [];
  /** Original ground: filling never goes above it. */
  private baseTiles: number[] = [];
  private baseHeights: number[] = [];
  /** Hidden veins by tile index. */
  private buried = new Map<number, { type: string; depth: number; taken: boolean }>();
  /** Ground tiles that changed since the last tick. */
  private dirtyTerrain = new Set<number>();
  /** The map grew this tick: the client must rebuild the ground. */
  private dirtyWorld: WorldMsg | null = null;
  private saveTimer = 0;
  /** Free tile (1) or blocked (0): water, standing tree and solid building. */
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
        // Planted trees use negative ids: they never collide with the map.
        const id = t.id < 0 ? t.id : this.nextNodeId--;
        this.nodes.set(id, { id, type: 'tree', x: t.x, y: t.y, gone: false, regrowAt: 0 });
        this.nextNodeId = Math.min(this.nextNodeId, id - 1);
      }
      // Dug ground: the same cut math rebuilds height and pit.
      for (const [i, c] of saved.cuts ?? []) {
        if (!Number.isInteger(i) || i < 0 || i >= this.cuts.length) continue;
        const cut = Math.max(-MAX_MOUND, Math.min(MAX_CUT, Math.floor(c)));
        if (!cut) continue;
        this.cuts[i] = cut;
        // A dirt pile lifts the ground, so a body stands on top of it.
        this.world.heights[i] = this.heightFor(i, cut);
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

  // ---------- collision ----------

  /** Builds the collision grid in one pass (checking tile by tile would cost
   *  on the tick: `walkable` runs several times per player per second). */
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

  /** Rebuilds the collision of one tile after a gather, growth or build. */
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

  // ---------- persistence ----------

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
    for (let i = 0; i < this.cuts.length; i++) if (this.cuts[i] !== 0) cuts.push([i, this.cuts[i]]);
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
      console.error('failed to save room', this.id, err);
    }
  }

  // ---------- world ----------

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

  /** Free passage for walking or boating. */
  private freeAt(x: number, y: number, boat: boolean): boolean {
    const tx = Math.floor(x);
    const ty = Math.floor(y);
    if (tx < 0 || ty < 0 || tx >= this.world.w || ty >= this.world.h) return false;
    const i = ty * this.world.w + tx;
    return boat ? this.world.tiles[i] === TILE_WATER : this.walk[i] === 1;
  }

  // ---------- path ----------

  /** Nearest free tile to (tx, ty), in rings of 1. It lets you
   *  click the water or a tree and still walk to the shore. */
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

  /** 8-direction A* without corner cutting. Returns tile centers up to the goal. */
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

  /** Does the line between two points cross only free tiles? */
  private clearLine(x0: number, y0: number, x1: number, y1: number, boat: boolean): boolean {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 0.2));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      if (!this.freeAt(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, boat)) return false;
    }
    return true;
  }

  /** Cuts the A* points that are not needed: without this it zig-zags
   *  from tile to tile. */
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

  /** Walkable path from the current point to (x, y), or null if there is none. */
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

  /** Follows the path stored in `r`. Returns moving, arrived or blocked. */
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

  // ---------- players ----------

  addPlayer(token: string, name: string, ws: WebSocket): SP {
    const existing = [...this.players.values()].find((p) => p.token === token);
    if (existing) {
      // Reconnect: resume the character.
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
    this.systemChat(`${name} joined the colony.`);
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
          this.systemChat(`${p.name} left.`);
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

  // ---------- progression ----------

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
    const who = by ? `${by.name} discovered` : 'Discovered';
    this.broadcastToast(`${who}: ${label}!`, 'good');
    this.systemChat(`${who} ${label}.`);
  }

  objective(): string {
    if (!this.tech.has('tools_stone')) {
      return 'Pick up stone, sticks and fiber. Press C and make a cord and a stone hatchet.';
    }
    if (!this.hasStructure('workbench')) {
      return 'Cut trees with the hatchet and build a workbench (B).';
    }
    if (!this.tech.has('fire')) {
      return 'Build a campfire (B): it makes charcoal.';
    }
    if (!this.tech.has('ceramics')) {
      return 'Gather 12 stones and 5 clay (from the water edge) and build a furnace (B).';
    }
    if (!this.tech.has('copper')) {
      return 'Mine copper from the green rocks. Dig deep in the hills: the bigger veins are below.';
    }
    return 'Copper mastered. Make wire and the hammer — iron and electricity are the next phase.';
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

  // ---------- inventory ----------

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

  // ---------- actions ----------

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
      this.toast(p, 'There is no path there.', 'bad');
      return;
    }
    const end = path.length ? path[path.length - 1] : { x, y };
    p.move = { mode: 'goto', dx: end.x, dy: end.y, path, wi: 0, stuck: 0 };
  }

  /** Gets in or out of the boat. The boat stays in the inventory: it is not lost in the water. */
  toggleBoat(p: SP): void {
    this.stop(p);
    if (p.boat) {
      const spot = this.nearestFree(Math.floor(p.x), Math.floor(p.y), false);
      if (!spot || Math.hypot(spot.x - p.x, spot.y - p.y) > 3.2) {
        this.toast(p, 'You need land nearby to get out.', 'bad');
        return;
      }
      p.x = spot.x;
      p.y = spot.y;
      p.boat = false;
      this.toast(p, 'You got out of the boat.', 'good');
      return;
    }
    if ((p.inv.boat ?? 0) <= 0) {
      this.toast(p, 'You have no boat. Make one at the workbench.', 'bad');
      return;
    }
    const spot = this.nearestFree(Math.floor(p.x), Math.floor(p.y), true);
    if (!spot || Math.hypot(spot.x - p.x, spot.y - p.y) > 3.2) {
      this.toast(p, 'Get close to the water to get in the boat.', 'bad');
      return;
    }
    p.x = spot.x;
    p.y = spot.y;
    p.boat = true;
    this.toast(p, 'Boat in the water. Sail the sea and press V to get out on an island.', 'good');
  }

  stop(p: SP): void {
    p.job = null;
    p.dig = null;
    p.move = null;
  }

  gather(p: SP, nodeId: number): void {
    if (p.boat) {
      this.toast(p, 'Get out of the boat (V) to gather.', 'bad');
      return;
    }
    const node = this.nodes.get(nodeId);
    if (!node) return;
    if (node.gone) {
      this.toast(
        p,
        node.regrowAt > 0 ? 'That resource was gathered. It grows back.' : 'That never comes back.',
        'bad',
      );
      return;
    }
    const def = NODES[node.type];
    if (!def) return;
    if (def.tool) {
      const tier = toolTier(p.inv, def.tool);
      if (tier < def.tier) {
        this.toast(p, `You need ${toolLabel(def.tool, def.tier)}.`, 'bad');
        return;
      }
    }
    if (Math.hypot(node.x + 0.5 - p.x, node.y + 0.5 - p.y) > 30) {
      this.toast(p, 'Resource too far away — walk closer.', 'bad');
      return;
    }
    p.move = null;
    p.dig = null;
    // Gathering also moves: without a path the character got stuck on a nearby tree.
    p.job = { nodeId, progress: 0, path: this.routeTo(p.x, p.y, node.x + 0.5, node.y + 0.5, false) ?? undefined, wi: 0, stuck: 0 };
  }

  // ---------- terrain editing ----------

  /** Starts a dig (or fill) on one tile. The change happens at the end of the strike. */
  private startTerrain(p: SP, x: number, y: number, fill: boolean): void {
    if (p.boat) {
      this.toast(p, 'Get out of the boat (V) to work the ground.', 'bad');
      return;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y)) return;
    if (x < 0 || y < 0 || x >= this.world.w || y >= this.world.h) return;
    if (p.dig) return;
    const i = y * this.world.w + x;
    const tile = this.world.tiles[i];
    if (tile === TILE_WATER) {
      this.toast(p, 'You cannot dig the water floor.', 'bad');
      return;
    }
    if (Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) > DIG_RANGE) {
      this.toast(p, 'Get closer to the ground.', 'bad');
      return;
    }
    const node = this.nodeAt(x, y);
    if (node && !node.gone) {
      this.toast(p, 'There is a resource there. Gather it first.', 'bad');
      return;
    }
    if (this.structAt(x, y)) {
      this.toast(p, 'There is a building there.', 'bad');
      return;
    }
    const cut = this.cuts[i];
    if (fill) {
      if (cut <= -MAX_MOUND) {
        this.toast(p, 'The dirt pile is as high as it can go.', 'bad');
        return;
      }
      // On flat ground the block goes above the tile: nobody may stand there.
      if (cut === 0 && this.playerOnTile(x, y)) {
        this.toast(p, 'Step off this tile to place a block.', 'bad');
        return;
      }
      if ((p.inv.soil ?? 0) <= 0) {
        this.toast(p, 'No soil left. Dig soft ground to get more.', 'bad');
        return;
      }
      this.pay(p, { soil: 1 });
    } else {
      if (cut >= MAX_CUT) {
        this.toast(p, 'The pit is already deep. Fill it to dig again.', 'bad');
        return;
      }
      if (digHeight(this.baseHeights[i], cut + 1) < SEA_LEVEL + 0.02) {
        this.toast(p, 'No deeper here: the water would come in.', 'bad');
        return;
      }
      if (tile === TILE_ROCK && toolTier(p.inv, 'pickaxe') < 1) {
        this.toast(p, 'Rock needs a stone pickaxe.', 'bad');
        return;
      }
      const vein = this.buried.get(i);
      if (vein && !vein.taken && cut + 1 === vein.depth) {
        if (toolTier(p.inv, 'pickaxe') < 1) {
          this.toast(p, 'You hit ore: you need a stone pickaxe.', 'bad');
          return;
        }
        if (vein.type === 'iron' && toolTier(p.inv, 'pickaxe') < 3) {
          this.toast(p, 'Iron is too hard: you need a bronze pickaxe.', 'bad');
          return;
        }
      }
    }
    p.move = null;
    p.job = null;
    p.dig = { x, y, fill, progress: 0 };
  }

  /**
   * Ground height of a tile after its cuts. A pit goes down; a dirt pile lifts
   * the mesh, so the ground slopes up into the pile and a body can stand on it.
   */
  private heightFor(i: number, cut: number): number {
    if (cut < 0) return this.baseHeights[i] + MOUND_LIFT * -cut;
    return digHeight(this.baseHeights[i], cut);
  }

  /** A player whose feet are on this tile. */
  private playerOnTile(x: number, y: number): boolean {
    for (const pl of this.players.values()) {
      if (Math.floor(pl.x) === x && Math.floor(pl.y) === y) return true;
    }
    return false;
  }

  dig(p: SP, x: number, y: number): void {
    this.startTerrain(p, x, y, false);
  }

  fill(p: SP, x: number, y: number): void {
    this.startTerrain(p, x, y, true);
  }

  /** Plants a sapling: a new tree grows, or the stump grows back. */
  plant(p: SP, x: number, y: number): void {
    if (p.boat) {
      this.toast(p, 'Get out of the boat (V) to plant.', 'bad');
      return;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y)) return;
    if (x < 0 || y < 0 || x >= this.world.w || y >= this.world.h) return;
    if ((p.inv.sapling ?? 0) <= 0) {
      this.toast(p, 'No sapling. Cut trees to get more.', 'bad');
      return;
    }
    if (Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) > DIG_RANGE) {
      this.toast(p, 'Get closer to the ground.', 'bad');
      return;
    }
    if (Math.abs(x + 0.5 - p.x) < 0.5 && Math.abs(y + 0.5 - p.y) < 0.5) {
      this.toast(p, 'Move off this tile.', 'bad');
      return;
    }
    const i = y * this.world.w + x;
    const base = this.baseTiles[i];
    if (base !== TILE_GRASS && base !== TILE_FOREST && base !== TILE_HILL) {
      this.toast(p, 'Trees only grow on grass, forest or hill.', 'bad');
      return;
    }
    if (this.cuts[i] > 0) {
      this.toast(p, 'Fill the pit before you plant.', 'bad');
      return;
    }
    if (this.cuts[i] < 0) {
      this.toast(p, 'There is a dirt block there. Dig it first.', 'bad');
      return;
    }
    if (this.structAt(x, y)) {
      this.toast(p, 'There is a building there.', 'bad');
      return;
    }
    const node = this.nodeAt(x, y);
    if (node && !node.gone) {
      this.toast(p, 'There is already a resource there.', 'bad');
      return;
    }
    if (node && node.type !== 'tree') {
      this.toast(p, 'This ground already gave stone and never comes back.', 'bad');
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
    this.toast(p, 'Sapling planted. A tree grew.', 'good');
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

  /** One cut: the ground goes down, soil or stone comes out, and a vein may show. */
  private applyCut(p: SP, x: number, y: number): void {
    const i = y * this.world.w + x;
    const cut = this.cuts[i];
    if (cut >= MAX_CUT) return;
    // A dirt pile comes off first: one layer up, and the soil goes back.
    if (cut < 0) {
      const next = cut + 1;
      this.cuts[i] = next;
      this.world.heights[i] = this.heightFor(i, next);
      this.addItem(p, 'soil', 1);
      this.toast(p, '+1 Soil', 'good');
      this.dirtyTerrain.add(i);
      this.refreshWalk(x, y);
      return;
    }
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
      // A deep vein is bigger: it yields 2 to 3 times more than a surface vein.
      const bonus = vein.depth >= 6 ? 3 : vein.depth >= 3 ? 2 : 1;
      if (drop) {
        const count = drop.count * bonus;
        this.addItem(p, drop.item, count);
        this.toast(p, `Vein found: +${count} ${itemName(drop.item)}!`, 'good');
      }
      this.systemChat(`${p.name} found ${def?.name ?? vein.type} while digging.`);
    } else if (tile === TILE_ROCK) {
      this.toast(p, '+1 Stone', 'good');
    } else {
      this.toast(p, '+1 Soil', 'good');
    }
    // Prospecting: on the first cut, it tells you if a hidden vein is nearby.
    // Without this the player digs blind and never learns where to look.
    if (!hitVein && cut === 0) {
      const near = this.nearbyVein(x, y);
      if (near) {
        const where = near.depth > 3 ? 'deep down' : 'nearby';
        this.toast(p, `A sign of ${NODES[near.type]?.name ?? near.type} ${where}. Dig around.`, 'info');
      }
    }
    this.dirtyTerrain.add(i);
    this.refreshWalk(x, y);
  }

  /** Nearest hidden vein (up to 2 tiles away) and its depth. */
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

  /** Gives back one layer of soil: a hole rises, and grass gets a dirt pile. */
  private applyFill(p: SP, x: number, y: number): void {
    const i = y * this.world.w + x;
    const cut = this.cuts[i];
    if (cut <= -MAX_MOUND) return;
    const next = cut - 1;
    this.cuts[i] = next;
    this.world.heights[i] = this.heightFor(i, next);
    if (next === 0) this.world.tiles[i] = this.baseTiles[i];
    this.dirtyTerrain.add(i);
    this.refreshWalk(x, y);
    this.toast(
      p,
      next === 0 ? 'Ground filled.' : next < 0 ? 'Dirt block placed.' : 'One more layer of soil.',
      'good',
    );
  }

  craft(p: SP, recipeId: string): void {
    const r = recipeById(recipeId);
    if (!r) return;
    if (r.requires && !r.requires.every((d) => this.tech.has(d))) {
      this.toast(p, 'That recipe is not discovered yet.', 'bad');
      return;
    }
    if (r.station && !this.nearStation(p, r.station)) {
      this.toast(p, `You need a ${stationName(r.station)} nearby.`, 'bad');
      return;
    }
    if (!this.has(p, r.cost)) {
      this.toast(p, 'Not enough materials.', 'bad');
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
      this.toast(p, 'Get out of the boat (V) to build.', 'bad');
      return;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y)) return;
    if (def.requires && !def.requires.every((d) => this.tech.has(d))) {
      this.toast(p, 'You do not know how to build that yet.', 'bad');
      return;
    }
    if (Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) > BUILD_RANGE) {
      this.toast(p, 'Too far away to build there.', 'bad');
      return;
    }
    const t = this.tileAt(x, y);
    if (t < 0 || t === TILE_WATER) {
      this.toast(p, 'You cannot build on water.', 'bad');
      return;
    }
    if (this.structAt(x, y)) {
      this.toast(p, 'Something is already on that tile.', 'bad');
      return;
    }
    const node = this.nodeAt(x, y);
    if (node && !node.gone) {
      this.toast(p, 'There is a resource there. Gather it before you build.', 'bad');
      return;
    }
    if (Math.abs(x + 0.5 - p.x) < 0.5 && Math.abs(y + 0.5 - p.y) < 0.5) {
      this.toast(p, 'You are standing on that tile.', 'bad');
      return;
    }
    if (!this.has(p, def.cost)) {
      this.toast(p, `Not enough materials: ${costLabel(def.cost)}.`, 'bad');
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
    this.toast(p, `${def.name} built.`, 'good');
  }

  demolish(p: SP, sid: number): void {
    const st = this.structures.get(sid);
    if (!st) return;
    if (Math.hypot(st.x + 0.5 - p.x, st.y + 0.5 - p.y) > BUILD_RANGE) {
      this.toast(p, 'Too far away to demolish.', 'bad');
      return;
    }
    const def = buildDef(st.kind);
    if (!def) return;
    // Returns half of the materials.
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
    this.toast(p, `${def.name} demolished; half of the materials came back.`);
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
        this.toast(p, 'Empty the current fuel before you change it.', 'bad');
        return;
      }
      f.fuel = item;
      f.fuelN += 1;
    } else if (SMELTS[item]) {
      if (f.input && f.input !== item && f.inputN > 0) {
        this.toast(p, 'Finish the current batch before you change the ore.', 'bad');
        return;
      }
      f.input = item;
      f.inputN += 1;
    } else {
      this.toast(p, 'The furnace only takes copper ore, clay or fuel.', 'bad');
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

  // ---------- map growth ----------

  /** A player reached the edge: the world gains a new band on that side. */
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

  /** Rebuilds the world in a bigger rectangle and moves everything to the new grid. */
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
    // Open pits, dirt piles and veins stay on the new ground.
    for (let i = 0; i < cuts.length; i++) {
      if (cuts[i] === 0) continue;
      this.world.heights[i] = this.heightFor(i, cuts[i]);
      if (buried.get(i)?.taken) this.world.tiles[i] = TILE_ROCK;
    }
    // Old entities move with the grid...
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
    // ...and the new band resources already come in the right grid.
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
    // Gathering in progress.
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
          node.type === 'tree' ? 'Cut down. Plant a sapling to grow another.' : 'Never comes back.',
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
      // Something blocked the path (gathered tree, building): recalculate.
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

  /** Slope (height per tile) in the step direction: >0 uphill, <0 downhill. */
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
    // Slower uphill, a bit faster downhill: the hill feels heavy.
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

  // ---------- messages ----------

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

  // ---------- network ----------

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
  const names = kind === 'axe' ? ['hands', 'stone hatchet', 'copper axe', 'bronze axe'] : ['hands', 'stone pickaxe', 'copper pickaxe', 'bronze pickaxe'];
  return names[Math.min(tier, names.length - 1)];
}

function stationName(station: string): string {
  if (station === 'workbench') return 'workbench';
  if (station === 'campfire') return 'campfire';
  if (station === 'furnace') return 'furnace';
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

// Reexports for the server index.
export { TICK_MS };
