/** Constantes de simulação compartilhadas entre cliente e servidor. */

export const TICK_HZ = 15;
export const TICK_MS = 1000 / TICK_HZ;

/** Dimensões do losango de um tile em pixels, no zoom 1. */
export const TILE_W = 64;
export const TILE_H = 32;

/** Tamanho inicial do mapa. O mundo cresce depois, conforme a exploração. */
export const MAP_W = 96;
export const MAP_H = 96;
/** Quantos tiles o mapa ganha de cada lado quando alguém chega perto da borda. */
export const GROW_BAND = 28;
/** Distância da borda que dispara o crescimento do mapa. */
export const GROW_MARGIN = 24;

/** Altura (0..1) abaixo da qual o tile é água. */
export const SEA_LEVEL = 0.30;
/** Quantos pixels de altura cada 0.1 de relevo projeta no eixo Y. */
export const HEIGHT_PX = 330;

/** Quanto o chão desce a cada corte de escavação. */
export const DIG_STEP = 0.07;
/** Quanto desce cada corte depois do terceiro: o poço fundo não afunda o mapa. */
export const DIG_STEP_DEEP = 0.045;
/** Cortes máximos no mesmo tile. */
export const MAX_CUT = 10;

/** Quanto o chão desce com `cuts` cortes (0 = chão original). */
export function digDepth(cuts: number): number {
  const c = Math.max(0, Math.min(MAX_CUT, Math.floor(cuts)));
  return Math.min(c, 3) * DIG_STEP + Math.max(0, c - 3) * DIG_STEP_DEEP;
}

/** Altura do chão depois de `cuts` cortes. */
export function digHeight(base: number, cuts: number): number {
  return base - digDepth(cuts);
}

/** Velocidade do personagem em tiles por segundo. */
export const PLAYER_SPEED = 3.6;
/** Distância (em tiles) para começar a coletar. */
export const GATHER_RANGE = 1.7;
/** Distância (em tiles) para abrir baú / forno / bancada. */
export const INTERACT_RANGE = 2.6;
/** Distância (em tiles) para construir. */
export const BUILD_RANGE = 5;

/** Distância (em tiles) para escavar ou aterrar o chão. */
export const DIG_RANGE = 2.4;

export const INVENTORY_FULL_NOTE = 'Espaço cheio';

export const PLAYER_COLORS = [
  '#e0b34c',
  '#5fa8dc',
  '#d0715d',
  '#86b96b',
  '#b184cc',
  '#db8f56',
  '#57c2b3',
  '#d8d3c6',
];

export const SAVE_INTERVAL_MS = 30_000;
