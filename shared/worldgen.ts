/** Infinite procedural generation: each tile is computed only from its world
 *  coordinates. So the map can grow in any direction: the new band fits the old
 *  one with no seam, because both use the same math.
 *
 *  The world is a deep ocean with continents, islands cut off by water (you can
 *  only reach them by boat), broad mountain ranges with cliff walls and snow
 *  peaks, and climate regions: plains, forests and deserts.
 */
import { MAP_H, MAP_W, MAX_CUT, SEA_LEVEL, digHeight } from './constants.ts';
import {
  TILE_DESERT,
  TILE_FOREST,
  TILE_GRASS,
  TILE_HILL,
  TILE_ROCK,
  TILE_SAND,
  TILE_SNOW,
  TILE_WATER,
} from './types.ts';

export interface WorldNodeSeed {
  id: number;
  type: string;
  x: number;
  y: number;
}

export interface World {
  w: number;
  h: number;
  tiles: number[];
  /** Terrain height per tile (0 = sea level, below that is water). */
  heights: number[];
  nodes: WorldNodeSeed[];
  /** Veins hidden under the ground: only digging reaches them. */
  buried: { x: number; y: number; type: string; depth: number }[];
  /** Spawn in coordinates of the current grid. */
  spawn: { x: number; y: number };
  /** World coordinate of the grid corner (0,0). */
  ox: number;
  oy: number;
}

/** Stable resource id: it depends only on the tile, never on list order. */
export function nodeId(x: number, y: number): number {
  return (y + 1048576) * 2097152 + (x + 1048576);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function smoothstep(a: number, b: number, v: number): number {
  const t = clamp01((v - a) / (b - a || 1e-6));
  return t * t * (3 - 2 * t);
}

function hash2(seed: number, x: number, y: number, salt = 0): number {
  let h =
    (seed ^
      Math.imul(x | 0, 374761393) ^
      Math.imul(y | 0, 668265263) ^
      Math.imul(salt | 0, 2246822519)) |
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise(seed: number, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const n00 = hash2(seed, x0, y0);
  const n10 = hash2(seed, x0 + 1, y0);
  const n01 = hash2(seed, x0, y0 + 1);
  const n11 = hash2(seed, x0 + 1, y0 + 1);
  const a = n00 + (n10 - n00) * sx;
  const b = n01 + (n11 - n01) * sx;
  return a + (b - a) * sy;
}

function fbm(seed: number, x: number, y: number, octaves = 4): number {
  let v = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    v += valueNoise(seed + i * 7919, x * freq, y * freq) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return v / norm;
}

/**
 * Species field, 0..1: which trees grow in a place. Low values give pine,
 * high values give an old mixed wood.
 */
export function groveAt(seed: number, x: number, y: number): number {
  // The coordinates move by a second, tighter noise before they reach the
  // grove field: the edge of a grove wanders, it is not a smooth blob.
  const wx = x + (fbm(seed + 1411, x * 0.033, y * 0.033, 2) - 0.5) * 9;
  const wy = y + (fbm(seed + 1511, x * 0.033, y * 0.033, 2) - 0.5) * 9;
  return fbm(seed + 1301, wx * 0.018, wy * 0.018, 3);
}

/**
 * Wood thickness, 0..1: how many trees a place holds. It is a separate field
 * from the species, so a closed pine wood and a thin mixed wood both exist.
 * 0 is open ground, 1 is a closed canopy.
 */
export function woodAt(seed: number, x: number, y: number): number {
  // The same warp as the grove field, so the rim of a wood is ragged too.
  const wx = x + (fbm(seed + 1613, x * 0.041, y * 0.041, 2) - 0.5) * 7;
  const wy = y + (fbm(seed + 1721, x * 0.041, y * 0.041, 2) - 0.5) * 7;
  // The smoothstep pushes the middle apart: thin and thick patches are clear
  // places, not a soft gradient.
  const d = smoothstep(0.34, 0.66, fbm(seed + 2203, wx * 0.016, wy * 0.016, 4));
  return d * d;
}

/**
 * Height (0..1) of a tile from its world coordinates.
 * `sx, sy` is the spawn: near it the terrain is calm, so the first step is
 * simple; far away, continents, islands and mountain ranges apply.
 */
export function elevation(seed: number, x: number, y: number, sx: number, sy: number): number {
  const d = Math.hypot(x - sx, y - sy);
  const home = 1 - smoothstep(16, 34, d);
  // Wide continents and smaller islands: the continent mask erases the
  // islands, so real sea is left between one land and another.
  const cont = smoothstep(0.485, 0.55, fbm(seed + 101, x * 0.008, y * 0.008, 5));
  const isl = smoothstep(0.55, 0.62, fbm(seed + 307, x * 0.023, y * 0.023, 4)) * (1 - cont);
  const mass = Math.max(cont, isl, home);
  // Mountain range: broad ridged noise with a mountain-region mask. The ridges
  // are wide, not one tile, so a range runs for many tiles.
  const ridge = Math.pow(1 - Math.abs(fbm(seed + 311, x * 0.018, y * 0.018, 5) * 2 - 1), 2);
  const mtnMask = smoothstep(0.47, 0.58, fbm(seed + 577, x * 0.014, y * 0.014, 3));
  const detail = fbm(seed + 1201, x * 0.085, y * 0.085, 3) - 0.5;
  const mountain = ridge * mtnMask * mass;
  // Varied crests: without this the top of a range is one flat plateau.
  const crest = (fbm(seed + 1601, x * 0.05, y * 0.05, 4) - 0.5) * 0.2 * mountain;
  // Rocky roughness: the mountain top is not one smooth dome.
  const rough = (fbm(seed + 1709, x * 0.19, y * 0.19, 2) - 0.5) * 0.1 * mountain;
  // The core of the range climbs in a short step: the flank becomes a cliff.
  // It only applies inland — on the beach the mountain would lift the sea.
  const inland = smoothstep(0.7, 0.9, mass);
  const wall = smoothstep(0.55, 0.82, mountain);
  let e = mass * 0.42 + (mountain * 0.24 + wall * 0.26) * inland + (crest + rough) * inland + detail * 0.05;
  // Deep sea: far from any land mass, the ground drops a lot.
  e -= (1 - mass) * 0.34;
  // Spawn clearing: flat and above the sea, with no mountain on top.
  const k = smoothstep(4, 11, d);
  e = 0.4 * (1 - k) + e * k;
  return Math.max(-0.25, Math.min(1, e));
}

/** "Starter kit" resource: a fixed ring around the spawn. */
function kitSpots(seed: number, sx: number, sy: number): Map<number, string> {
  const out = new Map<number, string>();
  const ring = ['stick', 'fiber', 'stone', 'stick', 'tree', 'fiber', 'stone', 'stick', 'tree', 'fiber'];
  for (let k = 0; k < ring.length; k++) {
    const a = (k / ring.length) * Math.PI * 2 + (hash2(seed, 0, 0, 21) - 0.5) * 0.4;
    const r = 3.6 + (k % 4) * 1.3 + hash2(seed, k, 3, 23) * 1.1;
    const x = Math.round(sx + Math.cos(a) * r);
    const y = Math.round(sy + Math.sin(a) * r);
    out.set(nodeId(x, y), ring[k]);
  }
  // First coal and first copper a little farther out: the pickaxe gets use.
  const ores: [string, number][] = [
    ['coal', 0.6],
    ['copper', 2.4],
    ['coal', 3.9],
  ];
  for (const [type, shift] of ores) {
    const a = shift + (hash2(seed, 7, 9, 29) - 0.5) * 0.3;
    const r = 10 + hash2(seed, 3, 5, 31) * 4;
    const x = Math.round(sx + Math.cos(a) * r);
    const y = Math.round(sy + Math.sin(a) * r);
    if (!out.has(nodeId(x, y))) out.set(nodeId(x, y), type);
  }
  return out;
}

export function generateWorld(
  seed: number,
  w = MAP_W,
  h = MAP_H,
  ox = 0,
  oy = 0,
  spawnX = Math.floor(MAP_W / 2),
  spawnY = Math.floor(MAP_H / 2),
): World {
  const tiles = new Array<number>(w * h).fill(TILE_GRASS);
  const heights = new Array<number>(w * h).fill(0);
  const nodes: WorldNodeSeed[] = [];
  const buried: { x: number; y: number; type: string; depth: number }[] = [];
  const kit = kitSpots(seed, spawnX, spawnY);

  // Height with a 1-tile border: the coast needs to see its neighbor.
  const gw = w + 2;
  const gh = h + 2;
  const eh = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      eh[gy * gw + gx] = elevation(seed, ox + gx - 1, oy + gy - 1, spawnX, spawnY);
    }
  }
  const H = (x: number, y: number): number => eh[(y + 1) * gw + (x + 1)];
  const wet = (x: number, y: number): boolean => H(x, y) < SEA_LEVEL;

  const maxCutsAt = (x: number, y: number): number => {
    const base = H(x, y);
    let c = 0;
    while (c < MAX_CUT && digHeight(base, c + 1) >= SEA_LEVEL + 0.02) c++;
    return c;
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const gx = ox + x;
      const gy = oy + y;
      const e = H(x, y);
      heights[i] = e;
      // Climate: wide, low-frequency fields. Hot and dry gives desert;
      // wet gives forest; the rest is open plain.
      const moist = fbm(seed + 821, gx * 0.011, gy * 0.011, 4);
      const heat = fbm(seed + 907, gx * 0.0055, gy * 0.0055, 3);
      const dry = smoothstep(0.5, 0.62, heat) * (1 - smoothstep(0.4, 0.52, moist));
      const coast = wet(x + 1, y) || wet(x - 1, y) || wet(x, y + 1) || wet(x, y - 1);
      let t: number;
      if (e < SEA_LEVEL) t = TILE_WATER;
      else if (e < SEA_LEVEL + 0.032 || coast) t = TILE_SAND;
      else if (e > 0.945) t = TILE_SNOW;
      else if (e > 0.7) t = TILE_ROCK;
      else if (e > 0.56) t = TILE_HILL;
      else if (dry > 0.55) t = TILE_DESERT;
      else t = moist > 0.55 ? TILE_FOREST : TILE_GRASS;
      tiles[i] = t;
      if (t === TILE_WATER) continue;

      // Clean spawn: no resource on top of the first step.
      const sd = Math.hypot(gx - spawnX, gy - spawnY);
      if (sd < 2.6) continue;
      // Low sand (sandbar) fades into the smoothed water of the shader.
      // A resource there would float, so only the high beach gets a resource.
      if (t === TILE_SAND && e < SEA_LEVEL + 0.05) continue;

      const id = nodeId(gx, gy);
      const fixed = kit.get(id);
      let type: string | null = fixed ?? null;
      if (!type) {
        const roll = hash2(seed, gx, gy, 33);
        // Woodland comes in wide patches: a closed wood and a thin stand are
        // often only a short walk apart. The thickness field is separate from
        // the species field, so the density never follows the tree type.
        const wood = woodAt(seed, gx, gy);
        const density = Math.sqrt(wood);
        // The wood thins out as the ground nears the water, so a forest does
        // not end in a straight line at the beach.
        let shore = 4;
        if (t !== TILE_SAND) {
          for (let d = 1; d <= 3 && shore === 4; d++) {
            const wetAt = (ax: number, ay: number): boolean =>
              ax >= -1 && ay >= -1 && ax <= w && ay <= h && wet(ax, ay);
            if (wetAt(x + d, y) || wetAt(x - d, y) || wetAt(x, y + d) || wetAt(x, y - d)) shore = d;
          }
        }
        const fringe = t === TILE_SAND ? 1 : 0.45 + 0.55 * smoothstep(1, 3, shore);
        if (t === TILE_GRASS) {
          // Clay sits on near-water grass, but only on ground where no tree
          // grew: the tree roll runs first, so clay never empties the field.
          const inlandWater =
            wet(x + 2, y) || wet(x - 2, y) || wet(x, y + 2) || wet(x, y - 2);
          if (roll < 0.011) type = 'stone';
          else if (roll < 0.045) type = 'stick';
          else if (roll < 0.085) type = 'fiber';
          else if (roll < 0.085 + 0.33 * wood * fringe) type = 'tree';
          else if (inlandWater && hash2(seed, gx, gy, 34) < 0.06) type = 'clay';
        } else if (t === TILE_FOREST) {
          const trees = Math.min(0.56, (0.004 + 0.6 * wood) * fringe);
          if (roll < trees) type = 'tree';
          else if (roll < trees + 0.03) type = 'stick';
          else if (roll < trees + 0.045) type = 'fiber';
        } else if (t === TILE_DESERT) {
          // Dry ground: stone and dry sticks, never trees or clay.
          if (roll < 0.035) type = 'stone';
          else if (roll < 0.045) type = 'stick';
          else if (roll < 0.05) type = 'coal';
        } else if (t === TILE_HILL) {
          const trees = Math.min(0.4, (0.005 + 0.34 * wood) * fringe);
          if (roll < trees) type = 'tree';
          else if (roll < trees + 0.05) type = 'stone';
          else if (roll < trees + 0.065) type = 'coal';
          else if (roll < trees + 0.075 && e > 0.7) type = 'copper';
          else if (roll < trees + 0.082 && e > 0.78) type = 'iron';
          else if (roll < trees + 0.11) type = 'fiber';
        } else if (t === TILE_SAND) {
          // Palms follow the same patches as the woods, but the shore always
          // keeps a few.
          if (roll < 0.035 + 0.09 * density) type = 'tree';
        } else if (t === TILE_ROCK) {
          if (roll < 0.06) type = 'stone';
          else if (roll < 0.1) type = 'coal';
          else if (roll < 0.13) type = 'copper';
          else if (roll < 0.145) type = 'iron';
        }
      }
      // Grid coordinates (the id uses world coordinates, which do not change as the map grows).
      if (type) nodes.push({ id, type, x, y });

      // ---------- buried ore ----------
      if (t !== TILE_ROCK && t !== TILE_HILL) continue;
      if (hash2(seed, gx, gy, 41) > 0.5) continue;
      const max = maxCutsAt(x, y);
      if (max < 2) continue;
      const roll = hash2(seed, gx, gy, 43);
      let vein: string | null = null;
      let depth = 2;
      if (t === TILE_ROCK) {
        if (roll < 0.05) vein = 'coal';
        else if (roll < 0.09) {
          vein = 'copper';
          depth = 3;
        } else if (roll < 0.13 && max >= 4) {
          vein = 'copper';
          depth = Math.min(max, 4 + Math.floor(hash2(seed, gx, gy, 47) * 3));
        } else if (roll < 0.145 && max >= 6) {
          vein = 'iron';
          depth = Math.min(max, 6 + Math.floor(hash2(seed, gx, gy, 53) * 2));
        }
      } else {
        if (roll < 0.035) vein = 'coal';
        else if (roll < 0.06) {
          vein = 'copper';
          depth = 2 + Math.floor(hash2(seed, gx, gy, 59) * 2);
        } else if (roll < 0.07 && max >= 5) {
          vein = 'copper';
          depth = Math.min(max, 5 + Math.floor(hash2(seed, gx, gy, 61) * 3));
        } else if (roll < 0.075 && max >= 6) {
          vein = 'iron';
          depth = Math.min(max, 6 + Math.floor(hash2(seed, gx, gy, 67) * 2));
        }
      }
      if (vein) buried.push({ x, y, type: vein, depth: Math.min(max, Math.max(1, depth)) });
    }
  }

  return {
    w,
    h,
    tiles,
    heights,
    nodes,
    buried,
    spawn: { x: spawnX - ox, y: spawnY - oy },
    ox,
    oy,
  };
}
