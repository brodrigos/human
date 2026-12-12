import type {
  ChatMsg,
  Inventory,
  NodeInfo,
  PlayerInfo,
  StructureInfo,
  TickMsg,
  WelcomeMsg,
  WorldMsg,
} from '../shared/types.ts';
import { generateWorld } from '../shared/worldgen.ts';

/** A tree that was just cut, with the moment it happened. */
export interface TreeCut {
  id: number;
  x: number;
  y: number;
  at: number;
}

export class ClientState {
  youId = '';
  roomId = '';
  seed = 0;
  w = 0;
  h = 0;
  /** World corner in the current grid. It changes when the map grows. */
  ox = 0;
  oy = 0;
  /** Spawn in world coordinates. */
  spawnX = 0;
  spawnY = 0;
  tiles: number[] = [];
  heights: number[] = [];
  /** Dig cuts per tile (0 = original ground). */
  cuts: number[] = [];
  /** Goes up when the ground changes: the render rebuilds shadow, colors and mesh. */
  terrainVer = 0;
  nodes = new Map<number, NodeInfo>();
  structures = new Map<number, StructureInfo>();
  players = new Map<string, PlayerInfo>();
  inv: Inventory = {};
  tech: string[] = [];
  era = 0;
  objective = '';
  chat: ChatMsg[] = [];
  nextChatId = 1;
  /** Last time anything visual changed (for the HUD). */
  revision = 0;
  /** Trees cut since the renderer last looked, for the falling animation. */
  treeCuts: TreeCut[] = [];

  applyWelcome(m: WelcomeMsg): void {
    this.youId = m.youId;
    this.roomId = m.roomId;
    this.seed = m.seed;
    this.w = m.w;
    this.h = m.h;
    this.ox = m.ox ?? 0;
    this.oy = m.oy ?? 0;
    this.spawnX = m.spawnX ?? Math.floor(m.w / 2);
    this.spawnY = m.spawnY ?? Math.floor(m.h / 2);
    this.tiles = m.tiles;
    this.heights = m.heights;
    this.cuts = m.cuts ?? new Array<number>(m.w * m.h).fill(0);
    this.terrainVer++;
    this.nodes = new Map(m.nodes.map((n) => [n.id, n]));
    this.structures = new Map(m.structures.map((s) => [s.id, s]));
    this.players = new Map(m.players.map((p) => [p.id, p]));
    this.inv = { ...m.inv };
    this.tech = m.tech;
    this.era = m.era;
    this.objective = m.objective;
    this.chat = m.chat.slice();
    this.nextChatId = this.chat.length + 1;
    this.revision++;
  }

  applyTick(m: TickMsg): void {
    if (m.world) this.applyWorld(m.world);
    if (m.players) this.players = new Map(m.players.map((p) => [p.id, p]));
    if (m.nodes)
      for (const n of m.nodes) {
        const prev = this.nodes.get(n.id);
        // A tree that was standing and is now gone was just cut. The renderer
        // turns this into a short fall; the cut time comes from here, so the
        // half second is real even when the game runs slow.
        if (prev && !prev.gone && n.gone && n.type === 'tree') {
          this.treeCuts.push({ id: n.id, x: n.x, y: n.y, at: performance.now() });
          if (this.treeCuts.length > 64) this.treeCuts.shift();
        }
        this.nodes.set(n.id, n);
      }
    if (m.terrain?.length) {
      for (const e of m.terrain) {
        this.heights[e.i] = e.h;
        this.tiles[e.i] = e.t;
        if (this.cuts.length > e.i) this.cuts[e.i] = e.c;
      }
      this.terrainVer++;
    }
    if (m.structures) for (const s of m.structures) this.structures.set(s.id, s);
    if (m.removed) for (const id of m.removed) this.structures.delete(id);
    if (m.inv) this.inv = m.inv;
    if (m.tech) this.tech = m.tech;
    if (m.era !== undefined) this.era = m.era;
    if (m.objective) this.objective = m.objective;
    this.revision++;
  }

  /**
   * The map grew. The ground is rebuilt from the seed (the same math as the
   * server) and everything the player changed (pits, open veins) moves to the
   * new grid.
   */
  applyWorld(m: WorldMsg): void {
    if (!this.w || !this.seed) return;
    const addL = this.ox - m.ox;
    const addT = this.oy - m.oy;
    const nw = m.w;
    const nh = m.h;
    const gen = generateWorld(this.seed, nw, nh, m.ox, m.oy, this.spawnX, this.spawnY);
    const tiles = gen.tiles;
    const heights = gen.heights;
    const cuts = new Array<number>(nw * nh).fill(0);
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; x++) {
        const oi = y * this.w + x;
        const c = this.cuts[oi] ?? 0;
        if (!c) continue;
        const ni = (y + addT) * nw + (x + addL);
        cuts[ni] = c;
        tiles[ni] = this.tiles[oi];
        heights[ni] = this.heights[oi];
      }
    }
    this.w = nw;
    this.h = nh;
    this.ox = m.ox;
    this.oy = m.oy;
    this.tiles = tiles;
    this.heights = heights;
    this.cuts = cuts;
    // Resources: keep what was already gathered and add the new band.
    const nodes = new Map<number, NodeInfo>();
    for (const n of gen.nodes) nodes.set(n.id, { id: n.id, type: n.type, x: n.x, y: n.y, gone: false, regrowAt: 0 });
    for (const n of this.nodes.values()) {
      const cur = nodes.get(n.id);
      if (cur) {
        cur.gone = n.gone;
        cur.regrowAt = n.regrowAt;
        continue;
      }
      n.x += addL;
      n.y += addT;
      nodes.set(n.id, n);
    }
    this.nodes = nodes;
    for (const s of this.structures.values()) {
      s.x += addL;
      s.y += addT;
    }
    for (const p of this.players.values()) {
      p.x += addL;
      p.y += addT;
    }
    this.terrainVer++;
    this.revision++;
  }

  applyChat(m: ChatMsg): void {
    this.chat.push({ ...m, id: m.id || this.nextChatId++ });
    if (this.chat.length > 60) this.chat.shift();
    this.revision++;
  }

  you(): PlayerInfo | undefined {
    return this.players.get(this.youId);
  }

  nodeAt(tx: number, ty: number): NodeInfo | undefined {
    for (const n of this.nodes.values()) if (n.x === tx && n.y === ty) return n;
    return undefined;
  }

  structureAt(tx: number, ty: number): StructureInfo | undefined {
    for (const s of this.structures.values()) if (s.x === tx && s.y === ty) return s;
    return undefined;
  }

  hasTech(d: string): boolean {
    return this.tech.includes(d);
  }
}
