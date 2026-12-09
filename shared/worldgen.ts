/** Geração procedural infinita: cada tile é calculado só pelas suas coordenadas
 *  do mundo. Assim o mapa pode crescer em qualquer direção: a faixa nova encaixa
 *  na antiga sem emenda, porque as duas usam a mesma conta.
 *
 *  O mundo é um oceano fundo com continentes, ilhas separadas por água (só dá
 *  para chegar de barco) e morros muito altos, com paredões, para as cavernas
 *  do futuro.
 */
import { MAP_H, MAP_W, MAX_CUT, SEA_LEVEL, digHeight } from './constants.ts';
import {
  TILE_FOREST,
  TILE_GRASS,
  TILE_HILL,
  TILE_ROCK,
  TILE_SAND,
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
  /** Altura do terreno por tile (0 = nível do mar, abaixo disso é água). */
  heights: number[];
  nodes: WorldNodeSeed[];
  /** Veios escondidos sob o chão: só a escavação chega neles. */
  buried: { x: number; y: number; type: string; depth: number }[];
  /** Nascimento em coordenadas da grade atual. */
  spawn: { x: number; y: number };
  /** Coordenada do mundo do canto (0,0) da grade. */
  ox: number;
  oy: number;
}

/** Id estável de recurso: depende só do tile, nunca da ordem da lista. */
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
 * Altura (0..1) de um tile pelas coordenadas do mundo.
 * `sx, sy` é o nascimento: perto dele o terreno é calmo, para o primeiro passo
 * ser simples; longe, valem continentes, ilhas e cordilheiras.
 */
export function elevation(seed: number, x: number, y: number, sx: number, sy: number): number {
  const d = Math.hypot(x - sx, y - sy);
  const home = 1 - smoothstep(16, 34, d);
  // Continentes largos e ilhas menores: a máscara de continente apaga as
  // ilhas, então sobra mar de verdade entre uma terra e outra.
  const cont = smoothstep(0.485, 0.55, fbm(seed + 101, x * 0.008, y * 0.008, 5));
  const isl = smoothstep(0.55, 0.62, fbm(seed + 307, x * 0.023, y * 0.023, 4)) * (1 - cont);
  const mass = Math.max(cont, isl, home);
  // Cordilheira: ruído "ridged" com máscara de região montanhosa.
  const ridge = Math.pow(1 - Math.abs(fbm(seed + 311, x * 0.04, y * 0.04, 4) * 2 - 1), 2);
  const mtnMask = smoothstep(0.49, 0.58, fbm(seed + 577, x * 0.016, y * 0.016, 3));
  const detail = fbm(seed + 1201, x * 0.085, y * 0.085, 3) - 0.5;
  const mountain = ridge * mtnMask * mass;
  // O miolo da serra sobe num degrau curto: o flanco vira paredão. Só vale
  // terra adentro — na praia a montanha levantaria o mar.
  const inland = smoothstep(0.78, 0.95, mass);
  const wall = smoothstep(0.52, 0.7, mountain);
  let e = mass * 0.4 + (mountain * 0.16 + wall * 0.4) * inland + detail * 0.05;
  // Mar fundo: longe de qualquer massa de terra, o chão desce muito.
  e -= (1 - mass) * 0.34;
  // Clareira de nascimento: plana e acima do mar, sem montanha em cima.
  const k = smoothstep(4, 11, d);
  e = 0.4 * (1 - k) + e * k;
  return Math.max(-0.25, Math.min(1, e));
}

/** Recurso de "kit inicial": anel fixo em volta do nascimento. */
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
  // Primeiro carvão e primeiro cobre um pouco mais longe: a picareta ganha uso.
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

  // Altura com uma borda de 1 tile: o litoral precisa ver o vizinho.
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
      const m = fbm(seed + 977, gx * 0.085, gy * 0.085, 4);
      const coast = wet(x + 1, y) || wet(x - 1, y) || wet(x, y + 1) || wet(x, y - 1);
      let t: number;
      if (e < SEA_LEVEL) t = TILE_WATER;
      else if (e < SEA_LEVEL + 0.032 || coast) t = TILE_SAND;
      else if (e > 0.92) t = TILE_ROCK;
      else if (e > 0.6) t = TILE_HILL;
      else t = m > 0.55 ? TILE_FOREST : TILE_GRASS;
      tiles[i] = t;
      if (t === TILE_WATER) continue;

      // Nascimento limpo: nenhum recurso em cima do primeiro passo.
      const sd = Math.hypot(gx - spawnX, gy - spawnY);
      if (sd < 2.6) continue;
      // Areia baixa (banco de areia) some na água suavizada do shader.
      // Recurso ali ficaria boiando, então só a praia alta ganha recurso.
      if (t === TILE_SAND && e < SEA_LEVEL + 0.05) continue;

      const id = nodeId(gx, gy);
      const fixed = kit.get(id);
      let type: string | null = fixed ?? null;
      if (!type) {
        const roll = hash2(seed, gx, gy, 33);
        if (t === TILE_GRASS) {
          // Argila fica no campo atrás da praia: banco de areia no meio do mar
          // não recebe recurso, então nada aparece boiando.
          const inlandWater =
            wet(x + 2, y) || wet(x - 2, y) || wet(x, y + 2) || wet(x, y - 2);
          if (inlandWater && roll < 0.09) type = 'clay';
          else if (roll < 0.012) type = 'stone';
          else if (roll < 0.05) type = 'stick';
          else if (roll < 0.08) type = 'fiber';
          else if (roll < 0.09) type = 'tree';
        } else if (t === TILE_FOREST) {
          if (roll < 0.16) type = 'tree';
          else if (roll < 0.19) type = 'stick';
          else if (roll < 0.205) type = 'fiber';
        } else if (t === TILE_HILL) {
          if (roll < 0.05) type = 'tree';
          else if (roll < 0.1) type = 'stone';
          else if (roll < 0.115) type = 'coal';
          else if (roll < 0.125 && e > 0.7) type = 'copper';
          else if (roll < 0.132 && e > 0.78) type = 'iron';
          else if (roll < 0.16) type = 'fiber';
        } else if (t === TILE_ROCK) {
          if (roll < 0.06) type = 'stone';
          else if (roll < 0.1) type = 'coal';
          else if (roll < 0.13) type = 'copper';
          else if (roll < 0.145) type = 'iron';
        }
      }
      // Coordenadas da grade (o id usa as do mundo, que não mudam ao crescer).
      if (type) nodes.push({ id, type, x, y });

      // ---------- minério enterrado ----------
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
