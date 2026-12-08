import type {
  ChatMsg,
  Inventory,
  NodeInfo,
  PlayerInfo,
  StructureInfo,
  TickMsg,
  WelcomeMsg,
} from '../shared/types.ts';

export class ClientState {
  youId = '';
  roomId = '';
  seed = 0;
  w = 0;
  h = 0;
  tiles: number[] = [];
  heights: number[] = [];
  /** Cortes de escavação por tile (0 = chão original). */
  cuts: number[] = [];
  /** Sobe quando o chão muda: o render reconstrói sombra, cores e malha. */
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
  /** Última vez que qualquer coisa visual mudou (para o HUD). */
  revision = 0;

  applyWelcome(m: WelcomeMsg): void {
    this.youId = m.youId;
    this.roomId = m.roomId;
    this.seed = m.seed;
    this.w = m.w;
    this.h = m.h;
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
    if (m.players) this.players = new Map(m.players.map((p) => [p.id, p]));
    if (m.nodes) for (const n of m.nodes) this.nodes.set(n.id, n);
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
