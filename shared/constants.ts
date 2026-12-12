/** Simulation constants shared by client and server. */

export const TICK_HZ = 15;
export const TICK_MS = 1000 / TICK_HZ;

/** Browser token: lowercase letters, digits and dashes, 8 to 64 chars. */
export const TOKEN_RE = /^[a-z0-9-]{8,64}$/;

/** Size of one tile diamond in pixels, at zoom 1. */
export const TILE_W = 64;
export const TILE_H = 32;

/** Initial map size. The world grows later, as players explore. */
export const MAP_W = 96;
export const MAP_H = 96;
/** How many tiles the map gains on each side when someone nears the edge. */
export const GROW_BAND = 28;
/** Distance from the edge that starts the map growth. */
export const GROW_MARGIN = 24;

/** Height (0..1) below which the tile is water. */
export const SEA_LEVEL = 0.30;
/** How many pixels of height each 0.1 of relief casts on the Y axis. */
export const HEIGHT_PX = 330;

/** How much the ground drops with each dig cut. */
export const DIG_STEP = 0.07;
/** How much each cut drops after the third: a deep pit does not sink the map. */
export const DIG_STEP_DEEP = 0.045;
/** Maximum cuts on the same tile. */
export const MAX_CUT = 10;
/** Maximum dirt layers piled above the original ground (negative cuts). */
export const MAX_MOUND = 2;
/** The ground rises this much for each layer of a placed dirt block. */
export const MOUND_LIFT = 0.05;

/** How much the ground drops with `cuts` cuts (0 = original ground, < 0 = a dirt pile). */
export function digDepth(cuts: number): number {
  const c = Math.floor(cuts);
  if (c < 0) return Math.max(c, -MAX_MOUND) * DIG_STEP;
  const k = Math.min(c, MAX_CUT);
  return Math.min(k, 3) * DIG_STEP + Math.max(0, k - 3) * DIG_STEP_DEEP;
}

/** Ground height after `cuts` cuts. */
export function digHeight(base: number, cuts: number): number {
  return base - digDepth(cuts);
}

/** Character speed in tiles per second. */
export const PLAYER_SPEED = 3.6;
/** Distance (in tiles) to start gathering. */
export const GATHER_RANGE = 1.7;
/** Distance (in tiles) to open a chest / furnace / workbench. */
export const INTERACT_RANGE = 2.6;
/** Distance (in tiles) to build. */
export const BUILD_RANGE = 5;

/** Distance (in tiles) to dig or fill the ground. */
export const DIG_RANGE = 2.4;

export const INVENTORY_FULL_NOTE = 'Inventory full';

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
