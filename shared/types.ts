/** State and messages exchanged between client and server. */

export type Inventory = Record<string, number>;

export const TILE_WATER = 0;
export const TILE_SAND = 1;
export const TILE_GRASS = 2;
export const TILE_FOREST = 3;
export const TILE_ROCK = 4;
export const TILE_HILL = 5;
export const TILE_DESERT = 6;
export const TILE_SNOW = 7;

export const TILE_NAMES = ['Water', 'Sand', 'Field', 'Forest', 'Rock', 'Hill', 'Desert', 'Snow'];

export interface NodeInfo {
  id: number;
  type: string;
  x: number;
  y: number;
  /** Gathered: comes back after `regrowAt`. */
  gone: boolean;
  regrowAt: number;
}

export interface ActInfo {
  kind: 'gather' | 'dig';
  /** -1 when the action is digging. */
  nodeId: number;
  progress: number;
  /** Dig target, in tiles. */
  x?: number;
  y?: number;
}

/** A ground tile that changed (pit, fill or exposed vein). */
export interface TerrainEdit {
  i: number;
  h: number;
  t: number;
  c: number;
}

export interface PlayerInfo {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
  moving: boolean;
  /** In the boat: it only moves on water. */
  boat: boolean;
  act: ActInfo | null;
}

export interface FurnaceInfo {
  input: string | null;
  inputN: number;
  fuel: string | null;
  fuelN: number;
  out: string | null;
  outN: number;
  progress: number;
}

export interface StructureInfo {
  id: number;
  kind: string;
  x: number;
  y: number;
  items?: Inventory;
  furnace?: FurnaceInfo;
}

export interface ChatMsg {
  id: number;
  from: string;
  color: string;
  text: string;
  ts: number;
}

/** The map grew: new dimensions and a new world corner. */
export interface WorldMsg {
  w: number;
  h: number;
  ox: number;
  oy: number;
}

export interface WelcomeMsg {
  t: 'welcome';
  youId: string;
  roomId: string;
  seed: number;
  w: number;
  h: number;
  /** World coordinate of the grid corner (0,0). */
  ox: number;
  oy: number;
  /** Spawn in world coordinates. */
  spawnX: number;
  spawnY: number;
  tiles: number[];
  /** Terrain height per tile (0..1), used by the 2.5D render. */
  heights: number[];
  /** Dig cuts per tile (0 = original ground). */
  cuts: number[];
  nodes: NodeInfo[];
  structures: StructureInfo[];
  players: PlayerInfo[];
  inv: Inventory;
  tech: string[];
  era: number;
  objective: string;
  chat: ChatMsg[];
  serverTime: number;
}

export interface TickMsg {
  t: 'tick';
  players: PlayerInfo[];
  /** The map grew: the client rebuilds the ground from the seed. */
  world?: WorldMsg;
  nodes?: NodeInfo[];
  /** Ground tiles changed by digging or filling. */
  terrain?: TerrainEdit[];
  structures?: StructureInfo[];
  removed?: number[];
  inv?: Inventory;
  tech?: string[];
  era?: number;
  objective?: string;
}

export interface ChatOut {
  t: 'chat';
  from: string;
  color: string;
  text: string;
  ts: number;
}

export interface ToastMsg {
  t: 'toast';
  text: string;
  kind?: 'good' | 'bad' | 'info';
}

export type ServerMsg = WelcomeMsg | TickMsg | ChatOut | ToastMsg;

export type ClientMsg =
  | { t: 'join'; room: string; name: string; token: string }
  | { t: 'move'; dx: number; dy: number }
  | { t: 'goto'; x: number; y: number }
  | { t: 'gather'; nodeId: number }
  | { t: 'dig'; x: number; y: number }
  | { t: 'fill'; x: number; y: number }
  | { t: 'plant'; x: number; y: number }
  | { t: 'boat' }
  | { t: 'stop' }
  | { t: 'craft'; recipe: string }
  | { t: 'build'; kind: string; x: number; y: number }
  | { t: 'demolish'; sid: number }
  | { t: 'furnace'; sid: number; op: 'load' | 'take'; item?: string }
  | { t: 'chest'; sid: number; op: 'deposit' | 'withdraw'; item: string; count?: number }
  | { t: 'chat'; text: string };
