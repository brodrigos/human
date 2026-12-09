/** Catálogo do jogo: itens, recursos, receitas, construções e eras.
 *  Tudo em dados para balancear sem tocar na lógica. */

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
  stick: { name: 'Graveto', color: '#a67c52', shape: 'stick', desc: 'Cabo de ferramentas e lenha miúda.' },
  fiber: { name: 'Fibra', color: '#b7b55b', shape: 'fiber', desc: 'Vira corda.' },
  stone: { name: 'Pedra', color: '#9a978e', shape: 'stone', desc: 'Ferramentas, forno e paredes.' },
  wood: { name: 'Madeira', color: '#8a6234', shape: 'wood', desc: 'Tábuas, carvão vegetal, construção.' },
  sapling: { name: 'Muda', color: '#6f9c4a', shape: 'sapling', desc: 'Plante no chão para nascer uma árvore.' },
  clay: { name: 'Argila', color: '#b8825f', shape: 'clay', desc: 'Tijolos e forno.' },
  soil: { name: 'Terra', color: '#6f573c', shape: 'clay', desc: 'Chão escavado. Serve para aterrar covas.' },
  coal: { name: 'Carvão', color: '#3a3a3e', shape: 'coal', desc: 'Combustível do forno.' },
  copper_ore: { name: 'Minério de cobre', color: '#4f9c8c', shape: 'ore', desc: 'Funde em barras de cobre.' },
  iron_ore: { name: 'Minério de ferro', color: '#a26244', shape: 'ore', desc: 'Precisa de picareta de bronze (próxima fase).' },
  copper_bar: { name: 'Barra de cobre', color: '#c1743f', shape: 'bar', desc: 'Metal maleável: fios e martelo.' },
  cord: { name: 'Corda', color: '#c9b98a', shape: 'cord', desc: 'Amarra cabo e cabeça de ferramenta.' },
  plank: { name: 'Tábua', color: '#b98f5c', shape: 'plank' },
  brick: { name: 'Tijolo', color: '#a9563c', shape: 'brick' },
  charcoal: { name: 'Carvão vegetal', color: '#43403f', shape: 'coal', desc: 'Combustível feito de madeira na fogueira.' },
  stone_axe: { name: 'Machadinha', color: '#8e8b82', shape: 'axe', tool: { kind: 'axe', tier: 1 }, desc: 'Derruba árvores.' },
  stone_pickaxe: { name: 'Picareta de pedra', color: '#8e8b82', shape: 'pick', tool: { kind: 'pickaxe', tier: 1 }, desc: 'Minera carvão e cobre.' },
  copper_hammer: { name: 'Martelo de cobre', color: '#c1743f', shape: 'hammer', desc: 'Abre caminho para a metalurgia de verdade.' },
  copper_wire: { name: 'Fio de cobre', color: '#d08a52', shape: 'wire', desc: 'A base da eletricidade (próxima fase).' },
  boat: { name: 'Barco', color: '#8a6234', shape: 'boat', desc: 'Atravessa o mar até as ilhas. Aperte V na beira da água.' },
};

export const TOOL_NAMES: Record<ToolKind, string[]> = {
  axe: ['mãos', 'machadinha', 'machado de cobre', 'machado de bronze'],
  pickaxe: ['mãos', 'picareta de pedra', 'picareta de cobre', 'picareta de bronze'],
};

/** Maior nível de ferramenta do tipo que o jogador carrega. */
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
  /** null = coleta com as mãos. */
  tool: ToolKind | null;
  tier: number;
  /** Segundos de coleta com a ferramenta mínima. */
  duration: number;
  yields: { item: string; count: number }[];
  /** Segundos para voltar a nascer. 0 = nunca volta. */
  respawn: number;
  desc: string;
}

export const NODES: Record<string, NodeDef> = {
  stick: {
    name: 'Gravetos',
    tool: null,
    tier: 0,
    duration: 1.2,
    yields: [{ item: 'stick', count: 2 }],
    respawn: 35,
    desc: 'Galhos secos no chão.',
  },
  fiber: {
    name: 'Capim',
    tool: null,
    tier: 0,
    duration: 1.1,
    yields: [{ item: 'fiber', count: 2 }],
    respawn: 30,
    desc: 'Fibras para corda.',
  },
  stone: {
    name: 'Pedra solta',
    tool: null,
    tier: 0,
    duration: 2,
    yields: [{ item: 'stone', count: 1 }],
    respawn: 0,
    desc: 'Pedras que cabem na mão.',
  },
  tree: {
    name: 'Árvore',
    tool: 'axe',
    tier: 1,
    duration: 4.5,
    yields: [
      { item: 'wood', count: 2 },
      { item: 'stick', count: 1 },
      { item: 'sapling', count: 3 },
    ],
    respawn: 0,
    desc: 'Precisa de machadinha.',
  },
  clay: {
    name: 'Argila',
    tool: null,
    tier: 0,
    duration: 2.2,
    yields: [{ item: 'clay', count: 1 }],
    respawn: 70,
    desc: 'Barro da beira da água.',
  },
  coal: {
    name: 'Veio de carvão',
    tool: 'pickaxe',
    tier: 1,
    duration: 4.5,
    yields: [{ item: 'coal', count: 1 }],
    respawn: 0,
    desc: 'Precisa de picareta de pedra.',
  },
  copper: {
    name: 'Rocha de cobre',
    tool: 'pickaxe',
    tier: 1,
    duration: 5.5,
    yields: [{ item: 'copper_ore', count: 1 }],
    respawn: 0,
    desc: 'Manchas verdes na pedra. Precisa de picareta de pedra.',
  },
  iron: {
    name: 'Rocha de ferro',
    tool: 'pickaxe',
    tier: 3,
    duration: 7,
    yields: [{ item: 'iron_ore', count: 1 }],
    respawn: 0,
    desc: 'Ferro de verdade. Precisa de picareta de bronze — próxima fase.',
  },
};

export interface Recipe {
  id: string;
  out: { item: string; count: number };
  cost: Record<string, number>;
  /** Estrutura que precisa estar por perto. */
  station?: string;
  /** Descobertas necessárias. */
  requires?: string[];
  /** Descoberta liberada ao fabricar pela primeira vez. */
  unlock?: string;
  note?: string;
}

export const RECIPES: Recipe[] = [
  { id: 'cord', out: { item: 'cord', count: 1 }, cost: { fiber: 2 }, note: 'Fibra torcida à mão.' },
  {
    id: 'stone_axe',
    out: { item: 'stone_axe', count: 1 },
    cost: { stick: 2, stone: 3, cord: 1 },
    unlock: 'tools_stone',
    note: 'A primeira ferramenta: derruba árvores.',
  },
  {
    id: 'stone_pickaxe',
    out: { item: 'stone_pickaxe', count: 1 },
    cost: { stick: 2, stone: 4, cord: 1 },
    unlock: 'tools_stone',
    note: 'Abre a pedra: carvão e cobre.',
  },
  {
    id: 'plank',
    out: { item: 'plank', count: 2 },
    cost: { wood: 1 },
    station: 'workbench',
    requires: ['workbench'],
    note: 'Madeira aplainada na bancada.',
  },
  {
    id: 'charcoal',
    out: { item: 'charcoal', count: 2 },
    cost: { wood: 2 },
    station: 'campfire',
    requires: ['fire'],
    note: 'Madeira queimada devagar na fogueira.',
  },
  {
    id: 'brick',
    out: { item: 'brick', count: 1 },
    cost: { clay: 2 },
    station: 'furnace',
    requires: ['ceramics'],
    note: 'Argila cozida no forno.',
  },
  {
    id: 'copper_hammer',
    out: { item: 'copper_hammer', count: 1 },
    cost: { copper_bar: 2, stick: 1 },
    station: 'workbench',
    requires: ['copper'],
    note: 'O primeiro metal trabalhado a frio.',
  },
  {
    id: 'copper_wire',
    out: { item: 'copper_wire', count: 2 },
    cost: { copper_bar: 1 },
    station: 'workbench',
    requires: ['copper'],
    note: 'Fio esticado — o começo da eletricidade.',
  },
  {
    id: 'boat',
    out: { item: 'boat', count: 1 },
    cost: { wood: 10, cord: 3 },
    station: 'workbench',
    requires: ['workbench'],
    note: 'Chega às ilhas que ficam longe da costa.',
  },
];

export interface BuildDef {
  id: string;
  name: string;
  cost: Record<string, number>;
  /** Bloqueia passagem. */
  blocks: boolean;
  station?: string;
  storage?: boolean;
  furnace?: boolean;
  light?: boolean;
  requires?: string[];
  /** Descoberta liberada ao construir pela primeira vez. */
  unlock?: string;
  desc: string;
}

export const BUILDS: BuildDef[] = [
  {
    id: 'campfire',
    name: 'Fogueira',
    cost: { stick: 6, stone: 5 },
    blocks: false,
    station: 'campfire',
    light: true,
    unlock: 'fire',
    desc: 'Luz, calor e carvão vegetal.',
  },
  {
    id: 'workbench',
    name: 'Bancada',
    cost: { wood: 8, stone: 4 },
    blocks: true,
    station: 'workbench',
    requires: ['tools_stone'],
    unlock: 'workbench',
    desc: 'Tábuas, baús e metal trabalhado.',
  },
  {
    id: 'floor',
    name: 'Piso de tábua',
    cost: { plank: 1 },
    blocks: false,
    requires: ['workbench'],
    desc: 'Um chão firme para a base.',
  },
  {
    id: 'wall',
    name: 'Parede de pedra',
    cost: { stone: 3 },
    blocks: true,
    requires: ['tools_stone'],
    desc: 'Marca o território e bloqueia passagem.',
  },
  {
    id: 'chest',
    name: 'Baú',
    cost: { plank: 8 },
    blocks: true,
    storage: true,
    requires: ['workbench'],
    desc: 'Estoque compartilhado entre todos.',
  },
  {
    id: 'furnace',
    name: 'Forno',
    cost: { stone: 12, clay: 5 },
    blocks: true,
    furnace: true,
    light: true,
    requires: ['fire', 'workbench'],
    unlock: 'ceramics',
    desc: 'Funde cobre e coze tijolos com combustível.',
  },
];

/** O que o forno aceita: entrada → saída. */
export const SMELTS: Record<string, { out: string; time: number; label: string }> = {
  copper_ore: { out: 'copper_bar', time: 4.5, label: 'Fundir cobre' },
  clay: { out: 'brick', time: 3.5, label: 'Cozer tijolo' },
};

export const FUELS = new Set(['coal', 'charcoal']);

export const DISCOVERIES: Record<string, { name: string; era: number }> = {
  tools_stone: { name: 'Pedra lascada', era: 1 },
  fire: { name: 'Fogo', era: 2 },
  workbench: { name: 'Bancada', era: 2 },
  ceramics: { name: 'Cerâmica', era: 3 },
  copper: { name: 'Cobre', era: 4 },
};

export const ERAS = [
  'Mãos',
  'Pedra',
  'Fogo',
  'Cerâmica',
  'Cobre',
  'Bronze',
  'Ferro',
  'Energia',
  'Vapor',
  'Eletricidade',
  'Eletrônica',
];

export const ERA_DESC = [
  'Você não tem nada. Cate o que o chão dá.',
  'Machadinha e picareta: madeira e pedra.',
  'Fogueira: luz, calor e carvão vegetal.',
  'Forno: transformar argila e fundir metal.',
  'Cobre: fios e martelo. O metal abre a próxima porta.',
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
