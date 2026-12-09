/** Game catalog: items, nodes, recipes, buildings and eras.
 *  All in data so balance changes never touch the logic. */

export type ToolKind = 'axe' | 'pickaxe';
export type ItemShape =
  | 'stick'
  | 'fiber'
  | 'sapling'
  | 'stone'
  | 'wood'
  | 'clay'
  | 'coal'
  | 'ore'
  | 'bar'
  | 'plank'
  | 'brick'
  | 'cord'
  | 'axe'
  | 'pick'
  | 'hammer'
  | 'wire'
  | 'boat';

export interface ItemDef {
  name: string;
  color: string;
  shape: ItemShape;
  tool?: { kind: ToolKind; tier: number };
  desc?: string;
}

export const ITEMS: Record<string, ItemDef> = {
  stick: { name: 'Stick', color: '#a67c52', shape: 'stick', desc: 'Tool handle and kindling.' },
  fiber: { name: 'Fiber', color: '#b7b55b', shape: 'fiber', desc: 'Turns into cord.' },
  stone: { name: 'Stone', color: '#9a978e', shape: 'stone', desc: 'Tools, furnace and walls.' },
  wood: { name: 'Wood', color: '#8a6234', shape: 'wood', desc: 'Planks, charcoal, building.' },
  sapling: { name: 'Sapling', color: '#6f9c4a', shape: 'sapling', desc: 'Plant it in the ground to grow a tree.' },
  clay: { name: 'Clay', color: '#b8825f', shape: 'clay', desc: 'Bricks and furnace.' },
  soil: { name: 'Soil', color: '#6f573c', shape: 'clay', desc: 'Dug ground. Use it to fill holes.' },
  coal: { name: 'Coal', color: '#3a3a3e', shape: 'coal', desc: 'Furnace fuel.' },
  copper_ore: { name: 'Copper Ore', color: '#4f9c8c', shape: 'ore', desc: 'Smelts into copper bars.' },
  iron_ore: { name: 'Iron Ore', color: '#a26244', shape: 'ore', desc: 'Needs a bronze pickaxe (next phase).' },
  copper_bar: { name: 'Copper Bar', color: '#c1743f', shape: 'bar', desc: 'Soft metal: wire and hammer.' },
  cord: { name: 'Cord', color: '#c9b98a', shape: 'cord', desc: 'Binds a handle and a tool head.' },
  plank: { name: 'Plank', color: '#b98f5c', shape: 'plank' },
  brick: { name: 'Brick', color: '#a9563c', shape: 'brick' },
  charcoal: { name: 'Charcoal', color: '#43403f', shape: 'coal', desc: 'Fuel made from wood at the campfire.' },
  stone_axe: { name: 'Stone Hatchet', color: '#8e8b82', shape: 'axe', tool: { kind: 'axe', tier: 1 }, desc: 'Cuts down trees.' },
  stone_pickaxe: { name: 'Stone Pickaxe', color: '#8e8b82', shape: 'pick', tool: { kind: 'pickaxe', tier: 1 }, desc: 'Mines coal and copper.' },
  copper_hammer: { name: 'Copper Hammer', color: '#c1743f', shape: 'hammer', desc: 'Opens the way to real metalwork.' },
  copper_wire: { name: 'Copper Wire', color: '#d08a52', shape: 'wire', desc: 'The base of electricity (next phase).' },
  boat: { name: 'Boat', color: '#8a6234', shape: 'boat', desc: 'Crosses the sea to the islands. Press V at the water edge.' },
};

export const TOOL_NAMES: Record<ToolKind, string[]> = {
  axe: ['hands', 'stone hatchet', 'copper axe', 'bronze axe'],
  pickaxe: ['hands', 'stone pickaxe', 'copper pickaxe', 'bronze pickaxe'],
};

/** Highest tool tier of this kind that the player carries. */
export function toolTier(inv: Record<string, number>, kind: ToolKind): number {
  let tier = 0;
  for (const [id, def] of Object.entries(ITEMS)) {
    if (def.tool?.kind !== kind) continue;
    if ((inv[id] ?? 0) > 0) tier = Math.max(tier, def.tool.tier);
  }
  return tier;
}

export interface NodeDef {
  name: string;
  /** null = gather with bare hands. */
  tool: ToolKind | null;
  tier: number;
  /** Seconds to gather with the minimum tool. */
  duration: number;
  yields: { item: string; count: number }[];
  /** Seconds to grow back. 0 = never comes back. */
  respawn: number;
  desc: string;
}

export const NODES: Record<string, NodeDef> = {
  stick: {
    name: 'Sticks',
    tool: null,
    tier: 0,
    duration: 1.2,
    yields: [{ item: 'stick', count: 2 }],
    respawn: 35,
    desc: 'Dry branches on the ground.',
  },
  fiber: {
    name: 'Grass',
    tool: null,
    tier: 0,
    duration: 1.1,
    yields: [{ item: 'fiber', count: 2 }],
    respawn: 30,
    desc: 'Fibers for cord.',
  },
  stone: {
    name: 'Loose Stone',
    tool: null,
    tier: 0,
    duration: 2,
    yields: [{ item: 'stone', count: 1 }],
    respawn: 0,
    desc: 'Stones that fit in one hand.',
  },
  tree: {
    name: 'Tree',
    tool: 'axe',
    tier: 1,
    duration: 4.5,
    yields: [
      { item: 'wood', count: 2 },
      { item: 'stick', count: 1 },
      { item: 'sapling', count: 3 },
    ],
    respawn: 0,
    desc: 'Needs a stone hatchet.',
  },
  clay: {
    name: 'Clay',
    tool: null,
    tier: 0,
    duration: 2.2,
    yields: [{ item: 'clay', count: 1 }],
    respawn: 70,
    desc: 'Mud from the water edge.',
  },
  coal: {
    name: 'Coal Vein',
    tool: 'pickaxe',
    tier: 1,
    duration: 4.5,
    yields: [{ item: 'coal', count: 1 }],
    respawn: 0,
    desc: 'Needs a stone pickaxe.',
  },
  copper: {
    name: 'Copper Rock',
    tool: 'pickaxe',
    tier: 1,
    duration: 5.5,
    yields: [{ item: 'copper_ore', count: 1 }],
    respawn: 0,
    desc: 'Green stains on the rock. Needs a stone pickaxe.',
  },
  iron: {
    name: 'Iron Rock',
    tool: 'pickaxe',
    tier: 3,
    duration: 7,
    yields: [{ item: 'iron_ore', count: 1 }],
    respawn: 0,
    desc: 'Real iron. Needs a bronze pickaxe — next phase.',
  },
};

export interface Recipe {
  id: string;
  out: { item: string; count: number };
  cost: Record<string, number>;
  /** Structure that must be near. */
  station?: string;
  /** Required discoveries. */
  requires?: string[];
  /** Discovery unlocked the first time you craft it. */
  unlock?: string;
  note?: string;
}

export const RECIPES: Recipe[] = [
  { id: 'cord', out: { item: 'cord', count: 1 }, cost: { fiber: 2 }, note: 'Fiber twisted by hand.' },
  {
    id: 'stone_axe',
    out: { item: 'stone_axe', count: 1 },
    cost: { stick: 2, stone: 3, cord: 1 },
    unlock: 'tools_stone',
    note: 'The first tool: cuts down trees.',
  },
  {
    id: 'stone_pickaxe',
    out: { item: 'stone_pickaxe', count: 1 },
    cost: { stick: 2, stone: 4, cord: 1 },
    unlock: 'tools_stone',
    note: 'Opens the stone: coal and copper.',
  },
  {
    id: 'plank',
    out: { item: 'plank', count: 2 },
    cost: { wood: 1 },
    station: 'workbench',
    requires: ['workbench'],
    note: 'Wood flattened at the workbench.',
  },
  {
    id: 'charcoal',
    out: { item: 'charcoal', count: 2 },
    cost: { wood: 2 },
    station: 'campfire',
    requires: ['fire'],
    note: 'Wood burned slowly at the campfire.',
  },
  {
    id: 'brick',
    out: { item: 'brick', count: 1 },
    cost: { clay: 2 },
    station: 'furnace',
    requires: ['ceramics'],
    note: 'Clay baked in the furnace.',
  },
  {
    id: 'copper_hammer',
    out: { item: 'copper_hammer', count: 1 },
    cost: { copper_bar: 2, stick: 1 },
    station: 'workbench',
    requires: ['copper'],
    note: 'The first metal worked cold.',
  },
  {
    id: 'copper_wire',
    out: { item: 'copper_wire', count: 2 },
    cost: { copper_bar: 1 },
    station: 'workbench',
    requires: ['copper'],
    note: 'Stretched wire — the start of electricity.',
  },
  {
    id: 'boat',
    out: { item: 'boat', count: 1 },
    cost: { wood: 10, cord: 3 },
    station: 'workbench',
    requires: ['workbench'],
    note: 'Reaches the islands far from the coast.',
  },
];

export interface BuildDef {
  id: string;
  name: string;
  cost: Record<string, number>;
  /** Blocks movement. */
  blocks: boolean;
  station?: string;
  storage?: boolean;
  furnace?: boolean;
  light?: boolean;
  requires?: string[];
  /** Discovery unlocked the first time you build it. */
  unlock?: string;
  desc: string;
}

export const BUILDS: BuildDef[] = [
  {
    id: 'campfire',
    name: 'Campfire',
    cost: { stick: 6, stone: 5 },
    blocks: false,
    station: 'campfire',
    light: true,
    unlock: 'fire',
    desc: 'Light, heat and charcoal.',
  },
  {
    id: 'workbench',
    name: 'Workbench',
    cost: { wood: 8, stone: 4 },
    blocks: true,
    station: 'workbench',
    requires: ['tools_stone'],
    unlock: 'workbench',
    desc: 'Planks, chests and worked metal.',
  },
  {
    id: 'floor',
    name: 'Plank Floor',
    cost: { plank: 1 },
    blocks: false,
    requires: ['workbench'],
    desc: 'A firm floor for the base.',
  },
  {
    id: 'wall',
    name: 'Stone Wall',
    cost: { stone: 3 },
    blocks: true,
    requires: ['tools_stone'],
    desc: 'Marks the land and blocks the way.',
  },
  {
    id: 'chest',
    name: 'Chest',
    cost: { plank: 8 },
    blocks: true,
    storage: true,
    requires: ['workbench'],
    desc: 'Stock shared by everyone.',
  },
  {
    id: 'furnace',
    name: 'Furnace',
    cost: { stone: 12, clay: 5 },
    blocks: true,
    furnace: true,
    light: true,
    requires: ['fire', 'workbench'],
    unlock: 'ceramics',
    desc: 'Smelts copper and bakes bricks with fuel.',
  },
];

/** What the furnace accepts: input → output. */
export const SMELTS: Record<string, { out: string; time: number; label: string }> = {
  copper_ore: { out: 'copper_bar', time: 4.5, label: 'Smelt copper' },
  clay: { out: 'brick', time: 3.5, label: 'Bake brick' },
};

export const FUELS = new Set(['coal', 'charcoal']);

export const DISCOVERIES: Record<string, { name: string; era: number }> = {
  tools_stone: { name: 'Knapped stone', era: 1 },
  fire: { name: 'Fire', era: 2 },
  workbench: { name: 'Workbench', era: 2 },
  ceramics: { name: 'Ceramics', era: 3 },
  copper: { name: 'Copper', era: 4 },
};

export const ERAS = [
  'Hands',
  'Stone',
  'Fire',
  'Ceramics',
  'Copper',
  'Bronze',
  'Iron',
  'Power',
  'Steam',
  'Electricity',
  'Electronics',
];

export const ERA_DESC = [
  'You have nothing. Pick up what the ground gives.',
  'Hatchet and pickaxe: wood and stone.',
  'Campfire: light, heat and charcoal.',
  'Furnace: turn clay into bricks and smelt metal.',
  'Copper: wire and hammer. Metal opens the next door.',
];

export function itemName(id: string): string {
  return ITEMS[id]?.name ?? id;
}

export function buildDef(id: string): BuildDef | undefined {
  return BUILDS.find((b) => b.id === id);
}

export function recipeById(id: string): Recipe | undefined {
  return RECIPES.find((r) => r.id === id);
}

export function formatCost(cost: Record<string, number>): string {
  return Object.entries(cost)
    .map(([id, n]) => `${n} ${itemName(id)}`)
    .join(' · ');
}
