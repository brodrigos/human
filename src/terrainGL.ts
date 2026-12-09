/**
 * Chão em WebGL: altura e cor do mundo viram texturas e cada pixel da tela é
 * resolvido no shader. É o que tira as facetas de tile do renderizador 2D —
 * inclinação, sombra de morro e água passam a ser contínuas.
 */
import { HEIGHT_PX, SEA_LEVEL } from '../shared/constants.ts';
import { TILE_FOREST, TILE_GRASS, TILE_HILL, TILE_ROCK, TILE_SAND, TILE_WATER } from '../shared/types.ts';

const H_MIN = 0.12;

const GL_OPTIONS: WebGLContextAttributes = {
  alpha: false,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: false,
  preserveDrawingBuffer: false,
};

const PALETTE: Record<number, [number, number, number][]> = {
  [TILE_SAND]: [
    [201, 177, 132],
    [207, 183, 139],
    [195, 170, 125],
    [211, 188, 146],
  ],
  [TILE_GRASS]: [
    [111, 139, 72],
    [117, 146, 80],
    [105, 133, 65],
    [125, 155, 85],
    [114, 142, 75],
  ],
  [TILE_FOREST]: [
    [76, 104, 53],
    [82, 111, 59],
    [71, 97, 48],
    [85, 116, 66],
  ],
  [TILE_HILL]: [
    [127, 141, 82],
    [135, 148, 87],
    [121, 135, 77],
    [141, 154, 94],
  ],
  [TILE_ROCK]: [
    [138, 134, 122],
    [149, 145, 132],
    [128, 124, 112],
    [157, 153, 140],
  ],
};

function hash(x: number, y: number, salt: number): number {
  let h = (x * 374761393 + y * 668265263 + salt * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Meia precisão (R16F) a partir de um float de 32 bits. */
function half(f: number): number {
  const buf = new DataView(new ArrayBuffer(4));
  buf.setFloat32(0, f, true);
  const x = buf.getUint32(0, true);
  const sign = (x >> 16) & 0x8000;
  let exp = (x >> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  if (exp === 0) return sign;
  const e = exp - 127 + 15;
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) return sign;
  mant = Math.round(mant / 8192) & 0x3ff;
  return sign | (e << 10) | mant;
}

const VS = `#version 300 es
out vec2 vUv;
void main() {
  // Triângulo que cobre a tela inteira.
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;

uniform sampler2D uH;      // altura por tile (R16F)
uniform sampler2D uC;      // cor base do tile
uniform sampler2D uD;      // distância assinada até a costa (R16F, em tiles)
uniform vec2 uWorld;       // largura, altura do mapa em tiles
uniform vec2 uCam;         // câmera em tiles
uniform vec2 uCenter;      // centro da tela em pixels do canvas
uniform vec2 uTile;        // meia largura/altura do tile em pixels (com dpr)
uniform vec2 uRes;         // tamanho do canvas em pixels
uniform float uZoom;
uniform float uTime;
uniform float uSea;
uniform float uHeightScale; // altura (0..1) -> pixels na tela
uniform float uHMin;
uniform float uPix;         // escala de pixel (dpr)
uniform float uDebug;
uniform float uSteps;

out vec4 outCol;

const vec2 SUN = vec2(-0.72, -0.66);
const float SUN_TAN = 0.55; // inclinação do sol: sombra comprida

vec2 toUv(vec2 p) { return p / uWorld; }

float h21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

/** Ruído suave: dá textura ao chão sem o serrilhado de ruído por pixel. */
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = h21(i);
  float b = h21(i + vec2(1.0, 0.0));
  float c = h21(i + vec2(0.0, 1.0));
  float d = h21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float bed(vec2 p) {
  vec2 uv = toUv(p);
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
  return texture(uH, uv).r;
}

/** Distância assinada até a costa, em tiles: positiva na água. Vem pronta da
 *  CPU, então a linha d'água fica nítida e rio estreito não perde largura —
 *  a máscara binária por tile espalhava a transição por um tile inteiro. */
float coast(vec2 p) {
  return clamp(texture(uD, clamp(toUv(p), vec2(0.0), vec2(1.0))).r, -4.0, 4.0);
}

vec4 surf(vec2 p) {
  vec2 uv = clamp(toUv(p), vec2(0.0), vec2(1.0));
  return texture(uC, uv);
}

float heightPx(float e) {
  return max(0.0, e - uHMin) * uHeightScale;
}

/** Sombra do sol: marcha pela direção da luz procurando terreno mais alto.
 *  A transição é suave de propósito: sombra dura numa encosta parece o corte
 *  de um penhasco, não uma ladeira. */
float sunShadow(vec2 p, float e0) {
  float sh = 1.0;
  for (int i = 1; i <= 9; i++) {
    if (float(i) > uSteps) break;
    float t = float(i) * 2.1;
    float eq = bed(p + SUN * t);
    float over = eq - (e0 + t * SUN_TAN);
    if (over > 0.0) {
      sh = min(sh, 1.0 - clamp(over * 7.0, 0.0, 1.0));
      if (sh < 0.25) break;
    }
  }
  return sh;
}

void main() {
  vec2 sc = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  float u = (sc.x - uCenter.x) / (uTile.x * uZoom);
  float py = sc.y - uCenter.y;

  // Largura do antisserrilhado da costa: um pixel do canvas, em tiles.
  float aa = max(1.2 / (uTile.x * uZoom), 0.0025);

  vec2 p = uCam;
  vec4 s = vec4(0.0);
  float d = 0.0;
  float hpx = 0.0;
  for (int i = 0; i < 4; i++) {
    float v = (py + hpx) / (uTile.y * uZoom);
    p = uCam + vec2((u + v) * 0.5, (v - u) * 0.5);
    s = surf(p);
    d = coast(p);
    // a terra segue o leito; a água fica plana no nível do mar
    float nh = heightPx(mix(bed(p), uSea - 0.002, smoothstep(-aa, aa, d)));
    // Parou de subir: o ponto já está assentado no relevo (a maioria da tela).
    float dh = abs(nh - hpx);
    hpx = nh;
    if (i > 0 && dh < 0.5) break;
  }

  float cov = smoothstep(-aa, aa, d);
  float e = bed(p);
  float inland = max(d, 0.0);
  float band = max(aa * 5.0, 0.028); // fita de espuma colada na margem

  // ---------- água ----------
  // Profundidade pela distância da margem (o leito varia de tile em tile) e
  // quebrada por ruído: só a distância desenhava um anel perfeito na água.
  float depth = clamp(inland * 0.55 + clamp((uSea - e) * 1.6, 0.0, 1.0) * 0.35 +
                      (vnoise(p * 0.85) - 0.5) * 0.22, 0.0, 1.0);
  vec3 water = mix(vec3(0.30, 0.55, 0.57), vec3(0.05, 0.16, 0.25), depth);
  // Rugas: ruído animado esticado num eixo, em duas escalas. Senoide pura
  // virava listra de telha; ruído solto vira estática.
  float w1 = vnoise(vec2(p.x * 2.6 - uTime * 0.22, p.y * 5.2 + uTime * 0.12));
  float w2 = vnoise(vec2(p.x * 6.5 + uTime * 0.30, p.y * 3.0 - uTime * 0.18));
  water += (w1 - 0.5) * 0.038 + (w2 - 0.5) * 0.024;
  // brilho: só a crista alta pega sol
  water += smoothstep(0.66, 0.98, w1) * 0.045;
  // espuma: fita fina que anda com a marola, não um borrão de um tile
  float wob = band * 0.75 * sin(uTime * 1.6 + p.x * 2.4 + p.y * 1.9);
  float foam = 1.0 - smoothstep(band * 0.15, band, inland + wob);
  foam *= 0.55 + 0.45 * sin(uTime * 2.1 + p.x * 4.0 + p.y * 3.0);
  water = mix(water, vec3(0.90, 0.95, 0.94), clamp(foam, 0.0, 0.7) * 0.75);
  // sombra de contato: a água escurece no último fio antes da areia
  water *= 1.0 - (1.0 - smoothstep(0.0, band, inland)) * 0.07;

  // ---------- terra ----------
  vec3 land = s.rgb;
  float ex = bed(p + vec2(1.0, 0.0)) - bed(p - vec2(1.0, 0.0));
  float ey = bed(p + vec2(0.0, 1.0)) - bed(p - vec2(0.0, 1.0));
  vec3 n = normalize(vec3(-ex * 7.0, -ey * 7.0, 1.0));
  vec3 l = normalize(vec3(SUN * 0.85, 0.62));
  float diff = max(dot(n, l), 0.0);
  float lit = 0.52 + 0.62 * diff * mix(0.76, 1.0, sunShadow(p, e));
  // encostas altas ganham um tom mais seco e claro
  lit *= 1.0 + (e - 0.5) * 0.2;
  // oclusão suave nas covas: o terreno ganha volume onde afunda
  float avg = (bed(p + vec2(1.0, 0.0)) + bed(p - vec2(1.0, 0.0)) +
               bed(p + vec2(0.0, 1.0)) + bed(p - vec2(0.0, 1.0))) * 0.25;
  lit *= clamp(1.0 + (e - avg) * 3.0, 0.84, 1.06);
  land *= lit;
  // grão do chão: capim, terra batida, pedrisco
  float grain = vnoise(p * 7.0) * 0.55 + vnoise(p * 19.0) * 0.45;
  land *= 0.93 + grain * 0.14;
  // um pouco mais de cor: o chão estava lavado
  float lum = dot(land, vec3(0.299, 0.587, 0.114));
  land = mix(vec3(lum), land, 1.18);
  // areia molhada logo acima da linha d'água
  land *= 1.0 - (1.0 - smoothstep(0.0, band * 2.4, -d)) * 0.15;
  // horizonte: o terreno distante perde contraste
  float far = smoothstep(0.55, 0.0, sc.y / uRes.y);
  land = mix(land, vec3(0.10, 0.14, 0.11), far * 0.22);

  // a borda é resolvida em ~um pixel: nada de borrão de um tile
  vec3 col = mix(land, water, cov);

  // vinheta
  vec2 q = sc / uRes - 0.5;
  col *= 1.0 - dot(q, q) * 0.35;

  // ruído mínimo para matar banding do céu/água
  float grainPx = fract(sin(dot(sc, vec2(12.9898, 78.233))) * 43758.5453);
  col += (grainPx - 0.5) / 255.0;

  if (uDebug > 0.5) col = vec3(cov, clamp(d * 0.5 + 0.5, 0.0, 1.0), e);
  outCol = vec4(col, 1.0);
}`;

/**
 * Transformada exata de distância ao quadrado numa linha (Felzenszwalb).
 * `f[i]` é o custo (0 nos sementes, infinito no resto); sai em `d`.
 */
function dist1d(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const dq = q - v[k];
    d[q] = dq * dq + f[v[k]];
  }
}

/** Distância ao quadrado até a semente mais próxima, em 2D (linhas e colunas). */
function dist2d(g: Float64Array, w: number, h: number): void {
  const n = Math.max(w, h);
  const f = new Float64Array(n);
  const d = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  for (let y = 0; y < h; y++) {
    const off = y * w;
    for (let x = 0; x < w; x++) f[x] = g[off + x];
    dist1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) g[off + x] = d[x];
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = g[y * w + x];
    dist1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) g[y * w + x] = d[y];
  }
}

/**
 * Distância assinada até a costa, em tiles, positiva na água. Medida entre os
 * centros dos tiles: o nível zero cai a meio tile da margem, então a largura
 * do rio e o contorno da praia saem certos — e interpolada na GPU vira uma
 * curva lisa em vez do degrau de losangos.
 */
export function coastField(tiles: number[], w: number, h: number): Float32Array {
  const n = w * h;
  const INF = 1e9;
  const toLand = new Float64Array(n);
  const toWater = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const water = tiles[i] === TILE_WATER;
    toLand[i] = water ? INF : 0;
    toWater[i] = water ? 0 : INF;
  }
  dist2d(toLand, w, h);
  dist2d(toWater, w, h);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = tiles[i] === TILE_WATER ? Math.sqrt(toLand[i]) - 0.5 : 0.5 - Math.sqrt(toWater[i]);
  }
  // Suaviza o campo: o contorno deixa de seguir o zigue-zague de losangos dos
  // tiles e ganha curvas de margem, sem perder a precisão do nível zero.
  const tmp = new Float32Array(n);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        let ws = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const k = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
            sum += out[ny * w + nx] * k;
            ws += k;
          }
        }
        tmp[y * w + x] = sum / ws;
      }
    }
    out.set(tmp);
  }
  // A suavizada some com praias de um tile: o valor do centro chega a ficar
  // positivo (água) em cima de areia. O sinal do próprio tile manda.
  for (let i = 0; i < n; i++) {
    if (tiles[i] === TILE_WATER) out[i] = Math.max(out[i], 0.02);
    else out[i] = Math.min(out[i], -0.02);
  }
  return out;
}

interface Upload {
  /** Muda a cada mundo novo recebido (mesma semente pode vir com relevo
   *  diferente depois de um restart do servidor). */
  stamp: number;
  w: number;
  h: number;
  tiles: number[];
  heights: number[];
}

export class TerrainGL {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private hTex: WebGLTexture | null = null;
  private cTex: WebGLTexture | null = null;
  private dTex: WebGLTexture | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private uni: Record<string, WebGLUniformLocation | null> = {};
  private uploadedStamp = -1;
  ok = false;
  debug = new URLSearchParams(location.search).has('gldebug') ? 1 : 0;

  constructor() {
    this.canvas = document.createElement('canvas');
    const gl = this.canvas.getContext('webgl2', GL_OPTIONS);
    if (!gl) return;
    this.gl = gl;
    this.ok = this.init();
    // O iPhone derruba o contexto WebGL quando o jogo fica em segundo plano.
    // Sem isto, o chão volta preto e o jogo parece travado.
    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.ok = false;
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      this.gl = this.canvas.getContext('webgl2', GL_OPTIONS);
      this.prog = null;
      this.vao = null;
      this.hTex = null;
      this.cTex = null;
      this.dTex = null;
      this.uni = {};
      this.uploadedStamp = -1;
      this.ok = !!this.gl && this.init();
    });
  }

  /** Fator de resolução do chão: o shader é caro e o chão é liso, então
   *  desenhamos menor e deixamos o canvas 2D ampliar (bilinear). */
  /** Qualidade adaptativa: 0 = leve (aparelho fraco), 3 = cheia. */
  quality = 3;
  private static readonly SCALES = [0.42, 0.48, 0.55, 0.62];
  private static readonly STEPS = [4, 5, 7, 9];

  resize(w: number, h: number): void {
    const scale = TerrainGL.SCALES[this.quality] ?? 0.52;
    const gw = Math.max(1, Math.round(w * scale));
    const gh = Math.max(1, Math.round(h * scale));
    if (this.canvas.width !== gw) this.canvas.width = gw;
    if (this.canvas.height !== gh) this.canvas.height = gh;
    this.gl?.viewport(0, 0, gw, gh);
  }

  private compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error(gl.getShaderInfoLog(sh));
      return null;
    }
    return sh;
  }

  private init(): boolean {
    const gl = this.gl;
    if (!gl) return false;
    const vs = this.compile(gl, gl.VERTEX_SHADER, VS);
    const fs = this.compile(gl, gl.FRAGMENT_SHADER, FS);
    if (!vs || !fs) return false;
    const prog = gl.createProgram();
    if (!prog) return false;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error(gl.getProgramInfoLog(prog));
      return false;
    }
    this.prog = prog;
    this.vao = gl.createVertexArray();
    for (const name of [
      'uH',
      'uC',
      'uD',
      'uWorld',
      'uCam',
      'uCenter',
      'uTile',
      'uRes',
      'uZoom',
      'uTime',
      'uSea',
      'uHeightScale',
      'uHMin',
      'uPix',
      'uDebug',
      'uSteps',
    ]) {
      this.uni[name] = gl.getUniformLocation(prog, name);
    }
    this.hTex = this.makeTex(gl);
    this.cTex = this.makeTex(gl);
    this.dTex = this.makeTex(gl);
    return this.hTex !== null && this.cTex !== null && this.dTex !== null;
  }

  private makeTex(gl: WebGL2RenderingContext): WebGLTexture | null {
    const t = gl.createTexture();
    if (!t) return null;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return t;
  }

  /** Reenvia as texturas quando o mundo muda. */
  upload(world: Upload): void {
    const gl = this.gl;
    if (!gl || !this.hTex || !this.cTex || !this.dTex) return;
    if (this.uploadedStamp === world.stamp) return;
    const { w, h, tiles, heights } = world;

    // Altura crua: o relevo já chega do servidor com a praia em rampa. Achatá-la
    // aqui criava uma prateleira de um tile na margem que o personagem não
    // seguia (parecia flutuar/pular) e desenhava um degrau ao redor de cada lago.
    const hs = new Uint16Array(w * h);
    for (let i = 0; i < w * h; i++) hs[i] = half(heights[i] ?? 0);
    gl.bindTexture(gl.TEXTURE_2D, this.hTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, w, h, 0, gl.RED, gl.HALF_FLOAT, hs);

    // Cor base: areia/paleta por bioma, com a água pintada de areia para a
    // franja de praia não ficar azulada, e uma suavizada entre vizinhos.
    const raw = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const t = tiles[i];
        const isWater = t === TILE_WATER;
        const pal = PALETTE[isWater ? TILE_SAND : t] ?? PALETTE[TILE_GRASS];
        const c = pal[Math.floor(hash(x, y, 3) * pal.length)] ?? pal[0];
        raw[i * 3] = c[0];
        raw[i * 3 + 1] = c[1];
        raw[i * 3 + 2] = c[2];
      }
    }
    const smooth = new Float32Array(raw.length);
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let r = 0;
          let g = 0;
          let b = 0;
          let n = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx;
              const ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
              const j = (ny * w + nx) * 3;
              r += raw[j];
              g += raw[j + 1];
              b += raw[j + 2];
              n++;
            }
          }
          const i = (y * w + x) * 3;
          smooth[i] = r / n;
          smooth[i + 1] = g / n;
          smooth[i + 2] = b / n;
        }
      }
      raw.set(smooth);
    }
    const px = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      px[i * 4] = smooth[i * 3];
      px[i * 4 + 1] = smooth[i * 3 + 1];
      px[i * 4 + 2] = smooth[i * 3 + 2];
      px[i * 4 + 3] = tiles[i] === TILE_WATER ? 255 : 0;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.cTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);

    // Costa: distância assinada em tiles, que o shader interpola para achar a
    // linha d'água com precisão de fração de tile.
    const field = coastField(tiles, w, h);
    const ds = new Uint16Array(w * h);
    for (let i = 0; i < w * h; i++) ds[i] = half(Math.max(-3.5, Math.min(3.5, field[i])));
    gl.bindTexture(gl.TEXTURE_2D, this.dTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, w, h, 0, gl.RED, gl.HALF_FLOAT, ds);

    this.uploadedStamp = world.stamp;
  }

  render(o: {
    w: number;
    h: number;
    worldW: number;
    worldH: number;
    dpr: number;
    camera: { x: number; y: number; zoom: number; pitch: number };
    cx: number;
    cy: number;
    hw: number;
    hh: number;
    time: number;
  }): void {
    const gl = this.gl;
    const prog = this.prog;
    if (!gl || !prog) return;
    const { w, h, dpr } = o;
    this.resize(w, h);
    const k = this.canvas.width / w;
    gl.useProgram(prog);
    gl.bindVertexArray(this.vao);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.hTex);
    gl.uniform1i(this.uni.uH, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.cTex);
    gl.uniform1i(this.uni.uC, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.dTex);
    gl.uniform1i(this.uni.uD, 2);

    gl.uniform2f(this.uni.uWorld, o.worldW, o.worldH);
    gl.uniform2f(this.uni.uCam, o.camera.x, o.camera.y);
    gl.uniform2f(this.uni.uCenter, o.cx * dpr * k, o.cy * dpr * k);
    gl.uniform2f(this.uni.uTile, o.hw * dpr * k, o.hh * dpr * k);
    gl.uniform2f(this.uni.uRes, this.canvas.width, this.canvas.height);
    gl.uniform1f(this.uni.uZoom, o.camera.zoom);
    gl.uniform1f(this.uni.uTime, o.time);
    gl.uniform1f(this.uni.uSea, SEA_LEVEL);
    gl.uniform1f(this.uni.uHeightScale, HEIGHT_PX * o.camera.pitch * o.camera.zoom * dpr * k);
    gl.uniform1f(this.uni.uHMin, H_MIN);
    gl.uniform1f(this.uni.uPix, dpr);
    gl.uniform1f(this.uni.uDebug, this.debug);
    gl.uniform1f(this.uni.uSteps, TerrainGL.STEPS[this.quality] ?? 6);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
