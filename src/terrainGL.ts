/**
 * Ground in WebGL: world height and color become textures and every screen
 * pixel is resolved in the shader. This removes the tile facets of the 2D
 * renderer: slope, hill shadow and water become continuous.
 */
import { HEIGHT_PX, SEA_LEVEL } from '../shared/constants.ts';
import {
  TILE_DESERT,
  TILE_FOREST,
  TILE_GRASS,
  TILE_HILL,
  TILE_ROCK,
  TILE_SAND,
  TILE_SNOW,
  TILE_WATER,
} from '../shared/types.ts';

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
    [104, 104, 102],
    [121, 121, 118],
    [91, 91, 89],
    [133, 133, 129],
  ],
  [TILE_DESERT]: [
    [201, 168, 119],
    [210, 177, 132],
    [191, 158, 110],
    [218, 185, 140],
  ],
  [TILE_SNOW]: [
    [232, 238, 240],
    [242, 247, 248],
    [221, 229, 232],
    [248, 251, 252],
  ],
};

function hash(x: number, y: number, salt: number): number {
  let h = (x * 374761393 + y * 668265263 + salt * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Half precision (R16F) from a 32-bit float. */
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
  // Triangle that covers the whole screen.
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;

uniform sampler2D uH;      // height per tile (R16F)
uniform sampler2D uC;      // base tile color
uniform sampler2D uD;      // signed distance to the coast (R16F, in tiles)
uniform sampler2D uM;      // dug ground (R8: 255 = pit)
uniform sampler2D uP;      // ground changed by a heap or a hole (R8)
uniform vec2 uWorld;       // map width, height in tiles
uniform vec2 uCam;         // camera in tiles
uniform vec2 uCenter;      // screen center in canvas pixels
uniform vec2 uTile;        // half tile width/height in pixels (with dpr)
uniform vec2 uRes;         // canvas size in pixels
uniform float uZoom;
uniform float uTime;
uniform float uSea;
uniform float uHeightScale; // height (0..1) -> screen pixels
uniform float uHMin;
uniform float uPix;         // pixel scale (dpr)
uniform float uDebug;
uniform float uSteps;
uniform int uRot;           // view rotation in 90° steps

out vec4 outCol;

const vec2 SUN = vec2(-0.72, -0.66);
const float SUN_TAN = 0.55; // sun angle: long shadow

vec2 toUv(vec2 p) { return p / uWorld; }

/** Inverse of the view rotation: screen space back to world space. */
vec2 unturn(vec2 r) {
  if (uRot == 1) return vec2(r.y, -r.x);
  if (uRot == 2) return -r;
  if (uRot == 3) return vec2(-r.y, r.x);
  return r;
}

float h21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

/** Soft noise: gives the ground texture without per-pixel noise aliasing. */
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

/** Signed distance to the coast, in tiles: positive on water. It comes ready
 *  from the CPU, so the waterline stays sharp and a narrow river keeps its
 *  width — the binary per-tile mask spread the transition over a whole tile. */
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

/** Sun shadow: marches along the light direction looking for higher ground.
 *  The transition is soft on purpose: a hard shadow on a slope looks like the
 *  cut of a cliff, not a hillside. */
float sunShadow(vec2 p, float e0) {
  float sh = 1.0;
  for (int i = 1; i <= 9; i++) {
    if (float(i) > uSteps) break;
    float t = float(i) * 2.1;
    float eq = bed(p + SUN * t);
    float over = eq - (e0 + t * SUN_TAN);
    if (over > 0.0) {
      // Penumbra: a hill close to the point shades hard, a far ridge soft.
      float pen = 0.18 + t * 0.05;
      sh = min(sh, 1.0 - smoothstep(0.0, pen, over));
      if (sh < 0.2) break;
    }
  }
  return sh;
}

void main() {
  vec2 sc = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  float u = (sc.x - uCenter.x) / (uTile.x * uZoom);
  float py = sc.y - uCenter.y;

  // Coast antialias width: one canvas pixel, in tiles.
  float aa = max(1.2 / (uTile.x * uZoom), 0.0025);

  vec2 p = uCam;
  vec4 s = vec4(0.0);
  float d = 0.0;
  float hpx = 0.0;
  for (int i = 0; i < 4; i++) {
    float v = (py + hpx) / (uTile.y * uZoom);
    // The map view can be turned: the screen offset goes back to world space.
    p = uCam + unturn(vec2((u + v) * 0.5, (v - u) * 0.5));
    s = surf(p);
    d = coast(p);
    // land follows the bed; water stays flat at sea level
    float nh = heightPx(mix(bed(p), uSea - 0.002, smoothstep(-aa, aa, d)));
    // Stopped rising: the point already sits on the relief (most of the screen).
    float dh = abs(nh - hpx);
    hpx = nh;
    if (i > 0 && dh < 0.5) break;
  }

  float cov = smoothstep(-aa, aa, d);
  float e = bed(p);
  float inland = max(d, 0.0);
  float band = max(aa * 5.0, 0.028); // foam band stuck to the shore

  // ---------- water ----------
  // Depth by distance to the shore (the bed varies from tile to tile) and
  // broken by noise: distance alone drew a perfect ring in the water.
  float depth = clamp(inland * 0.55 + clamp((uSea - e) * 1.6, 0.0, 1.0) * 0.35 +
                      (vnoise(p * 0.85) - 0.5) * 0.22, 0.0, 1.0);
  vec3 water = mix(vec3(0.30, 0.55, 0.57), vec3(0.05, 0.16, 0.25), depth);
  // Ripples: animated noise stretched on one axis, at two scales. A pure sine
  // became roof tiles; loose noise became static.
  float w1 = vnoise(vec2(p.x * 2.6 - uTime * 0.22, p.y * 5.2 + uTime * 0.12));
  float w2 = vnoise(vec2(p.x * 6.5 + uTime * 0.30, p.y * 3.0 - uTime * 0.18));
  // Long swell that runs to the shore: the water reads as moving, not as noise.
  float swell = sin(dot(p, vec2(0.85, 0.4)) * 3.2 - uTime * 1.05);
  water += (w1 - 0.5) * 0.038 + (w2 - 0.5) * 0.024 + swell * 0.016;
  // glitter: only the high crest catches sun
  water += smoothstep(0.66, 0.98, w1) * 0.045;
  // foam: a bright line at the waterline, plus a fainter line that runs in
  float wob = band * 0.75 * sin(uTime * 1.6 + p.x * 2.4 + p.y * 1.9);
  float shore = inland + wob;
  float foam = 1.0 - smoothstep(band * 0.12, band, shore);
  foam *= 0.55 + 0.45 * sin(uTime * 2.1 + p.x * 4.0 + p.y * 3.0);
  water = mix(water, vec3(0.94, 0.98, 0.97), clamp(foam, 0.0, 0.8) * 0.85);
  // second line, further out: it fades as it reaches the beach
  float outer = smoothstep(band * 0.9, band * 1.6, shore) * (1.0 - smoothstep(band * 1.8, band * 3.0, shore));
  outer *= 0.5 + 0.5 * sin(uTime * 1.25 + p.x * 1.7 + p.y * 1.1);
  water = mix(water, vec3(0.88, 0.95, 0.95), clamp(outer, 0.0, 0.5) * 0.5);
  // contact shadow: water darkens in the last thread before the sand
  water *= 1.0 - (1.0 - smoothstep(0.0, band, inland)) * 0.07;

  // ---------- land ----------
  vec3 land = s.rgb;
  float ex = bed(p + vec2(1.0, 0.0)) - bed(p - vec2(1.0, 0.0));
  float ey = bed(p + vec2(0.0, 1.0)) - bed(p - vec2(0.0, 1.0));
  vec3 n = normalize(vec3(-ex * 11.0, -ey * 11.0, 1.0));
  vec3 l = normalize(vec3(SUN * 0.85, 0.62));
  // The ground under a heap rises, and the ground around a hole falls. Those
  // slopes are not lawn: the sun catching them drew a bright green halo
  // around every heap and every hole. Keep the light of those tiles flat.
  float heap = texture(uP, clamp(toUv(p), vec2(0.0), vec2(1.0))).r;
  float heapM = smoothstep(0.15, 0.85, heap);
  vec3 nFlat = normalize(vec3(-ex, -ey, 1.0));
  float diff = max(dot(mix(n, nFlat, heapM), l), 0.0);
  // One sun, two colors: warm light on the lit side, blue sky in the shadow.
  // The shadow is not just darker; it is cooler, which reads as open air.
  float sh = sunShadow(p, e);
  vec3 lightCol = vec3(0.52, 0.58, 0.66) + vec3(1.0, 0.93, 0.80) * 0.55 * diff * mix(0.5, 1.0, sh);
  float lit = 1.0;
  // high slopes get a drier, lighter tone
  lit *= 1.0 + (e - 0.5) * 0.2 * (1.0 - heapM);
  // soft occlusion in pits: the terrain gains volume where it sinks
  float avg = (bed(p + vec2(1.0, 0.0)) + bed(p - vec2(1.0, 0.0)) +
               bed(p + vec2(0.0, 1.0)) + bed(p - vec2(0.0, 1.0))) * 0.25;
  lit *= mix(clamp(1.0 + (e - avg) * 3.0, 0.84, 1.06), 1.0, heapM);
  land *= lightCol * lit;
  // ground grain: grass, packed dirt, gravel
  float grain = vnoise(p * 7.0) * 0.55 + vnoise(p * 19.0) * 0.45;
  land *= 0.93 + grain * 0.14;
  // a bit more color: the ground looked washed out
  float lum = dot(land, vec3(0.299, 0.587, 0.114));
  land = mix(vec3(lum), land, 1.18);
  // Dug ground and the slope that runs into it turn to bare soil: the grass
  // of the next tile must not show as a green wall inside the hole.
  float dug = texture(uM, clamp(toUv(p), vec2(0.0), vec2(1.0))).r;
  float soilMix = smoothstep(0.45, 0.95, dug) * 0.55;
  vec3 soil = vec3(0.33, 0.24, 0.14) * (0.6 + lum * 0.9);
  land = mix(land, soil, soilMix);
  // wet sand just above the waterline
  land *= 1.0 - (1.0 - smoothstep(0.0, band * 2.4, -d)) * 0.15;
  // horizon: distant terrain loses contrast
  float far = smoothstep(0.55, 0.0, sc.y / uRes.y);
  land = mix(land, vec3(0.10, 0.14, 0.11), far * 0.22);

  // the edge is resolved in ~one pixel: no one-tile blur
  vec3 col = mix(land, water, cov);

  // vignette
  vec2 q = sc / uRes - 0.5;
  col *= 1.0 - dot(q, q) * 0.35;

  // minimal noise to kill sky/water banding
  float grainPx = fract(sin(dot(sc, vec2(12.9898, 78.233))) * 43758.5453);
  col += (grainPx - 0.5) / 255.0;

  if (uDebug > 0.5) col = vec3(cov, clamp(d * 0.5 + 0.5, 0.0, 1.0), e);
  outCol = vec4(col, 1.0);
}`;

/**
 * Exact squared distance transform on one line (Felzenszwalb).
 * `f[i]` is the cost (0 at seeds, infinity elsewhere); the result goes in `d`.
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

/** Squared distance to the nearest seed, in 2D (rows and columns). */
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
 * Signed distance to the coast, in tiles, positive on water. Measured between
 * tile centers: the zero level falls half a tile from the shore, so river width
 * and beach outline come out right — and interpolated on the GPU it becomes a
 * smooth curve instead of a step of diamonds.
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
  // Smooths the field: the outline stops following the diamond zigzag of the
  // tiles and gains shore curves, without losing the precision of the zero level.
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
  // The smoothing erases one-tile beaches: the center value can become
  // positive (water) on top of sand. The tile's own sign wins.
  for (let i = 0; i < n; i++) {
    if (tiles[i] === TILE_WATER) out[i] = Math.max(out[i], 0.02);
    else out[i] = Math.min(out[i], -0.02);
  }
  return out;
}

interface Upload {
  /** Changes on every new world received (the same seed can come with a
   *  different relief after a server restart). */
  stamp: number;
  w: number;
  h: number;
  tiles: number[];
  heights: number[];
  /** Dig cuts per tile (0 = original ground). */
  cuts?: number[];
}

export class TerrainGL {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private hTex: WebGLTexture | null = null;
  private cTex: WebGLTexture | null = null;
  private dTex: WebGLTexture | null = null;
  private mTex: WebGLTexture | null = null;
  private pTex: WebGLTexture | null = null;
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
    // The iPhone drops the WebGL context when the game goes to the background.
    // Without this the ground comes back black and the game looks frozen.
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
      this.mTex = null;
      this.pTex = null;
      this.uni = {};
      this.uploadedStamp = -1;
      this.ok = !!this.gl && this.init();
    });
  }

  /** Adaptive quality: 0 = light (weak device), 3 = full. The shader is
   *  expensive and the ground is smooth, so we draw smaller and let the 2D
   *  canvas upscale it (bilinear). */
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
      'uM',
      'uP',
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
      'uRot',
    ]) {
      this.uni[name] = gl.getUniformLocation(prog, name);
    }
    this.hTex = this.makeTex(gl);
    this.cTex = this.makeTex(gl);
    this.dTex = this.makeTex(gl);
    this.mTex = this.makeTex(gl);
    this.pTex = this.makeTex(gl);
    return (
      this.hTex !== null &&
      this.cTex !== null &&
      this.dTex !== null &&
      this.mTex !== null &&
      this.pTex !== null
    );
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

  /** Re-uploads the textures when the world changes. */
  upload(world: Upload): void {
    const gl = this.gl;
    if (!gl || !this.hTex || !this.cTex || !this.dTex || !this.mTex || !this.pTex) return;
    if (this.uploadedStamp === world.stamp) return;
    const { w, h, tiles, heights } = world;

    // Raw height: the relief already arrives from the server with the beach
    // ramped. Flattening it here created a one-tile shelf at the shore that the
    // character did not follow (it looked like floating/jumping) and drew a step
    // around every lake.
    const hs = new Uint16Array(w * h);
    for (let i = 0; i < w * h; i++) hs[i] = half(heights[i] ?? 0);
    gl.bindTexture(gl.TEXTURE_2D, this.hTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, w, h, 0, gl.RED, gl.HALF_FLOAT, hs);

    // Base color: sand/biome palette, with water painted as sand so the beach
    // fringe does not look blue, plus a smoothing between neighbors.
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
      // Rock cliffs: height bands and per-tile tone. The smoothing above turns
      // bare rock into one gray mass; these bands read as stone strata.
      let k = 1;
      if (tiles[i] === TILE_ROCK || tiles[i] === TILE_SNOW) {
        const band = 0.84 + 0.16 * Math.abs(Math.sin((heights[i] ?? 0) * 84));
        const grain = 0.9 + hash(i % w, Math.floor(i / w), 17) * 0.2;
        k = band * grain;
      }
      px[i * 4] = Math.min(255, smooth[i * 3] * k);
      px[i * 4 + 1] = Math.min(255, smooth[i * 3 + 1] * k);
      px[i * 4 + 2] = Math.min(255, smooth[i * 3 + 2] * k);
      px[i * 4 + 3] = tiles[i] === TILE_WATER ? 255 : 0;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.cTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);

    // Coast: signed distance in tiles, which the shader interpolates to find
    // the waterline with sub-tile precision.
    const field = coastField(tiles, w, h);
    const ds = new Uint16Array(w * h);
    for (let i = 0; i < w * h; i++) ds[i] = half(Math.max(-3.5, Math.min(3.5, field[i])));
    gl.bindTexture(gl.TEXTURE_2D, this.dTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, w, h, 0, gl.RED, gl.HALF_FLOAT, ds);

    // Dug mask: the shader paints bare soil on these tiles and on the slope
    // around them. Linear sampling gives the soft edge for free.
    let ms = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) ms[i] = (world.cuts?.[i] ?? 0) > 0 ? 255 : 0;
    // Spread the mask over the next tiles: their corners drop toward the pit,
    // so their whole slope is bare soil, not grass. Linear sampling then
    // softens the outer edge.
    for (let pass = 0; pass < 1; pass++) {
      const next = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let sum = 0;
          let n = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx;
              const ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
              sum += ms[ny * w + nx];
              n++;
            }
          }
          next[y * w + x] = sum / n;
        }
      }
      ms = next;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.mTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, ms);

    // Ground moved by a heap or a hole: the shader flattens the light there,
    // so no green ring frames the soil.
    let pp = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) pp[i] = (world.cuts?.[i] ?? 0) !== 0 ? 255 : 0;
    // The ring sits on the tiles around the soil, so the mask reaches them too.
    // Dilation, not a blur: a blur would thin the mask over the soil itself.
    {
      const next = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let m = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx;
              const ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
              if (pp[ny * w + nx] > m) m = pp[ny * w + nx];
            }
          }
          next[y * w + x] = m;
        }
      }
      pp = next;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.pTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, pp);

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
    rot: number;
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
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.mTex);
    gl.uniform1i(this.uni.uM, 3);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.pTex);
    gl.uniform1i(this.uni.uP, 4);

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
    gl.uniform1i(this.uni.uRot, o.rot ?? 0);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
