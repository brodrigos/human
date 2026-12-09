/** Geração determinística do mundo: semente → ilha com relevo, rios e recursos.
 *  O servidor é o dono da semente; todos os clientes recebem o mesmo mapa.
 *
 *  O relevo é a espinha dorsal do visual: morros, vales e rios saem de um campo
 *  de altura contínuo (`heights`, 0..1). O cliente usa esse mesmo campo para
 *  levantar o terreno em 2.5D, então o mapa precisa ser idêntico para todos. */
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
  type: string;
  x: number;
  y: number;
}

export interface World {
  w: number;
  h: number;
  tiles: number[];
  /** Altura do terreno por tile (0 = fundo do mar, 1 = pico). */
  heights: number[];
  nodes: WorldNodeSeed[];
  /** Veios escondidos sob o chão: só a escavação chega neles. */
  buried: { x: number; y: number; type: string; depth: number }[];
  spawn: { x: number; y: number };
}

function mulberry32(a: number): () => number {
  let s = a >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(seed: number, x: number, y: number): number {
  let h = (seed ^ Math.imul(x, 374761393) ^ Math.imul(y, 668265263)) | 0;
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

export function generateWorld(seed: number): World {
  const w = MAP_W;
  const h = MAP_H;
  const rand = mulberry32(seed ^ 0x9e3779b9);
  const center = (w - 1) / 2;

  // ---------- campo de altura ----------
  const raw = new Float32Array(w * h);
  let lo = Infinity;
  let hi = -Infinity;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const nx = x / (w - 1);
      const ny = y / (h - 1);
      const edge = Math.max(Math.abs(nx - 0.5), Math.abs(ny - 0.5)) * 2;
      // Massa de terra grande e irregular.
      const base = fbm(seed + 101, x * 0.045, y * 0.045, 5);
      // Cordilheira: ruído "ridged" dá cristas em vez de bolhas.
      const ridge = Math.pow(1 - Math.abs(fbm(seed + 311, x * 0.031, y * 0.031, 4) * 2 - 1), 2.1);
      // Vales: ruído de baixa frequência que escava canais largos.
      const valley = fbm(seed + 733, x * 0.026 + 40, y * 0.026 - 17, 3);
      let e = base * 0.5 + ridge * 0.62 - 0.16;
      // Detalhe local: lombas e covas de ~8 tiles, que dão volume ao relevo.
      e += (fbm(seed + 1201, x * 0.17, y * 0.17, 3) - 0.5) * 0.46;
      e -= Math.max(0, 0.52 - valley) * 0.35;
      e -= Math.pow(edge, 3.2) * 0.8;
      raw[y * w + x] = e;
      if (e < lo) lo = e;
      if (e > hi) hi = e;
    }
  }

  // Normaliza por percentis: o litoral profundo não deve achatar o interior.
  // Sem isso, quase toda a ilha ficaria acima do limite de rocha.
  const sorted = Array.from(raw).sort((a, b) => a - b);
  const pct = (q: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
  lo = pct(0.02);
  hi = pct(0.985);
  const span = Math.max(0.0001, hi - lo);
  const heights = new Array<number>(w * h);
  for (let i = 0; i < raw.length; i++) {
    // Float32Array arredonda: o mínimo pode ficar um fio abaixo de `lo`.
    const t = Math.max(0, Math.min(1, (raw[i] - lo) / span));
    // Curva suave: praias largas, interior com mais relevo.
    heights[i] = Math.pow(t, 1.35);
  }

  const tiles = new Array<number>(w * h).fill(TILE_GRASS);
  const at = (x: number, y: number): number => {
    if (x < 0 || y < 0 || x >= w || y >= h) return TILE_WATER;
    return tiles[y * w + x];
  };
  const setTile = (x: number, y: number, t: number): void => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    tiles[y * w + x] = t;
  };
  const heightAt = (x: number, y: number): number => {
    if (x < 0 || y < 0 || x >= w || y >= h) return 0;
    return heights[y * w + x];
  };

  // ---------- biomas ----------
  const moist = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const m = fbm(seed + 977, x * 0.085, y * 0.085, 4);
      moist[y * w + x] = m;
    }
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const e = heights[i];
      let t: number;
      // Praia contínua: areia até 1 tile de distância da água, para a costa
      // não virar um xadrez de areia e capim.
      const nearWater =
        heightAt(x + 1, y) < SEA_LEVEL ||
        heightAt(x - 1, y) < SEA_LEVEL ||
        heightAt(x, y + 1) < SEA_LEVEL ||
        heightAt(x, y - 1) < SEA_LEVEL;
      if (e < SEA_LEVEL) t = TILE_WATER;
      else if (e < SEA_LEVEL + 0.045 || nearWater) t = TILE_SAND;
      else if (e > 0.87) t = TILE_ROCK;
      else if (e > 0.68) t = TILE_HILL;
      else t = moist[i] > 0.55 ? TILE_FOREST : TILE_GRASS;
      tiles[i] = t;
    }
  }

  // ---------- rios ----------
  // Nascem no alto, descem pelo vizinho mais baixo e deságuam no mar.
  // A cada trecho deixamos um vau de areia: o rio nunca corta o mapa em dois.
  const carved = new Set<number>();
  const carve = (x: number, y: number): void => {
    if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return;
    const i = y * w + x;
    if (carved.has(i)) return;
    carved.add(i);
    tiles[i] = TILE_WATER;
    // A água é desenhada plana no nível do mar: se o leito fica acima dele, o
    // rio vira uma lombada d'água por cima do terreno. O leito tem que ficar
    // abaixo do plano d'água, sempre.
    heights[i] = Math.min(SEA_LEVEL - 0.008, heights[i] - 0.08);
  };

  const riverCount = 2 + (rand() < 0.55 ? 1 : 0);
  const sources: { x: number; y: number }[] = [];
  for (let attempt = 0; attempt < 900 && sources.length < riverCount; attempt++) {
    const x = 6 + Math.floor(rand() * (w - 12));
    const y = 6 + Math.floor(rand() * (h - 12));
    // Nascente em meia encosta, não no pico: o plano d'água é único, então um
    // rio que nasce a 0,7 teria que cavar um canyon para chegar ao mar.
    const h0 = heightAt(x, y);
    if (h0 < SEA_LEVEL + 0.08 || h0 > SEA_LEVEL + 0.28) continue;
    if (sources.some((s) => Math.hypot(s.x - x, s.y - y) < 22)) continue;
    sources.push({ x, y });
  }

  for (const src of sources) {
    let x = src.x;
    let y = src.y;
    let dirX = 0;
    let dirY = 0;
    const trail: { x: number; y: number }[] = [];
    for (let step = 0; step < 420; step++) {
      // Sempre 2 tiles de largura: na projeção isométrica um rio de 1 tile
      // diagonal vira uma corrente de losangos soltos.
      const wide = true;
      const px = dirY; // perpendicular ao sentido da correnteza
      const py = dirX;
      // A foz é quando o rio encontra água que já existia (mar ou lago). Testar
      // pela altura não serve: o leito do próprio rio já é baixo por construção.
      const metWater = at(x, y) === TILE_WATER;
      carve(x, y);
      if (wide) carve(x + px, y + py);
      trail.push({ x, y });
      if (metWater && step > 4) break;
      // Vau a cada ~9 tiles: areia rasa, dá para atravessar a pé.
      if (step > 6 && step % 9 === 0) {
        for (const [ox, oy] of [
          [0, 0],
          [px, py],
        ] as const) {
          const fx = x + ox;
          const fy = y + oy;
          if (fx < 1 || fy < 1 || fx >= w - 1 || fy >= h - 1) continue;
          setTile(fx, fy, TILE_SAND);
          heights[fy * w + fx] = Math.max(SEA_LEVEL + 0.012, heights[fy * w + fx]);
        }
      }
      let bestX = x;
      let bestY = y;
      let best = Infinity;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 1 || ny < 1 || nx >= w - 1 || ny >= h - 1) continue;
          const ni = ny * w + nx;
          if (carved.has(ni)) continue;
          let e = heights[ni];
          // Inércia: o rio prefere continuar na mesma direção.
          if (dx === dirX && dy === dirY) e -= 0.035;
          e += rand() * 0.012;
          if (e < best) {
            best = e;
            bestX = nx;
            bestY = ny;
          }
        }
      }
      if (bestX === x && bestY === y) break;
      dirX = bestX - x;
      dirY = bestY - y;
      x = bestX;
      y = bestY;
    }

    // Margens: areia úmida e um pouco de barro ao longo do curso.
    for (const p of trail) {
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const bx = p.x + dx;
        const by = p.y + dy;
        if (at(bx, by) !== TILE_WATER && rand() < 0.6) setTile(bx, by, TILE_SAND);
      }
    }
  }

  // ---------- ponto de nascimento ----------
  let spawn = { x: Math.floor(center), y: Math.floor(center) };
  const goodSpawn = (x: number, y: number): boolean => {
    const t = at(x, y);
    const e = heightAt(x, y);
    return (t === TILE_GRASS || t === TILE_FOREST) && e > SEA_LEVEL + 0.06 && e < 0.62;
  };
  // Escolhe um nascimento com vista: chão plano, mas com morro e água perto.
  // Cair sempre na planície esconde o relevo que o mapa tem.
  let bestScore = -1;
  for (let dy = -22; dy <= 22; dy += 3) {
    for (let dx = -22; dx <= 22; dx += 3) {
      const x = Math.floor(center) + dx;
      const y = Math.floor(center) + dy;
      if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) continue;
      if (!goodSpawn(x, y)) continue;
      let hill = 99;
      let water = 99;
      for (let oy = -9; oy <= 9; oy++) {
        for (let ox = -9; ox <= 9; ox++) {
          const i = (y + oy) * w + (x + ox);
          const d = Math.hypot(ox, oy);
          if (d > 9) continue;
          const tt = tiles[i];
          if (tt === TILE_HILL || tt === TILE_ROCK) hill = Math.min(hill, d);
          else if (tt === TILE_WATER) water = Math.min(water, d);
        }
      }
      const hillScore = hill >= 3 && hill <= 8 ? 3 : hill < 3 ? 1 : 0;
      const waterScore = water >= 5 && water <= 12 ? 2 : water < 5 ? 1 : 0;
      const score = hillScore + waterScore - Math.hypot(dx, dy) / 22;
      if (score > bestScore) {
        bestScore = score;
        spawn = { x, y };
      }
    }
  }
  // Se nada pontuou, volta para a busca simples perto do centro.
  if (bestScore < 0) {
    search: for (let r = 0; r < 40; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const x = Math.floor(center) + dx;
          const y = Math.floor(center) + dy;
          if (goodSpawn(x, y)) {
            spawn = { x, y };
            break search;
          }
        }
      }
    }
  }

  // Clareira de nascimento: chão plano e limpo, para o primeiro passo ser óbvio.
  const baseH = heightAt(spawn.x, spawn.y);
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const x = spawn.x + dx;
      const y = spawn.y + dy;
      if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
      const d2 = dx * dx + dy * dy;
      if (d2 > 9) continue;
      const i = y * w + x;
      const k = Math.min(1, 1 - d2 / 12);
      heights[i] = heights[i] * (1 - k) + baseH * k;
      if (at(x, y) === TILE_WATER) tiles[i] = TILE_SAND;
      if (d2 <= 6) tiles[i] = TILE_GRASS;
    }
  }

  // ---------- relevo contínuo ----------
  // O cliente levanta o chão pela altura de cada tile. Um degrau de 0,3 entre
  // dois vizinhos vira um paredão de ~80 px que não se lê como nada (ravina,
  // penhasco). Aqui o terreno é relaxado: perto da água sobe devagar e nenhuma
  // aresta de terra ganha mais que MAX_STEP por tile.
  const toWater = new Int32Array(w * h).fill(-1);
  const queue: number[] = [];
  for (let i = 0; i < w * h; i++) {
    if (tiles[i] === TILE_WATER) {
      toWater[i] = 0;
      queue.push(i);
    }
  }
  for (let qi = 0; qi < queue.length; qi++) {
    const i = queue[qi];
    const x = i % w;
    const y = (i / w) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny * w + nx;
        if (toWater[ni] >= 0) continue;
        toWater[ni] = toWater[i] + 1;
        queue.push(ni);
      }
    }
  }
  // Vale: a água mora no fundo de um vale, não numa vala de um tile. A borda
  // sobe devagar a partir do nível do mar, sem limite de distância — assim um
  // rio que cruza um planalto abre uma encosta em vez de um canal de paredes.
  const RAMP = 0.045;
  for (let i = 0; i < w * h; i++) {
    if (tiles[i] === TILE_WATER) continue;
    const d = Math.max(1, toWater[i]);
    heights[i] = Math.min(heights[i], SEA_LEVEL + 0.02 + (d - 1) * RAMP);
  }
  // Duas passadas de média 3x3 quebram os degraus de um tile sem achatar o
  // relevo largo (a média preserva o formato geral dos morros).
  const tmpH = new Float32Array(w * h);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (tiles[i] === TILE_WATER) {
          tmpH[i] = heights[i];
          continue;
        }
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const ni = ny * w + nx;
            if (tiles[ni] === TILE_WATER) continue;
            sum += heights[ni];
            n++;
          }
        }
        tmpH[i] = n ? sum / n : heights[i];
      }
    }
    for (let i = 0; i < w * h; i++) heights[i] = tmpH[i];
  }
  // Suaviza as arestas de terra até não sobrar nenhum degrau brusco.
  const MAX_STEP = 0.085;
  for (let pass = 0; pass < 12; pass++) {
    let worst = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (tiles[i] === TILE_WATER) continue;
        if (x + 1 < w && tiles[i + 1] !== TILE_WATER) {
          const d = heights[i] - heights[i + 1];
          const ex = Math.abs(d) - MAX_STEP;
          if (ex > 0) {
            const f = (ex / 2) * Math.sign(d);
            heights[i] -= f;
            heights[i + 1] += f;
            if (ex > worst) worst = ex;
          }
        }
        if (y + 1 < h && tiles[i + w] !== TILE_WATER) {
          const d = heights[i] - heights[i + w];
          const ex = Math.abs(d) - MAX_STEP;
          if (ex > 0) {
            const f = (ex / 2) * Math.sign(d);
            heights[i] -= f;
            heights[i + w] += f;
            if (ex > worst) worst = ex;
          }
        }
      }
    }
    if (worst < 0.002) break;
  }

  // ---------- recursos ----------
  const nodes: WorldNodeSeed[] = [];
  const occupied = new Set<number>();
  const key = (x: number, y: number): number => y * w + x;

  const place = (type: string, x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    if (occupied.has(key(x, y))) return;
    occupied.add(key(x, y));
    nodes.push({ type, x, y });
  };

  const dist = (x: number, y: number): number => Math.hypot(x - spawn.x, y - spawn.y);

  /** Procura um tile livre em um anel de raio [minR, maxR] em volta do spawn. */
  const findSpot = (
    minR: number,
    maxR: number,
    ok: (x: number, y: number) => boolean,
  ): { x: number; y: number } | null => {
    for (let i = 0; i < 400; i++) {
      const ang = rand() * Math.PI * 2;
      const r = minR + rand() * (maxR - minR);
      const x = Math.round(spawn.x + Math.cos(ang) * r);
      const y = Math.round(spawn.y + Math.sin(ang) * r);
      if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
      if (occupied.has(key(x, y))) continue;
      if (dist(x, y) < 3) continue;
      const t = at(x, y);
      if (t === TILE_WATER) continue;
      if (!ok(x, y)) continue;
      return { x, y };
    }
    return null;
  };

  const land = (x: number, y: number): boolean => at(x, y) !== TILE_WATER;
  const lush = (x: number, y: number): boolean => {
    const t = at(x, y);
    return t === TILE_GRASS || t === TILE_FOREST || t === TILE_HILL;
  };

  // Kit inicial garantido: o jogador consegue a primeira ferramenta sem andar longe.
  for (let i = 0; i < 6; i++) {
    const s = findSpot(3, 9, lush);
    if (s) place(i < 3 ? 'stick' : 'fiber', s.x, s.y);
  }
  for (let i = 0; i < 5; i++) {
    const s = findSpot(3, 10, land);
    if (s) place('stone', s.x, s.y);
  }
  for (let i = 0; i < 5; i++) {
    const s = findSpot(5, 10, land);
    if (s) place('tree', s.x, s.y);
  }
  // Argila: areia perto da água (mar ou rio).
  for (let i = 0; i < 4; i++) {
    const s = findSpot(5, 18, (x, y) => {
      if (at(x, y) !== TILE_SAND) return false;
      return (
        at(x + 1, y) === TILE_WATER ||
        at(x - 1, y) === TILE_WATER ||
        at(x, y + 1) === TILE_WATER ||
        at(x, y - 1) === TILE_WATER
      );
    });
    if (s) place('clay', s.x, s.y);
  }

  // Veios garantidos, cada vez mais longe: carvão, cobre e o ferro do futuro.
  const oreCluster = (type: string, minR: number, maxR: number, count: number): void => {
    for (let i = 0; i < count; i++) {
      const s = findSpot(minR, maxR, land);
      if (!s) continue;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (Math.abs(dx) + Math.abs(dy) <= 1 && at(s.x + dx, s.y + dy) !== TILE_WATER) {
            setTile(s.x + dx, s.y + dy, TILE_ROCK);
          }
        }
      }
      place(type, s.x, s.y);
    }
  };
  oreCluster('coal', 8, 13, 4);
  oreCluster('copper', 11, 17, 4);
  oreCluster('iron', 18, 26, 3);

  // Povoamento natural do resto do mapa.
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (occupied.has(key(x, y))) continue;
      if (dist(x, y) < 3) continue;
      const t = tiles[y * w + x];
      const e = heights[y * w + x];
      const roll = rand();
      if (t === TILE_GRASS) {
        if (roll < 0.012) place('stone', x, y);
        else if (roll < 0.055) place('stick', x, y);
        else if (roll < 0.09) place('fiber', x, y);
        else if (roll < 0.1) place('tree', x, y);
      } else if (t === TILE_FOREST) {
        if (roll < 0.24) place('tree', x, y);
        else if (roll < 0.28) place('stick', x, y);
        else if (roll < 0.3) place('fiber', x, y);
      } else if (t === TILE_HILL) {
        // Morros: árvores espalhadas, pedra à mostra e veios nas encostas.
        if (roll < 0.07) place('tree', x, y);
        else if (roll < 0.12) place('stone', x, y);
        else if (roll < 0.135) place('coal', x, y);
        else if (roll < 0.145 && e > 0.68) place('copper', x, y);
        else if (roll < 0.152 && e > 0.72) place('iron', x, y);
        else if (roll < 0.18) place('fiber', x, y);
      } else if (t === TILE_ROCK) {
        if (roll < 0.05) place('stone', x, y);
        else if (roll < 0.085) place('coal', x, y);
        else if (roll < 0.11) place('copper', x, y);
        else if (roll < 0.125) place('iron', x, y);
      } else if (t === TILE_SAND) {
        const nearWater =
          at(x + 1, y) === TILE_WATER ||
          at(x - 1, y) === TILE_WATER ||
          at(x, y + 1) === TILE_WATER ||
          at(x, y - 1) === TILE_WATER;
        if (nearWater && roll < 0.14) place('clay', x, y);
      }
    }
  }


  // ---------- minério enterrado ----------
  // A superfície não mostra nada. O veio mora sob o tile, e `depth` diz quantos
  // cortes de escavação são precisos para a rocha aparecer. Assim a picareta
  // não serve só para os veios de fora: o jogador escolhe onde abrir buraco.
  const buried: { x: number; y: number; type: string; depth: number }[] = [];
  const under = new Set<number>();
  /** Quantos cortes cabem no tile sem que a água entre. */
  const maxCutsAt = (x: number, y: number): number => {
    const base = heights[y * w + x];
    let c = 0;
    while (c < MAX_CUT && digHeight(base, c + 1) >= SEA_LEVEL + 0.02) c++;
    return c;
  };
  const addVein = (type: string, x: number, y: number, depth: number): void => {
    if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return;
    const i = key(x, y);
    if (under.has(i) || occupied.has(i)) return;
    if (at(x, y) === TILE_WATER) return;
    if (dist(x, y) < 4) return;
    // Veio fundo só nasce onde dá para chegar nele.
    if (depth < 1 || depth > maxCutsAt(x, y)) return;
    under.add(i);
    buried.push({ type, x, y, depth });
  };
  /** Veio maior: o tile sorteado e até 3 vizinhos na mesma profundidade. */
  const veinCluster = (type: string, x: number, y: number, depth: number): void => {
    addVein(type, x, y, depth);
    const want = 1 + Math.floor(rand() * 3);
    let extra = 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]) {
      if (extra >= want) break;
      if (rand() > 0.7) continue;
      const before = buried.length;
      addVein(type, x + dx, y + dy, depth);
      if (buried.length > before) extra++;
    }
  };
  const hard = (x: number, y: number): boolean => {
    const t = at(x, y);
    return t === TILE_ROCK || t === TILE_HILL;
  };
  /** Um veio garantido num anel em volta do spawn. */
  const veinSpot = (
    type: string,
    minR: number,
    maxR: number,
    depth: number,
    ok: (x: number, y: number) => boolean,
  ): void => {
    for (let i = 0; i < 240; i++) {
      const ang = rand() * Math.PI * 2;
      const r = minR + rand() * (maxR - minR);
      const x = Math.round(spawn.x + Math.cos(ang) * r);
      const y = Math.round(spawn.y + Math.sin(ang) * r);
      if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
      const k = key(x, y);
      if (occupied.has(k) || under.has(k)) continue;
      if (at(x, y) === TILE_WATER || !ok(x, y)) continue;
      addVein(type, x, y, depth);
      return;
    }
  };
  // Primeiro carvão e primeiro cobre ficam perto do início: a picareta de pedra
  // ganha uso sem obrigar a atravessar o mapa.
  veinSpot('coal', 5, 9, 1, hard);
  veinSpot('coal', 6, 11, 2, hard);
  veinSpot('copper', 8, 14, 1, hard);
  veinSpot('copper', 9, 16, 2, hard);
  // Um veio fundo perto do início: mostra que vale cavar além dos 3 cortes.
  veinSpot('copper', 10, 18, 4, (x, y) => hard(x, y) && maxCutsAt(x, y) >= 4);
  // O resto é prospecção: veios escondidos sob morro e rocha, sem marca na
  // superfície. Quem cava encontra.
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (under.has(i) || occupied.has(i)) continue;
      if (dist(x, y) < 6) continue;
      const t = tiles[i];
      if (t !== TILE_ROCK && t !== TILE_HILL) continue;
      const max = maxCutsAt(x, y);
      if (max < 2) continue;
      const roll = rand();
      // Raso: veios pequenos. Fundo: veios maiores, que pagam mais por tile.
      if (t === TILE_ROCK) {
        if (roll < 0.05) veinCluster('coal', x, y, Math.min(2, max));
        else if (roll < 0.09) veinCluster('copper', x, y, Math.min(3, max));
        else if (roll < 0.13 && max >= 4) veinCluster('copper', x, y, Math.min(max, 4 + Math.floor(rand() * 3)));
        else if (roll < 0.145 && max >= 6) addVein('iron', x, y, Math.min(max, 6 + Math.floor(rand() * 2)));
      } else {
        if (roll < 0.035) veinCluster('coal', x, y, Math.min(2, max));
        else if (roll < 0.06) veinCluster('copper', x, y, Math.min(max, 2 + Math.floor(rand() * 2)));
        else if (roll < 0.07 && max >= 5) veinCluster('copper', x, y, Math.min(max, 5 + Math.floor(rand() * 3)));
        else if (roll < 0.075 && max >= 6) addVein('iron', x, y, Math.min(max, 6 + Math.floor(rand() * 2)));
      }
    }
  }

  return { w, h, tiles, heights, nodes, buried, spawn };
}
