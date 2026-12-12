/** 2.5D renderer: diamonds on the grid, objects with height and long shadows.
 *  The rule is legibility: every important thing has its own silhouette. */
import { HEIGHT_PX, MOUND_LIFT, SEA_LEVEL, TILE_H, TILE_W } from '../shared/constants.ts';
import { BUILDS, NODES } from '../shared/data.ts';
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
import type { ClientState } from './state.ts';
import type { ActInfo, NodeInfo, PlayerInfo } from '../shared/types.ts';
import { TerrainGL } from './terrainGL.ts';
import { dayLight } from './daylight.ts';
import { groveAt, woodAt } from '../shared/worldgen.ts';

const HW = TILE_W / 2;
const HH = TILE_H / 2;
/** Sprite canvas of a tree, in CSS px at zoom 1. The tree stands at its foot. */
const SPR_W = 132;
const SPR_H = 200;
/** Length of the fall of a cut tree, in milliseconds of real time. */
const FALL_MS = 1000;
/** Part of the fall where the cut tree only leans and trembles. */
const FALL_LEAN = 0.35;
/** Lean at the end of that first part, in radians. */
const FALL_TIP = 0.18;
/** Angle of the tree when it lies on the ground, in radians. */
const FALL_ANGLE = 1.45;
/** Wind round: slow air, then a gust, in milliseconds of real time. */
const WIND_MS = 13000;
/** Part of the wind round that carries the gust. */
const GUST_PART = 0.3;
/** Sway of a tree in slow air, in radians. */
const SWAY_CALM = 0.028;
/** Extra sway added at the top of a gust, in radians. */
const SWAY_GUST = 0.07;

const GROUND: Record<number, string[]> = {
  [TILE_WATER]: ['#223f4b', '#26464f', '#2a4b54'],
  [TILE_SAND]: ['#c9b184', '#cfb78b', '#c3aa7d', '#d3bc92'],
  [TILE_GRASS]: ['#6f8b48', '#759250', '#698541', '#7d9b55', '#728e4b'],
  [TILE_FOREST]: ['#4c6835', '#526f3b', '#476130', '#557442'],
  [TILE_HILL]: ['#7f8d52', '#879457', '#79874d', '#8d9a5e'],
  [TILE_ROCK]: ['#6d6e6c', '#7b7c79', '#626360', '#878885'],
  [TILE_DESERT]: ['#c9a877', '#d2b184', '#bf9e6e', '#dab98c'],
  [TILE_SNOW]: ['#e8eef0', '#f2f7f8', '#dde5e8', '#f8fbfc'],
};

/** Sea color by depth (0 = shallow, 1 = deep). */
const SEA_SHALLOW: [number, number, number] = [76, 134, 141];
const SEA_DEEP: [number, number, number] = [20, 46, 62];

/** How much the relief is exaggerated to become height pixels. */
const RELIEF = HEIGHT_PX;
/** Minimum height (0..1) used in the render, so the sea floor does not vanish. */
const H_MIN = 0.12;

/** Northwest light from the height gradient. */
function TERRACE_LIGHT(dx: number, dy: number): number {
  return Math.max(0.9, Math.min(1.08, 1 - (dx + dy) * 3.4));
}

/** Adds `delta` to the brightness of a color in rgb() format. */
function toneRgb(rgb: string, delta: number): string {
  const m = rgb.match(/\d+/g);
  if (!m) return rgb;
  const f = (v: number): number => Math.max(0, Math.min(255, v + delta));
  return `rgb(${f(Number(m[0]))},${f(Number(m[1]))},${f(Number(m[2]))})`;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixRgb(a: [number, number, number], b: [number, number, number], t: number): string {
  const k = Math.max(0, Math.min(1, t));
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * k)},${Math.round(a[1] + (b[1] - a[1]) * k)},${Math.round(
    a[2] + (b[2] - a[2]) * k,
  )})`;
}

function shade(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.max(0, Math.min(255, ((n >> 16) & 255) + amount));
  const g = Math.max(0, Math.min(255, ((n >> 8) & 255) + amount));
  const b = Math.max(0, Math.min(255, (n & 255) + amount));
  return `rgb(${r},${g},${b})`;
}

function hashTile(x: number, y: number, salt = 0): number {
  let h = (x * 374761393 + y * 668265263 + salt * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

interface RPoint {
  x: number;
  y: number;
}

/** How a falling tree is drawn right now. */
interface FallPose {
  angle: number;
  alpha: number;
}

/** The fall of one tree: when it started and which side it tips to. */
interface Falling {
  at: number;
  dir: number;
}

/** What the drawing needs from one tree tile. */
interface TreeLook {
  /** 0 oak, 1 birch, 2 pine, 3 palm, 4 bush, 5 tall. */
  kind: number;
  /** Own shape of this tree: 3 shapes per species. */
  variant: number;
  /** Size class: 0 small .. 3 large. */
  sizeCls: number;
  /** Slight lean, from the variant, so a wood is not a row of sticks. */
  lean: number;
  /** Thickness of the wood, 0..1. A closed wood grows tall and narrow. */
  wood: number;
  /** Thickness rounded to 3 bands: the sprite key. */
  band: number;
  /** Width and height multipliers taken from the wood thickness. */
  wmul: number;
  hmul: number;
}

export class Renderer {
  private canvas: HTMLCanvasElement;
  private g: CanvasRenderingContext2D;
  /** Terrain layer: drawn apart and smoothed when composited. */
  private layer: HTMLCanvasElement;
  private lg: CanvasRenderingContext2D;
  private mainG: CanvasRenderingContext2D;
  private state: ClientState;
  private dpr = 1;
  private cx = 0;
  private cy = 0;
  time = 0;
  /** Trees falling right now: id -> cut time and side. */
  private treeFalls = new Map<number, Falling>();
  /** Gust strength now: 0 in slow air, 1 at the top of a gust. */
  private wind = 0;
  /** Clock used by the wind, in milliseconds. */
  private windAt = 0;
  camera = { x: 48, y: 48, zoom: 1.15, pitch: 1 };
  /** View rotation in 90° steps: 0..3. */
  private rot = 0;
  /** On when the view is dragged away: the camera stops following. */
  private freeCam = false;
  hover: { x: number; y: number } | null = null;
  ghost: { kind: string; x: number; y: number; valid: boolean } | null = null;
  private interp = new Map<string, RPoint>();
  /** Sun shadow per tile (1 = sun, <1 = shadow). Recalculated per seed. */
  private grain: CanvasPattern | null = null;
  /** Base ground color per tile, already smoothed with neighbors. */
  private colorMap: Uint8Array | null = null;
  // Height of the mesh vertices (average of the tiles around them), to shade
  // each quad by its slope.
  private gridE: Float32Array | null = null;
  private colorSeed = -1;
  /** Received world version: changes on every welcome, even with the same seed. */
  private worldStamp = 0;
  private worldRef: number[] | null = null;
  /** Ground version: changes when someone digs or fills. */
  private terrainVer = -1;
  /** Smoothed relief light per tile (avoids 1-tile facets). */
  private lightMap: Float32Array | null = null;
  private shadowMap: Float32Array | null = null;
  /** Baked tree sprites, shared by every tree of the same look. */
  private spriteCache = new Map<string, HTMLCanvasElement>();
  /** Dark silhouettes of those sprites, for the torch shadow. */
  private shadowCache = new Map<string, HTMLCanvasElement>();
  /** On while baking a sprite that must not carry its ground shadow. */
  private noShadow = false;
  /** Strength of the sun shadow on the ground: 1 by day, 0 at night. */
  private sunShadow = 1;
  /** Flame of the local torch on screen, set while the player is drawn. */
  private torchAt: { x: number; y: number } | null = null;
  /** Dark layer of the night, with the torch hole and the shadows. */
  private darkCanvas: HTMLCanvasElement | null = null;
  private darkG: CanvasRenderingContext2D | null = null;
  /** Scenery per tile (small plants, logs): built once per world. */
  private scenery: Uint8Array | null = null;
  private sceneryVar = new Uint8Array(0);
  private sceneryStamp = -1;
  /** Tiles that already hold a resource or a building. */
  private occupied = new Set<number>();
  private occupiedRev = -1;
  private shadowSeed = -1;
  private focused = false;
  /** Ground in WebGL. Without WebGL2 it falls back to the 2D per-tile draw. */
  private terrain: TerrainGL | null = null;
  private glFailed = false;
  /** Moving average of the frame time, to adjust the ground quality. */
  private frameMs = 16;
  private qualityTick = 0;

  constructor(canvas: HTMLCanvasElement, state: ClientState) {
    this.canvas = canvas;
    this.state = state;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('canvas 2d unavailable');
    this.g = ctx;
    this.mainG = ctx;
    this.layer = document.createElement('canvas');
    const lctx = this.layer.getContext('2d');
    if (!lctx) throw new Error('2d layer unavailable');
    this.lg = lctx;
    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  resize(): void {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.layer.width = this.canvas.width;
    this.layer.height = this.canvas.height;
  }

  focus(x: number, y: number): void {
    this.camera.x = x;
    this.camera.y = y;
    this.focused = true;
  }

  /** The map grew: the camera and the characters move with the grid. */
  shift(addL: number, addT: number): void {
    if (!addL && !addT) return;
    this.camera.x += addL;
    this.camera.y += addT;
    for (const p of this.interp.values()) {
      p.x += addL;
      p.y += addT;
    }
  }

  zoomBy(delta: number): void {
    this.camera.zoom = Math.max(0.7, Math.min(1.9, this.camera.zoom * (1 + delta)));
  }

  /** Turns the whole map view by one 90° step. */
  rotate(step = 1): void {
    this.rot = (this.rot + step) & 3;
  }

  /** Current view rotation in 90° steps (0..3). */
  get rotation(): number {
    return this.rot;
  }

  /** True while the view is dragged away from the character. */
  get detached(): boolean {
    return this.freeCam;
  }

  /**
   * Drags the view by a screen delta (middle mouse button). The character keeps
   * walking, but the camera stops following until the player moves again.
   */
  panBy(dx: number, dy: number): void {
    if (!this.state.tiles.length) return;
    const z = this.camera.zoom;
    // Screen delta -> world offset, undoing the view turn.
    const u = (dx / (HW * z) + dy / (HH * z)) / 2;
    const v = (dy / (HH * z) - dx / (HW * z)) / 2;
    const d = this.unturn(u, v);
    this.freeCam = true;
    this.camera.x = Math.max(0, Math.min(this.state.w - 1, this.camera.x - d.x));
    this.camera.y = Math.max(0, Math.min(this.state.h - 1, this.camera.y - d.y));
  }

  /** Back to the character: the camera follows again. */
  recenter(): void {
    this.freeCam = false;
  }

  /** World offset -> projected offset, turned by the current view rotation. */
  private turn(dx: number, dy: number): RPoint {
    if (this.rot === 1) return { x: -dy, y: dx };
    if (this.rot === 2) return { x: -dx, y: -dy };
    if (this.rot === 3) return { x: dy, y: -dx };
    return { x: dx, y: dy };
  }

  private unturn(rx: number, ry: number): RPoint {
    if (this.rot === 1) return { x: ry, y: -rx };
    if (this.rot === 2) return { x: -rx, y: -ry };
    if (this.rot === 3) return { x: -ry, y: rx };
    return { x: rx, y: ry };
  }

  /** Painter order depth: bigger is nearer the camera. */
  private depthAt(x: number, y: number): number {
    const r = this.turn(x, y);
    return r.x + r.y;
  }

  /** Height pixels projected for a tile (relief exaggerated on purpose). */
  private hpx(tx: number, ty: number): number {
    const w = this.state.w;
    const hs = this.state.heights;
    if (!hs.length) return 0;
    const x = Math.max(0, Math.min(w - 1, tx));
    const y = Math.max(0, Math.min(this.state.h - 1, ty));
    const h = hs[y * w + x] ?? 0;
    return Math.max(0, h - H_MIN) * RELIEF * this.camera.pitch * this.camera.zoom;
  }

  /** Height (px) at any continuous point, interpolated between tiles. */
  private hpxAt(x: number, y: number): number {
    const tx = Math.floor(x);
    const ty = Math.floor(y);
    const fx = x - tx;
    const fy = y - ty;
    const a = this.hpx(tx, ty);
    const b = this.hpx(tx + 1, ty);
    const c = this.hpx(tx, ty + 1);
    const d = this.hpx(tx + 1, ty + 1);
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  }

  /**
   * Tile corner on screen. The mesh averages the four tiles that meet at the
   * corner (the height texture is sampled between texel centers), so the corner
   * of a dug tile does not sit at the dug level.
   */
  private cornerScreen(x: number, y: number): RPoint {
    const z = this.camera.zoom;
    const w = this.state.w;
    const h = this.state.h;
    const eAt = (tx: number, ty: number): number =>
      this.hpx(Math.max(0, Math.min(w - 1, tx)), Math.max(0, Math.min(h - 1, ty)));
    const e = (eAt(x - 1, y - 1) + eAt(x, y - 1) + eAt(x - 1, y) + eAt(x, y)) / 4;
    const d = this.turn(x - this.camera.x, y - this.camera.y);
    return { x: this.cx + (d.x - d.y) * HW * z, y: this.cy + (d.x + d.y) * HH * z - e };
  }

  /** Tile base (no height): used to convert screen → tile. */
  private baseScreen(tx: number, ty: number): RPoint {
    const z = this.camera.zoom;
    const d = this.turn(tx + 0.5 - this.camera.x, ty + 0.5 - this.camera.y);
    return { x: this.cx + (d.x - d.y) * HW * z, y: this.cy + (d.x + d.y) * HH * z };
  }

  private tileScreen(tx: number, ty: number): RPoint {
    const p = this.baseScreen(tx, ty);
    p.y -= this.hpx(tx, ty);
    return p;
  }

  private worldScreen(x: number, y: number): RPoint {
    const z = this.camera.zoom;
    const d = this.turn(x - this.camera.x, y - this.camera.y);
    return { x: this.cx + (d.x - d.y) * HW * z, y: this.cy + (d.x + d.y) * HH * z - this.hpxAt(x, y) };
  }

  /**
   * Turns a screen direction into a world direction: `sx` is right and `sy` is
   * down. It walks the isometric axes and the view turn, so `W` goes up the
   * screen and not along a diagonal.
   */
  screenDir(sx: number, sy: number): RPoint {
    const d = this.unturn((sx + sy) / 2, (sy - sx) / 2);
    const len = Math.hypot(d.x, d.y) || 1;
    return { x: d.x / len, y: d.y / len };
  }

  /** Converts screen coordinates (CSS px) to a tile, taking the relief into account. */
  screenToTile(px: number, py: number): { x: number; y: number } {
    const z = this.camera.zoom;
    const pick = (lift: number): { x: number; y: number } => {
      const u = (px - this.cx) / (HW * z);
      const v = (py + lift - this.cy) / (HH * z);
      const d = this.unturn((u + v) / 2, (v - u) / 2);
      return {
        x: Math.floor(this.camera.x + d.x),
        y: Math.floor(this.camera.y + d.y),
      };
    };
    // The tile is drawn shifted up by its own height. We guess without height
    // and correct on each step: the fixed point usually settles in 2 rounds.
    let t = pick(0);
    for (let i = 0; i < 5; i++) {
      const lift = this.hpxAt(t.x + 0.5, t.y + 0.5);
      const nt = pick(lift);
      if (nt.x === t.x && nt.y === t.y) {
        t = nt;
        break;
      }
      t = nt;
    }
    // A dirt pile stands above its ground, so it is drawn over the flat tile
    // behind it and the plain fixed point lands there. If the point is on a
    // pile, the pile wins: it is what the player sees and clicks.
    const w = this.state.w;
    const h = this.state.h;
    const onPile = (tx: number, ty: number): boolean => {
      const c = this.tileScreen(tx, ty);
      return Math.abs(px - c.x) / (HW * z) + Math.abs(py - c.y) / (HH * z) <= 1;
    };
    let best: { x: number; y: number } | null = null;
    let bestCut = 0;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const tx = t.x + dx;
        const ty = t.y + dy;
        if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
        const cut = this.state.cuts[ty * w + tx] ?? 0;
        if (cut >= bestCut) continue;
        if (onPile(tx, ty)) {
          best = { x: tx, y: ty };
          bestCut = cut;
        }
      }
    }
    return best ?? t;
  }


  private diamond(g: CanvasRenderingContext2D, sx: number, sy: number, scale = 1): void {
    const z = this.camera.zoom * scale;
    const hw = HW * z + 0.6;
    const hh = HH * z + 0.4;
    g.beginPath();
    g.moveTo(sx, sy - hh);
    g.lineTo(sx + hw, sy);
    g.lineTo(sx, sy + hh);
    g.lineTo(sx - hw, sy);
    g.closePath();
  }

  draw(dt: number): void {
    const g = this.g;
    const cw = this.canvas.clientWidth || window.innerWidth;
    const ch = this.canvas.clientHeight || window.innerHeight;
    if (this.canvas.width !== Math.round(cw * this.dpr)) this.resize();
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.clearRect(0, 0, cw, ch);
    g.fillStyle = '#0d110b';
    g.fillRect(0, 0, cw, ch);
    this.cx = cw / 2;
    this.cy = ch / 2;
    this.time += dt;
    this.torchAt = null;
    this.windAt = performance.now();
    this.updateWind();

    // Terrain on its own layer: a minimal blur when compositing hides the seams
    // between tiles and gives the ground a painted texture, not a grid.
    this.lg.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.lg.clearRect(0, 0, cw, ch);
    this.lg.fillStyle = '#0d110b';
    this.lg.fillRect(0, 0, cw, ch);

    if (!this.state.tiles.length) return;

    // The camera follows the character smoothly, unless the view was dragged.
    const you = this.state.you();
    if (you && !this.freeCam) {
      const target = this.interp.get(you.id) ?? { x: you.x, y: you.y };
      if (!this.focused) {
        this.camera.x = target.x;
        this.camera.y = target.y;
        this.focused = true;
      } else {
        const k = Math.min(1, dt * 7);
        this.camera.x += (target.x - this.camera.x) * k;
        this.camera.y += (target.y - this.camera.y) * k;
      }
    }

    const z = this.camera.zoom;
    // Visible tile band. The relief moves the drawing up, so we expand the
    // window by a fixed margin instead of computing it exactly.
    // Visible band computed in the projection *without* relief: height only
    // moves the drawing up, so a fixed margin covers the difference. Using
    // screenToTile here would take wrong turns on top of hills.
    const flat = (px: number, py: number): RPoint => {
      const u = (px - this.cx) / (HW * z);
      const v = (py - this.cy) / (HH * z);
      const d = this.unturn((u + v) / 2, (v - u) / 2);
      return { x: this.camera.x + d.x, y: this.camera.y + d.y };
    };
    const corners: RPoint[] = [flat(0, 0), flat(cw, 0), flat(0, ch), flat(cw, ch)];
    const pad = 3 + Math.ceil((RELIEF * z) / (HH * z)) + Math.ceil((RELIEF * z) / (HW * z));
    const clampX = (v: number): number => Math.max(0, Math.min(this.state.w - 1, v));
    const clampY = (v: number): number => Math.max(0, Math.min(this.state.h - 1, v));
    const minX = clampX(Math.min(...corners.map((c) => c.x)) - pad);
    const maxX = clampX(Math.max(...corners.map((c) => c.x)) + pad);
    const minY = clampY(Math.min(...corners.map((c) => c.y)) - pad);
    const maxY = clampY(Math.max(...corners.map((c) => c.y)) + pad);

    // New world (reconnect, server restart): drop everything derived from the
    // old relief. Without this the ground kept the old heights.
    if (this.state.heights !== this.worldRef || this.state.terrainVer !== this.terrainVer) {
      this.worldRef = this.state.heights;
      this.terrainVer = this.state.terrainVer;
      this.worldStamp++;
      this.gridE = null;
      this.colorMap = null;
      this.shadowMap = null;
      this.lightMap = null;
      this.colorSeed = -1;
      this.shadowSeed = -1;
      this.spriteCache.clear();
      this.shadowCache.clear();
      this.scenery = null;
      this.sceneryStamp = -1;
    }
    this.ensureShadows();
    this.ensureColors();
    this.ensureScenery();
    this.ensureGrid();
    // ---------- terrain (WebGL) ----------
    let usedGL = false;
    if (!this.glFailed) {
      if (!this.terrain) {
        this.terrain = new TerrainGL();
        if (!this.terrain.ok) this.glFailed = true;
      }
      if (this.terrain && this.terrain.ok) {
        // Ground quality follows the device: drops on a weak GPU, rises on a good one.
        this.frameMs = this.frameMs * 0.92 + Math.min(120, dt * 1000) * 0.08;
        if (++this.qualityTick >= 45) {
          this.qualityTick = 0;
          if (this.frameMs > 30 && this.terrain.quality > 0) this.terrain.quality--;
          else if (this.frameMs < 15 && this.terrain.quality < 3) this.terrain.quality++;
        }
        this.terrain.upload({
          stamp: this.worldStamp,
          w: this.state.w,
          h: this.state.h,
          tiles: this.state.tiles,
          heights: this.state.heights,
          cuts: this.state.cuts,
        });
        this.terrain.render({
          w: this.canvas.width,
          h: this.canvas.height,
          worldW: this.state.w,
          worldH: this.state.h,
          dpr: this.dpr,
          camera: this.camera,
          cx: this.cx,
          cy: this.cy,
          hw: HW,
          hh: HH,
          time: this.time,
          rot: this.rot,
        });
        g.drawImage(this.terrain.canvas, 0, 0, cw, ch);
        usedGL = true;
      }
    }

    if (!usedGL) {
    this.g = this.lg;
    // ---------- terrain ----------
    // Isometric order: growing (x+y) draws from back to front.
    // Each tile is a column: top face + two visible slopes.
    // Integer bounds: with fractions the band of each diagonal stayed empty.
    const ix0 = Math.floor(minX);
    const ix1 = Math.ceil(maxX);
    const iy0 = Math.floor(minY);
    const iy1 = Math.ceil(maxY);
    const hCache = new Map<number, number>();
    // Rotated bounds: the painter order follows the turned view.
    const rA = this.turn(ix0, iy0);
    const rB = this.turn(ix1, iy0);
    const rC = this.turn(ix1, iy1);
    const rD = this.turn(ix0, iy1);
    const rminX = Math.min(rA.x, rB.x, rC.x, rD.x);
    const rmaxX = Math.max(rA.x, rB.x, rC.x, rD.x);
    const rminY = Math.min(rA.y, rB.y, rC.y, rD.y);
    const rmaxY = Math.max(rA.y, rB.y, rC.y, rD.y);
    for (let d = rminX + rminY; d <= rmaxX + rmaxY; d++) {
      const xa = Math.max(rminX, d - rmaxY);
      const xb = Math.min(rmaxX, d - rminY);
      for (let rx = xa; rx <= xb; rx++) {
        const w0 = this.unturn(rx, d - rx);
        const tx = Math.round(w0.x);
        const ty = Math.round(w0.y);
        if (tx < ix0 || tx > ix1 || ty < iy0 || ty > iy1) continue;
        this.drawTerrainTile(tx, ty, hCache);
      }
    }

    // Fine grain over the terrain: breaks the flat look of the colors and hides
    // the seams between tiles.
    this.ensureGrain();
    if (this.grain) {
      g.save();
      g.globalCompositeOperation = 'overlay';
      g.globalAlpha = 0.35;
      g.fillStyle = this.grain;
      g.fillRect(0, 0, cw, ch);
      g.restore();
    }

    // Horizon haze: distant terrain loses contrast.
    const fog = g.createLinearGradient(0, 0, 0, ch * 0.55);
    fog.addColorStop(0, 'rgba(12,18,14,0.3)');
    fog.addColorStop(1, 'rgba(12,18,14,0)');
    g.fillStyle = fog;
    g.fillRect(0, 0, cw, ch * 0.55);

    // Warm vignette: closes the frame and gives a late-afternoon mood.
    const vig = g.createRadialGradient(cw / 2, ch / 2, Math.min(cw, ch) * 0.32, cw / 2, ch / 2, Math.max(cw, ch) * 0.78);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(8,12,8,0.38)');
    g.fillStyle = vig;
    g.fillRect(0, 0, cw, ch);

    // Back to the main canvas, compositing the smoothed terrain.
    this.g = this.mainG;
    // A minimal blur on the composite hides the 1 px seams between quads and
    // gives the ground a painted look.
    g.save();
    g.filter = `blur(${Math.max(0.6, 1.0 * z).toFixed(2)}px)`;
    g.drawImage(this.layer, 0, 0, cw, ch);
    g.restore();
    }


    // ---------- pits ----------
    // The ground really goes down in the mesh; this drawing adds the edge and
    // shadow that make the hole read as a hole, not as a dark stain.
    if (this.state.cuts.length) {
      const cx0 = Math.max(0, Math.floor(minX));
      const cx1 = Math.min(this.state.w - 1, Math.ceil(maxX));
      const cy0 = Math.max(0, Math.floor(minY));
      const cy1 = Math.min(this.state.h - 1, Math.ceil(maxY));
      for (let ty = cy0; ty <= cy1; ty++) {
        for (let tx = cx0; tx <= cx1; tx++) {
          const cut = this.state.cuts[ty * this.state.w + tx] ?? 0;
          if (cut > 0) this.drawPit(tx, ty, cut);
        }
      }
      // Dirt piles go over the ground, after the holes.
      this.drawMounds(cx0, cx1, cy0, cy1);
    }

    // ---------- tile highlight ----------
    if (this.hover) {
      const p = this.tileScreen(this.hover.x, this.hover.y);
      this.diamond(g, p.x, p.y);
      g.fillStyle = 'rgba(236,205,128,0.10)';
      g.fill();
      g.strokeStyle = 'rgba(236,205,128,0.55)';
      g.lineWidth = 1.5;
      g.stroke();
    }

    if (this.ghost) {
      const gp = this.tileScreen(this.ghost.x, this.ghost.y);
      this.diamond(g, gp.x, gp.y);
      g.fillStyle = this.ghost.valid ? 'rgba(151,196,120,0.28)' : 'rgba(205,106,85,0.28)';
      g.fill();
      g.strokeStyle = this.ghost.valid ? 'rgba(180,222,150,0.85)' : 'rgba(220,130,105,0.9)';
      g.lineWidth = 1.6;
      g.stroke();
    }

    // ---------- objects sorted by depth ----------
    type Drawable = { d: number; f: () => void };
    const list: Drawable[] = [];
    const margin = 130;
    this.syncTreeFalls();

    for (const n of this.state.nodes.values()) {
      const p = this.tileScreen(n.x, n.y);
      if (p.x < -margin || p.x > cw + margin || p.y < -margin || p.y > ch + margin) continue;
      // A heap of soil covers the tile: a tuft of grass under it would stick
      // out of the middle of the mound.
      if (n.type === 'fiber' && (this.state.cuts[n.y * this.state.w + n.x] ?? 0) < 0) continue;
      const def = NODES[n.type];
      if (!def) continue;
      // World coordinates, not grid coordinates: the map grows and the grid
      // corner moves, but a tree must keep the same species and size.
      const seed = hashTile(this.state.ox + n.x, this.state.oy + n.y, 11);
      const fall = n.gone && n.type === 'tree' ? this.treeFall(n.id) : null;
      list.push({
        d: this.depthAt(n.x, n.y) + 0.9,
        f: () => this.drawNode(n.x, n.y, n.type, n.gone, seed, fall),
      });
    }

    for (const s of this.state.structures.values()) {
      const p = this.tileScreen(s.x, s.y);
      if (p.x < -margin || p.x > cw + margin || p.y < -margin || p.y > ch + margin) continue;
      list.push({ d: this.depthAt(s.x, s.y) + 0.8, f: () => this.drawStructure(s.kind, s.x, s.y, s.id, 1) });
    }

    for (const player of this.state.players.values()) {
      let ip = this.interp.get(player.id);
      if (!ip) {
        ip = { x: player.x, y: player.y };
        this.interp.set(player.id, ip);
      }
      const k = Math.min(1, dt * 14);
      ip.x += (player.x - ip.x) * k;
      ip.y += (player.y - ip.y) * k;
      const pos = ip;
      const p = this.worldScreen(pos.x, pos.y);
      if (p.x < -margin || p.x > cw + margin || p.y < -margin || p.y > ch + margin) continue;
      const isYou = player.id === this.state.youId;
      const phase = hashTile(player.x | 0, player.y | 0, 5) * 10;
      const act = player.act;
      const node = act && act.kind === 'gather' ? this.state.nodes.get(act.nodeId) ?? null : null;
      list.push({
        d: this.depthAt(pos.x, pos.y) + 0.6,
        f: () => this.drawPlayer(player, pos.x, pos.y, isYou, phase, act, node),
      });
    }

    // Building ghost over the ground.
    if (this.ghost) {
      const gp = this.tileScreen(this.ghost.x, this.ghost.y);
      list.push({
        d: this.depthAt(this.ghost.x, this.ghost.y) + 0.95,
        f: () => {
          g.save();
          g.globalAlpha = 0.55;
          this.drawStructure(this.ghost!.kind, this.ghost!.x, this.ghost!.y, -1, 1);
          g.restore();
          if (!this.ghost!.valid) {
            g.strokeStyle = 'rgba(205,106,85,0.9)';
            g.lineWidth = 2;
            g.beginPath();
            g.moveTo(gp.x - 8, gp.y - 26);
            g.lineTo(gp.x + 8, gp.y - 10);
            g.moveTo(gp.x + 8, gp.y - 26);
            g.lineTo(gp.x - 8, gp.y - 10);
            g.stroke();
          }
        },
      });
    }

    // Scenery: small plants and logs fill the floor between the resources.
    // They sort with the objects, so a tree covers the plant under it.
    this.ensureOccupied();
    const sc = this.scenery;
    if (sc) {
      const sx0 = Math.max(0, Math.floor(minX));
      const sx1 = Math.min(this.state.w - 1, Math.ceil(maxX));
      const sy0 = Math.max(0, Math.floor(minY));
      const sy1 = Math.min(this.state.h - 1, Math.ceil(maxY));
      for (let ty = sy0; ty <= sy1; ty++) {
        for (let tx = sx0; tx <= sx1; tx++) {
          const i = ty * this.state.w + tx;
          const kind = sc[i];
          if (!kind || this.occupied.has(i)) continue;
          const p = this.tileScreen(tx, ty);
          if (p.x < -60 || p.x > cw + 60 || p.y < -60 || p.y > ch + 120) continue;
          list.push({
            d: this.depthAt(tx, ty) + 0.12,
            f: () => this.drawScenery(tx, ty, kind, this.sceneryVar[i]),
          });
        }
      }
    }

    list.sort((a, b) => a.d - b.d);
    for (const item of list) item.f();

    // ---------- day and night ----------
    // One sun: the light changes color and strength, never direction, so the
    // long shadows of the ground and of the trees always agree. At night the
    // frame goes dark and the torch cuts a hole in that dark.
    const light = dayLight();
    // The sun shadow belongs to the day: at night the torch is the only light.
    this.sunShadow = Math.max(0, 1 - light.night * 2.2);
    if (light.night > 0.02) {
      this.drawNight(light.night, cw, ch, g);
    } else if (light.alpha > 0.004) {
      g.save();
      g.globalCompositeOperation = 'multiply';
      g.globalAlpha = light.alpha;
      g.fillStyle = light.tint;
      g.fillRect(0, 0, cw, ch);
      g.restore();
    }

    // ---------- gather progress ----------
    for (const player of this.state.players.values()) {
      if (!player.act) continue;
      const node = this.state.nodes.get(player.act.nodeId);
      if (!node) continue;
      const p = this.tileScreen(node.x, node.y);
      const r = 19 * this.camera.zoom;
      g.strokeStyle = 'rgba(0,0,0,0.35)';
      g.lineWidth = 4.5;
      g.beginPath();
      g.arc(p.x, p.y - 4 * this.camera.zoom, r, Math.PI * 0.55, Math.PI * 1.45);
      g.stroke();
      g.strokeStyle = '#ecc976';
      g.lineWidth = 2.6;
      g.beginPath();
      g.arc(
        p.x,
        p.y - 4 * this.camera.zoom,
        r,
        Math.PI * 0.55,
        Math.PI * (0.55 + 0.9 * Math.max(0.02, Math.min(1, player.act.progress))),
      );
      g.stroke();
    }

    // Local player ring.
    if (you) {
      const ip = this.interp.get(you.id);
      if (ip) {
        const p = this.worldScreen(ip.x, ip.y);
        g.strokeStyle = 'rgba(236,205,128,0.35)';
        g.lineWidth = 1.4;
        g.beginPath();
        g.ellipse(p.x, p.y + 1, 13 * this.camera.zoom, 7 * this.camera.zoom, 0, 0, Math.PI * 2);
        g.stroke();
      }
    }
  }

  /**
   * Night: a dark layer with a hole where the torch burns. The hole flickers
   * and follows the flame, and every object near it throws a shadow away from
   * the light. The scene is revealed, not painted over, so the player is never
   * washed out by their own torch.
   */
  private drawNight(night: number, cw: number, ch: number, g: CanvasRenderingContext2D): void {
    if (!this.darkCanvas) {
      this.darkCanvas = document.createElement('canvas');
      this.darkG = this.darkCanvas.getContext('2d');
    }
    const dc = this.darkCanvas;
    const dg = this.darkG;
    if (!dg) return;
    if (dc.width !== this.canvas.width || dc.height !== this.canvas.height) {
      dc.width = this.canvas.width;
      dc.height = this.canvas.height;
    }
    const z = this.camera.zoom;
    dg.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    dg.clearRect(0, 0, cw, ch);
    const dark = `rgba(9,14,30,${(0.9 * night).toFixed(3)})`;
    dg.globalCompositeOperation = 'source-over';
    dg.fillStyle = dark;
    dg.fillRect(0, 0, cw, ch);

    const t = this.torchAt ?? { x: this.cx, y: this.cy };
    // Flicker: two waves that never line up, so the pool never looks frozen.
    const flick = 1 + 0.06 * Math.sin(this.time * 11.3) + 0.03 * Math.sin(this.time * 23.7 + 1.7);
    const r = (120 + 70 * night) * z * flick;
    dg.globalCompositeOperation = 'destination-out';
    const hole = dg.createRadialGradient(t.x, t.y, 0, t.x, t.y, r);
    // The center keeps a little darkness: the pool is firelight, not daylight.
    hole.addColorStop(0, 'rgba(0,0,0,0.82)');
    hole.addColorStop(0.35, 'rgba(0,0,0,0.7)');
    hole.addColorStop(0.7, 'rgba(0,0,0,0.3)');
    hole.addColorStop(1, 'rgba(0,0,0,0)');
    dg.fillStyle = hole;
    dg.beginPath();
    dg.arc(t.x, t.y, r, 0, Math.PI * 2);
    dg.fill();
    // A smaller hole for every other torch: a friend at night is not a shadow.
    for (const player of this.state.players.values()) {
      if (player.id === this.state.youId) continue;
      const ip = this.interp.get(player.id);
      if (!ip) continue;
      const p = this.worldScreen(ip.x, ip.y);
      const pr = 70 * z;
      const small = dg.createRadialGradient(p.x, p.y - 14 * z, 0, p.x, p.y - 14 * z, pr);
      small.addColorStop(0, 'rgba(0,0,0,0.7)');
      small.addColorStop(1, 'rgba(0,0,0,0)');
      dg.fillStyle = small;
      dg.beginPath();
      dg.arc(p.x, p.y - 14 * z, pr, 0, Math.PI * 2);
      dg.fill();
    }

    // Shadows: the objects near the flame block the light. The shadow is the
    // silhouette of the object pulled away from the flame, so a round canopy
    // throws a round shadow, not a rectangle.
    dg.globalCompositeOperation = 'source-over';
    const near: {
      x: number;
      y: number;
      rx: number;
      ry: number;
      len: number;
      tree?: boolean;
      look?: TreeLook;
    }[] = [];
    for (const n of this.state.nodes.values()) {
      if (n.gone) continue;
      const p = this.tileScreen(n.x, n.y);
      const dist = Math.hypot(p.x - t.x, p.y - t.y);
      if (dist > r + 24 * z || dist < 2) continue;
      const tree = n.type === 'tree';
      const rock = n.type === 'stone' || n.type === 'coal' || n.type === 'copper' || n.type === 'iron';
      // Sticks and fiber are too small to read as shadows: they drew thin lines.
      if (!tree && !rock) continue;
      const look = tree ? this.treeLook(n.x, n.y) : undefined;
      const rx = tree ? (14 + 3 * look!.sizeCls) * z * look!.wmul : 5 * z;
      near.push({
        x: p.x,
        y: p.y - 2 * z,
        rx,
        ry: rx * 0.42,
        len: (tree ? 0.6 : 0.08) * r,
        tree,
        look,
      });
    }
    for (const s of this.state.structures.values()) {
      const p = this.tileScreen(s.x, s.y);
      const dist = Math.hypot(p.x - t.x, p.y - t.y);
      if (dist > r + 24 * z || dist < 2) continue;
      near.push({ x: p.x, y: p.y - 4 * z, rx: 10 * z, ry: 6 * z, len: 0.4 * r });
    }
    near.sort((a, b) => Math.hypot(a.x - t.x, a.y - t.y) - Math.hypot(b.x - t.x, b.y - t.y));
    // No light, no shadow: keep the whole pass inside the torch pool.
    dg.save();
    dg.beginPath();
    dg.arc(t.x, t.y, r, 0, Math.PI * 2);
    dg.clip();
    for (const o of near.slice(0, 12)) {
      const cdx = o.x - t.x;
      const cdy = o.y - t.y;
      const cd = Math.hypot(cdx, cdy) || 1;
      const ux = cdx / cd;
      const uy = cdy / cd;
      // A tree throws its own picture: trunk as a line, canopy in its real
      // shape, stretched away from the flame. No generic ellipse.
      if (o.tree && o.look) {
        const spr = this.treeSprite(z, o.look, true);
        const sil = this.treeShadowSprite(z, o.look);
        if (spr && sil) {
          const w = SPR_W * spr.zb;
          const h = (SPR_H - 9) * spr.zb;
          // The sprite's up axis points away from the light. Squash it into the
          // light pool, or the canopy lands in the dark and only a bar shows.
          // The shadow starts a little past the trunk, so the tree stays lit.
          const ang = Math.atan2(ux, -uy);
          const k = Math.min(1, (o.len * 1.15) / h);
          dg.save();
          dg.globalAlpha = 0.55 * night;
          dg.translate(o.x, o.y);
          dg.rotate(ang);
          dg.translate(0, -5 * z);
          dg.scale(0.9, k);
          dg.drawImage(sil, -w / 2, -h, w, SPR_H * spr.zb);
          dg.restore();
          continue;
        }
      }
      if (!o.tree) {
        // Rock: the same five corners as the stone, small and close to it.
        const rr = o.rx;
        const ox = o.x + ux * o.len;
        const oy = o.y + uy * o.len;
        dg.globalAlpha = 0.5 * night;
        dg.fillStyle = '#0a1024';
        dg.beginPath();
        dg.moveTo(ox - rr, oy + 1.5 * z);
        dg.lineTo(ox - rr * 0.75, oy - rr * 0.8);
        dg.lineTo(ox - rr * 0.1, oy - rr * 1.1);
        dg.lineTo(ox + rr * 0.7, oy - rr * 0.7);
        dg.lineTo(ox + rr, oy + 1.5 * z);
        dg.closePath();
        dg.fill();
        continue;
      }
      // Structure: a low box, the same footprint as a wall or a door.
      const ang = Math.atan2(uy, ux);
      const shade = dg.createLinearGradient(o.x, o.y, o.x + ux * o.len, o.y + uy * o.len);
      shade.addColorStop(0, `rgba(9,14,30,${(0.55 * night).toFixed(3)})`);
      shade.addColorStop(1, `rgba(9,14,30,${(0.15 * night).toFixed(3)})`);
      const bw = o.rx * 1.6;
      const bl = o.ry + o.len;
      dg.save();
      dg.globalAlpha = 1;
      dg.fillStyle = shade;
      dg.translate(o.x, o.y);
      dg.rotate(ang);
      dg.fillRect(-bw / 2, -bl, bw, bl);
      dg.restore();
    }
    dg.restore();
    dg.globalAlpha = 1;

    g.drawImage(dc, 0, 0, cw, ch);

    // A warm breath inside the pool: the light is fire, not daylight.
    const warm = g.createRadialGradient(t.x, t.y, 0, t.x, t.y, r * 0.85);
    warm.addColorStop(0, `rgba(255,168,86,${(0.3 * night).toFixed(3)})`);
    warm.addColorStop(1, 'rgba(255,150,70,0)');
    g.save();
    g.globalCompositeOperation = 'overlay';
    g.fillStyle = warm;
    g.beginPath();
    g.arc(t.x, t.y, r * 0.85, 0, Math.PI * 2);
    g.fill();
    g.globalCompositeOperation = 'screen';
    g.globalAlpha = 0.1 * night;
    g.fillStyle = warm;
    g.beginPath();
    g.arc(t.x, t.y, r * 0.85, 0, Math.PI * 2);
    g.fill();
    g.restore();
  }

  /**
   * Base ground color, smoothed between neighbor tiles. One color per tile with
   * no smoothing makes the map look like a board; the blur here turns that into
   * continuous patches of vegetation.
   */
  private ensureColors(): void {
    if (this.colorMap && this.colorSeed === this.worldStamp) return;
    const w = this.state.w;
    const h = this.state.h;
    const tiles = this.state.tiles;
    if (!tiles.length) return;
    const base = new Float32Array(w * h * 3);
    for (let ty = 0; ty < h; ty++) {
      for (let tx = 0; tx < w; tx++) {
        const i = ty * w + tx;
        const t = tiles[i];
        if (t === TILE_WATER) continue;
        const pal = GROUND[t] ?? GROUND[TILE_GRASS];
        const a = hexToRgb(pal[0]);
        const b = hexToRgb(pal[pal.length - 1]);
        const n =
          hashTile(Math.floor(tx * 0.28), Math.floor(ty * 0.28), 91) * 0.5 +
          hashTile(Math.floor(tx * 0.28) + 1, Math.floor(ty * 0.28), 91) * 0.5;
        const mix = Math.max(0, Math.min(1, n * 1.5 - 0.25));
        base[i * 3] = a[0] + (b[0] - a[0]) * mix;
        base[i * 3 + 1] = a[1] + (b[1] - a[1]) * mix;
        base[i * 3 + 2] = a[2] + (b[2] - a[2]) * mix;
      }
    }
    // Two 3x3 average passes, only between land tiles.
    let src = base;
    for (let pass = 0; pass < 2; pass++) {
      const dst = new Float32Array(w * h * 3);
      for (let ty = 0; ty < h; ty++) {
        for (let tx = 0; tx < w; tx++) {
          const i = ty * w + tx;
          if (tiles[i] === TILE_WATER) continue;
          let r = 0;
          let g = 0;
          let b = 0;
          let n = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = tx + dx;
              const ny = ty + dy;
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
              const ni = ny * w + nx;
              if (tiles[ni] === TILE_WATER) continue;
              r += src[ni * 3];
              g += src[ni * 3 + 1];
              b += src[ni * 3 + 2];
              n++;
            }
          }
          if (n) {
            dst[i * 3] = r / n;
            dst[i * 3 + 1] = g / n;
            dst[i * 3 + 2] = b / n;
          }
        }
      }
      src = dst;
    }
    // Relief light, also smoothed: height gradient at a wide radius.
    const rawLight = new Float32Array(w * h);
    for (let ty = 0; ty < h; ty++) {
      for (let tx = 0; tx < w; tx++) {
        const i = ty * w + tx;
        if (tiles[i] === TILE_WATER) {
          rawLight[i] = 1;
          continue;
        }
        const at = (x: number, y: number): number =>
          this.state.heights[Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x))] ?? 0;
        const dx = at(tx + 2, ty) - at(tx - 2, ty);
        const dy = at(tx, ty + 2) - at(tx, ty - 2);
        const e = at(tx, ty);
        rawLight[i] = TERRACE_LIGHT(dx, dy) * (0.95 + e * 0.1);
      }
    }
    let lsrc = rawLight;
    for (let pass = 0; pass < 2; pass++) {
      const ldst = new Float32Array(w * h);
      for (let ty = 0; ty < h; ty++) {
        for (let tx = 0; tx < w; tx++) {
          const i = ty * w + tx;
          let sum = 0;
          let n = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = tx + dx;
              const ny = ty + dy;
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
              sum += lsrc[ny * w + nx];
              n++;
            }
          }
          ldst[i] = sum / n;
        }
      }
      lsrc = ldst;
    }
    this.lightMap = lsrc;

    // Forest floor: where the wood is thick the ground turns dark and brown,
    // so a dense wood reads even in the gaps between the trunks.
    for (let ty = 0; ty < h; ty++) {
      for (let tx = 0; tx < w; tx++) {
        const i = ty * w + tx;
        const t = tiles[i];
        if (t !== TILE_GRASS && t !== TILE_FOREST && t !== TILE_HILL) continue;
        const wood = woodAt(this.state.seed, this.state.ox + tx, this.state.oy + ty);
        if (wood < 0.06) continue;
        const k = 0.4 * wood;
        src[i * 3] += (64 - src[i * 3]) * k;
        src[i * 3 + 1] += (70 - src[i * 3 + 1]) * k;
        src[i * 3 + 2] += (44 - src[i * 3 + 2]) * k;
      }
    }
    const out = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      out[i * 3] = Math.max(0, Math.min(255, Math.round(src[i * 3])));
      out[i * 3 + 1] = Math.max(0, Math.min(255, Math.round(src[i * 3 + 1])));
      out[i * 3 + 2] = Math.max(0, Math.min(255, Math.round(src[i * 3 + 2])));
    }
    this.colorMap = out;
    this.colorSeed = this.worldStamp;
  }

  /**
   * Scenery per tile: small plants, fallen logs, dry trees, reeds and snow
   * firs. It is scenery only — the player walks through it and it holds
   * nothing — so the empty biomes and the forest floor stop looking bare.
   * Built once per world, in the same pass as the ground colors.
   */
  private ensureScenery(): void {
    if (this.scenery && this.sceneryStamp === this.worldStamp) return;
    const w = this.state.w;
    const h = this.state.h;
    const tiles = this.state.tiles;
    const hs = this.state.heights;
    const seed = this.state.seed;
    const out = new Uint8Array(w * h);
    const vars = new Uint8Array(w * h);
    const at = (x: number, y: number): number =>
      x < 0 || y < 0 || x >= w || y >= h ? TILE_WATER : tiles[y * w + x];
    for (let ty = 0; ty < h; ty++) {
      for (let tx = 0; tx < w; tx++) {
        const i = ty * w + tx;
        const t = tiles[i];
        const wx = this.state.ox + tx;
        const wy = this.state.oy + ty;
        const r = hashTile(wx, wy, 811);
        const v = Math.min(2, Math.floor(hashTile(wx, wy, 813) * 3));
        // Reeds stand on the land just above the water line.
        const shore =
          at(tx + 1, ty) === TILE_WATER ||
          at(tx - 1, ty) === TILE_WATER ||
          at(tx, ty + 1) === TILE_WATER ||
          at(tx, ty - 1) === TILE_WATER;
        if (shore && t !== TILE_ROCK && t !== TILE_SNOW && r < 0.42) {
          out[i] = 7;
          vars[i] = v;
          continue;
        }
        if (t === TILE_SNOW) {
          // Dark firs on the high snow: the white slopes get a tree line.
          if ((hs[i] ?? 0) > SEA_LEVEL + 0.3 && r < 0.16) {
            out[i] = 8;
            vars[i] = v;
          }
          continue;
        }
        if (t === TILE_ROCK) {
          // A few firs just under the snow line: the tree line on the ridge.
          if ((hs[i] ?? 0) > 0.9 && r < 0.04) {
            out[i] = 8;
            vars[i] = v;
          }
          continue;
        }
        if (t === TILE_DESERT) {
          if (r < 0.14) {
            out[i] = r < 0.02 ? 5 : r < 0.07 ? 4 : 6;
            vars[i] = v;
          }
          continue;
        }
        if (t !== TILE_GRASS && t !== TILE_FOREST && t !== TILE_HILL) continue;
        // Thick wood: a full understory. Thin wood: a few tufts.
        const wood = woodAt(seed, wx, wy);
        if (r > (t === TILE_FOREST ? 0.18 + 0.42 * wood : 0.04 + 0.18 * wood)) continue;
        const k = hashTile(wx, wy, 821);
        if (t === TILE_FOREST && wood > 0.5) {
          out[i] = k < 0.34 ? 0 : k < 0.58 ? 1 : k < 0.9 ? 2 : 3;
        } else {
          out[i] = k < 0.55 ? 0 : k < 0.9 ? 1 : 2;
        }
        vars[i] = v;
      }
    }
    this.scenery = out;
    this.sceneryVar = vars;
    this.sceneryStamp = this.worldStamp;
  }

  /** Tiles with a resource or a building: scenery never grows on them. */
  private ensureOccupied(): void {
    if (this.occupiedRev === this.state.revision) return;
    const w = this.state.w;
    this.occupied.clear();
    for (const n of this.state.nodes.values()) this.occupied.add(n.y * w + n.x);
    for (const s of this.state.structures.values()) this.occupied.add(s.y * w + s.x);
    this.occupiedRev = this.state.revision;
  }
  /**
   * Height at each mesh vertex (average of the 4 tiles that meet there).
   * Used to find the slope of each quad and shade it.
   */
  private ensureGrid(): void {
    const w = this.state.w;
    const h = this.state.h;
    const gw = w + 1;
    if (this.gridE && this.gridE.length === gw * (h + 1)) return;
    // Heights arrive from the server with the beach already ramped and no
    // steps, so ground, objects and character use the same height: nothing floats.
    const gd = new Float32Array(gw * (h + 1));
    for (let gy = 0; gy <= h; gy++) {
      for (let gx = 0; gx <= w; gx++) {
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 0; dy++) {
          for (let dx = -1; dx <= 0; dx++) {
            const tx = gx + dx;
            const ty = gy + dy;
            if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
            sum += this.state.heights[ty * w + tx] ?? 0;
            n++;
          }
        }
        gd[gy * gw + gx] = n ? sum / n : 0;
      }
    }
    this.gridE = gd;
  }



  private groundColor(t: number, tx: number, ty: number, light: number): string {
    const w = this.state.w;
    const i = (ty * w + tx) * 3;
    const cm = this.colorMap;
    if (!cm) return GROUND[t]?.[0] ?? '#6f8b48';
    const r = Math.min(255, cm[i] * light);
    const g = Math.min(255, cm[i + 1] * light);
    const b = Math.min(255, cm[i + 2] * light);
    return `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
  }

  /** Recalculates the sun shadow when the world changes. */
  private ensureShadows(): void {
    if (this.shadowMap && this.shadowSeed === this.worldStamp) return;
    const w = this.state.w;
    const h = this.state.h;
    const hs = this.state.heights;
    if (!hs.length) return;
    const raw = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const e = hs[y * w + x];
        let sh = 1;
        // Sun in the northwest: the shadow falls to the southeast (+x/+y).
        for (let k = 1; k <= 8; k++) {
          const sx = x - k;
          const sy = y - k;
          if (sx < 0 || sy < 0) break;
          if (hs[sy * w + sx] > e + 0.02 + k * 0.016) {
            sh = 0.72;
            break;
          }
        }
        raw[y * w + x] = sh;
      }
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            sum += raw[ny * w + nx];
            n++;
          }
        }
        out[y * w + x] = sum / n;
      }
    }
    this.shadowMap = out;
    this.shadowSeed = this.worldStamp;
  }

  private ensureGrain(): void {
    if (this.grain) return;
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const cg = c.getContext('2d');
    if (!cg) return;
    const img = cg.createImageData(128, 128);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = 110 + Math.floor(Math.random() * 46);
      img.data[i] = v;
      img.data[i + 1] = v;
      img.data[i + 2] = v;
      img.data[i + 3] = 46;
    }
    cg.putImageData(img, 0, 0);
    this.grain = this.mainG.createPattern(c, 'repeat');
  }

  private shadeAt(tx: number, ty: number): number {
    if (!this.shadowMap) return 1;
    const w = this.state.w;
    const x = Math.max(0, Math.min(w - 1, tx));
    const y = Math.max(0, Math.min(this.state.h - 1, ty));
    return this.shadowMap[y * w + x] ?? 1;
  }

  private gridH(gx: number, gy: number, water: boolean, cache: Map<number, number>): number {
    const w = this.state.w;
    const h = this.state.h;
    const key = gy * (w + 1) + gx;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    let sum = 0;
    let n = 0;
    for (let dy = -1; dy <= 0; dy++) {
      for (let dx = -1; dx <= 0; dx++) {
        const tx = gx + dx;
        const ty = gy + dy;
        if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
        if (water && this.state.tiles[ty * w + tx] !== TILE_WATER) continue;
        sum += this.state.heights[ty * w + tx] ?? 0;
        n++;
      }
    }
    const e = n ? sum / n : 0;
    const px = Math.max(0, e - H_MIN) * RELIEF * this.camera.pitch * this.camera.zoom;
    cache.set(key, px);
    return px;
  }

  private drawTerrainTile(tx: number, ty: number, cache: Map<number, number>): void {
    const g = this.g;
    const z = this.camera.zoom;
    const w = this.state.w;
    const t = this.state.tiles[ty * w + tx];
    if (t === undefined) return;
    const water = t === TILE_WATER;
    // Projects a grid vertex (not the tile center). On water the vertex also
    // moves up and down: since neighbor tiles share the vertex, the swell runs
    // across the whole surface instead of shaking per tile.
    const P = (gx: number, gy: number): RPoint => {
      const ex = gx - this.camera.x;
      const ey = gy - this.camera.y;
      const swell = water
        ? Math.sin((gx + gy) * 0.52 - this.time * 1.8) * 1.5 * z +
          Math.sin((gx - gy) * 0.31 + this.time * 1.1) * 0.9 * z
        : 0;
      return {
        x: this.cx + (ex - ey) * HW * z,
        // Same height for water and land: if water averaged only water tiles,
        // the two surfaces would not meet at the shore and triangles would show.
        y: this.cy + (ex + ey) * HH * z - this.gridH(gx, gy, false, cache) - swell,
      };
    };
    const q0 = P(tx, ty);
    const q1 = P(tx + 1, ty);
    const q2 = P(tx + 1, ty + 1);
    const q3 = P(tx, ty + 1);
    // Pushes each corner ~0.7 px away from the center: the quads overlap
    // slightly and the antialias seam disappears (that seam was the grid).
    const gcx = (q0.x + q1.x + q2.x + q3.x) * 0.25;
    const gcy = (q0.y + q1.y + q2.y + q3.y) * 0.25;
    const grow = (p: RPoint): RPoint => {
      const dx = p.x - gcx;
      const dy = p.y - gcy;
      const l = Math.sqrt(dx * dx + dy * dy) || 1;
      return { x: p.x + (dx / l) * 0.7, y: p.y + (dy / l) * 0.7 };
    };
    const a = grow(q0);
    const b = grow(q1);
    const c = grow(q2);
    const d = grow(q3);

    if (water) {
      // Average depth of the neighbors: water gets soft bands instead of a
      // checkerboard of tones per tile.
      let sum = 0;
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = tx + dx;
          const ny = ty + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= this.state.h) continue;
          const ni = ny * w + nx;
          if (this.state.tiles[ni] !== TILE_WATER) continue;
          sum += this.state.heights[ni] ?? 0;
          n++;
        }
      }
      const e = n ? sum / n : (this.state.heights[ty * w + tx] ?? 0);
      // River = water above sea level; the sea goes from shallow to deep.
      const isRiver = e > SEA_LEVEL + 0.012;
      const depth = isRiver ? 0.35 : Math.max(0, Math.min(1, (SEA_LEVEL - e) * 5.5));
      const base = isRiver
        ? mixRgb([58, 122, 122], [40, 96, 104], 0.4)
        : mixRgb(SEA_SHALLOW, SEA_DEEP, depth);
      // Caustics: brightness that travels over the surface (continuous phase in the world).
      const c1 = Math.sin((tx + ty) * 0.9 - this.time * 2.2);
      const c2 = Math.sin((tx - ty) * 1.35 + this.time * 1.5);
      const caustic = Math.round((c1 * 0.5 + c2 * 0.5) * 4.5);
      g.fillStyle = toneRgb(base, caustic);
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo(b.x, b.y);
      g.lineTo(c.x, c.y);
      g.lineTo(d.x, d.y);
      g.closePath();
      g.fill();

      // Shore: foam only on edges that face land. Drawing the whole outline of
      // every tile turned into a net of lines over the water.
      const landAt = (nx: number, ny: number): boolean => {
        if (nx < 0 || ny < 0 || nx >= w || ny >= this.state.h) return true;
        return this.state.tiles[ny * w + nx] !== TILE_WATER;
      };
      const wave = 0.5 + 0.5 * Math.sin(this.time * 2.4 + (tx + ty) * 0.9);
      g.strokeStyle = `rgba(226,246,242,${(0.2 + 0.24 * wave).toFixed(3)})`;
      g.lineWidth = (1.6 + 1.4 * wave) * z;
      g.lineCap = 'round';
      const edges: [RPoint, RPoint, boolean][] = [
        [a, b, landAt(tx, ty - 1)],
        [b, c, landAt(tx + 1, ty)],
        [c, d, landAt(tx, ty + 1)],
        [d, a, landAt(tx - 1, ty)],
      ];
      for (const [p1, p2, isShore] of edges) {
        if (!isShore) continue;
        g.beginPath();
        g.moveTo(p1.x, p1.y);
        g.lineTo(p2.x, p2.y);
        g.stroke();
      }

      // When zoomed out these details shrink to 2 px, so we draw them only when
      // they show: this is what keeps the fps up on a phone.
      if (z < 0.8) return;

      // Glitter that slides over the water: a short band per tile, with the
      // phase tied to the world position, so the glitter "runs" without blinking.
      const glide = ((tx * 0.37 + ty * 0.23 + this.time * 0.32) % 1 + 1) % 1;
      const gx0 = a.x + (c.x - a.x) * glide;
      const gy0 = a.y + (c.y - a.y) * glide;
      const ex0 = (b.x - d.x) * 0.26;
      const ey0 = (b.y - d.y) * 0.26;
      const fade = Math.sin(glide * Math.PI);
      g.strokeStyle = `rgba(232,250,246,${(0.16 * fade).toFixed(3)})`;
      g.lineWidth = 1.4 * z;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(gx0 - ex0, gy0 - ey0);
      g.quadraticCurveTo(gx0, gy0 + 2 * z, gx0 + ex0, gy0 + ey0);
      g.stroke();

      // Sun specks: small glints that appear and vanish.
      const twinkle = Math.sin(this.time * 3.1 + tx * 2.3 + ty * 1.7);
      if (twinkle > 0.86) {
        g.fillStyle = `rgba(248,255,250,${((twinkle - 0.86) * 0.9).toFixed(3)})`;
        g.beginPath();
        g.arc(gx0 + 4 * z, gy0 - 2 * z, 1.3 * z, 0, Math.PI * 2);
        g.fill();
      }
      return;
    }

    // Quad slope: light comes from the northwest, so slopes that face that way
    // stay bright and those facing southeast get dark. Without this every tile
    // has the same tone and the relief disappears.
    let slopeShade = 1;
    const gd = this.gridE;
    if (gd) {
      const gw = w + 1;
      const eA = gd[ty * gw + tx];
      const eB = gd[ty * gw + tx + 1];
      const eC = gd[(ty + 1) * gw + tx + 1];
      const eD = gd[(ty + 1) * gw + tx];
      const sx = (eB + eC - eA - eD) * 0.5;
      const sy = (eD + eC - eA - eB) * 0.5;
      slopeShade = 1 + Math.max(-0.42, Math.min(0.5, (sx + sy) * 7.5));
    }
    const light = (this.lightMap ? this.lightMap[ty * w + tx] : 1) * this.shadeAt(tx, ty) * slopeShade;
    const top = this.groundColor(t, tx, ty, light);
    g.fillStyle = top;
    g.beginPath();
    g.moveTo(a.x, a.y);
    g.lineTo(b.x, b.y);
    g.lineTo(c.x, c.y);
    g.lineTo(d.x, d.y);
    g.closePath();
    g.fill();

  }

  /** Draws a soft ground shadow for an object. */
  private shadow(sx: number, sy: number, rx: number, ry: number): void {
    if (this.noShadow) return;
    const a = 0.26 * this.sunShadow;
    if (a < 0.01) return;
    const g = this.g;
    g.fillStyle = `rgba(18,24,14,${a.toFixed(3)})`;
    g.beginPath();
    g.ellipse(sx + rx * 0.3, sy + ry * 0.55, rx, ry, 0, 0, Math.PI * 2);
    g.fill();
  }

  private drawNode(
    tx: number,
    ty: number,
    type: string,
    gone: boolean,
    seed: number,
    fall?: FallPose | null,
  ): void {
    const g = this.g;
    const z = this.camera.zoom;
    const p = this.tileScreen(tx, ty);
    switch (type) {
      case 'tree':
        this.drawTreeSprite(tx, ty, p, z, gone, this.treeLook(tx, ty), fall);
        break;
      case 'stone':
        this.drawRock(p, z, gone, ['#8f8c82', '#a19e93', '#6f6d63'], seed, 0.7);
        break;
      case 'coal':
        this.drawRock(p, z, gone, ['#3a3a3e', '#4a4a50', '#2b2b2f'], seed, 0.85);
        break;
      case 'copper':
        this.drawRock(p, z, gone, ['#7d7f74', '#929487', '#63655c'], seed, 0.9, '#57b39c');
        break;
      case 'iron':
        this.drawRock(p, z, gone, ['#82756b', '#968579', '#6b6058'], seed, 0.95, '#b96a45');
        break;
      case 'stick': {
        if (gone) break;
        this.shadow(p.x, p.y, 9 * z, 4 * z);
        g.strokeStyle = '#9a7448';
        g.lineWidth = 2.4 * z;
        g.lineCap = 'round';
        for (let i = 0; i < 3; i++) {
          const a = seed * 3 + i * 1.1;
          g.beginPath();
          g.moveTo(p.x - 8 * z, p.y + 2 * z + i * 1.5 * z);
          g.lineTo(p.x + Math.cos(a) * 9 * z, p.y - 1 * z + Math.sin(a) * 4 * z);
          g.stroke();
        }
        break;
      }
      case 'fiber': {
        if (gone) break;
        g.strokeStyle = '#8fa04f';
        g.lineWidth = 1.8 * z;
        g.lineCap = 'round';
        for (let i = 0; i < 5; i++) {
          const ox = (i - 2) * 4 * z;
          g.strokeStyle = i % 2 ? '#a4b45c' : '#7f9243';
          g.beginPath();
          g.moveTo(p.x + ox, p.y + 5 * z);
          g.quadraticCurveTo(p.x + ox + 2 * z, p.y - 2 * z, p.x + ox + (i - 2) * 1.6 * z, p.y - 9 * z);
          g.stroke();
        }
        break;
      }
      case 'clay': {
        if (gone) break;
        this.shadow(p.x, p.y, 10 * z, 5 * z);
        g.fillStyle = '#a9704f';
        g.beginPath();
        g.moveTo(p.x - 11 * z, p.y + 4 * z);
        g.quadraticCurveTo(p.x - 8 * z, p.y - 12 * z, p.x + 2 * z, p.y - 13 * z);
        g.quadraticCurveTo(p.x + 12 * z, p.y - 10 * z, p.x + 11 * z, p.y + 4 * z);
        g.closePath();
        g.fill();
        g.fillStyle = '#b98262';
        g.beginPath();
        g.ellipse(p.x - 2 * z, p.y - 7 * z, 6 * z, 3.4 * z, -0.3, 0, Math.PI * 2);
        g.fill();
        g.strokeStyle = 'rgba(90,50,32,0.45)';
        g.lineWidth = 1 * z;
        g.beginPath();
        g.moveTo(p.x + 1 * z, p.y - 9 * z);
        g.lineTo(p.x - 2 * z, p.y - 2 * z);
        g.stroke();
        break;
      }
      default:
        break;
    }
  }

  /**
   * Look of one tree tile. The species comes from the biome and the grove
   * field: palms only on the sand and the beach strip, pines and birches and
   * oaks in separate inland places. The thickness of the wood does not pick
   * the species; it picks how the tree grows.
   */
  private treeLook(tx: number, ty: number): TreeLook {
    const { w, tiles, seed, ox, oy } = this.state;
    const t = tiles[ty * w + tx] ?? TILE_GRASS;
    const wx = ox + tx;
    const wy = oy + ty;
    const r = hashTile(wx, wy, 61);
    let kind: number;
    // A tree node on sand is a palm (the world only puts palms there).
    if (t === TILE_SAND) kind = 3;
    // The land just behind the beach is the palm line: palms and low bushes,
    // never pines or tall trees.
    else if (this.nearSand(tx, ty)) kind = r < 0.85 ? 3 : 4;
    else {
      const g = groveAt(seed, wx, wy);
      // Strong weights make each grove read as a place, not a random mix.
      if (t === TILE_FOREST) {
        if (g < 0.45) kind = r < 0.85 ? 2 : r < 0.92 ? 1 : r < 0.97 ? 0 : 5; // pine wood
        else if (g < 0.56) kind = r < 0.65 ? 1 : r < 0.85 ? 0 : r < 0.95 ? 2 : 5; // birch grove
        else kind = r < 0.4 ? 0 : r < 0.7 ? 5 : r < 0.9 ? 2 : 1; // old mixed forest
      } else if (t === TILE_HILL) {
        if (g < 0.5) kind = r < 0.7 ? 2 : r < 0.85 ? 1 : r < 0.95 ? 0 : 4; // pine hill
        else kind = r < 0.45 ? 0 : r < 0.75 ? 1 : r < 0.9 ? 2 : 4; // windy hill
      } else if (g < 0.3) {
        // Open plain: oak field, shrub field or a light birch stand.
        kind = r < 0.65 ? 0 : r < 0.95 ? 4 : 1;
      } else if (g < 0.6) kind = r < 0.65 ? 4 : r < 0.9 ? 0 : 1;
      else kind = r < 0.6 ? 1 : r < 0.85 ? 0 : 4;
    }
    const variant = Math.min(2, Math.floor(hashTile(wx, wy, 63) * 3));
    // Palms follow the beach, not the wood field: they keep their own size.
    const wood = kind === 3 ? 0.5 : woodAt(seed, wx, wy);
    // Trees read too small next to the player: grow every species, the low ones
    // more, so a young oak still stands well above a person.
    const grow = kind === 5 ? 1.1 : kind === 4 ? 1.16 : kind === 3 ? 1.22 : kind === 2 ? 1.26 : 1.34;
    return {
      kind,
      variant,
      sizeCls: Math.min(3, Math.floor(hashTile(wx, wy, 67) * 4)),
      lean: (variant - 1) * 0.045,
      wood,
      band: wood < 0.35 ? 0 : wood < 0.7 ? 1 : 2,
      // Wide crowns stay wide in a closed wood: they meet overhead and close
      // the roof. The height does the rest of the work.
      wmul: (1.22 - 0.22 * wood) * grow,
      hmul: (0.88 + 0.42 * wood) * grow,
    };
  }

  /**
   * Turns the cuts from the state into falls. The state reports each cut once,
   * so nothing scans the whole map every frame, and a cut that happened while
   * the tab was hidden is dropped instead of playing late.
   */
  private syncTreeFalls(): void {
    const now = performance.now();
    for (const [id, f] of this.treeFalls) if (now - f.at >= FALL_MS) this.treeFalls.delete(id);
    for (const c of this.state.treeCuts) {
      if (now - c.at >= FALL_MS) continue;
      // The side is fixed per tree, so a wood does not fall in one pattern.
      this.treeFalls.set(c.id, { at: c.at, dir: hashTile(c.x, c.y, 71) < 0.5 ? -1 : 1 });
    }
    this.state.treeCuts = [];
  }

  /**
   * Angle and opacity of a falling tree, or null when the fall is over. The
   * fall has two parts: first the cut tree leans a little and trembles where
   * it stands, then it gives way and drops all at once. One second in total.
   */
  private treeFall(id: number): FallPose | null {
    const f = this.treeFalls.get(id);
    if (!f) return null;
    const k = (performance.now() - f.at) / FALL_MS;
    if (k >= 1) return null;
    let angle: number;
    if (k < FALL_LEAN) {
      // First part: a small lean with a shiver that fades out.
      const u = k / FALL_LEAN;
      const ease = 1 - (1 - u) * (1 - u) * (1 - u);
      const tremble = Math.sin(u * 15) * 0.03 * (1 - u);
      angle = f.dir * (FALL_TIP * ease + tremble);
    } else {
      // Second part: the tree gives way and the drop speeds up. It lies flat
      // at 90% of the fall, then fades out in the last tenth of a second.
      const u = Math.min(1, (k - FALL_LEAN) / (0.9 - FALL_LEAN));
      angle = f.dir * (FALL_TIP + (FALL_ANGLE - FALL_TIP) * u * u);
    }
    const alpha = k < 0.9 ? 1 : Math.max(0, 1 - (k - 0.9) / 0.1);
    return { angle, alpha };
  }

  /**
   * Strength of the gust now: 0 in slow air, up to 1 at the top of a gust.
   * The slow air never stops moving the trees; a gust comes every few seconds
   * and swells in and out.
   */
  private updateWind(): void {
    const u = (this.windAt % WIND_MS) / WIND_MS;
    if (u >= GUST_PART) {
      this.wind = 0;
      return;
    }
    // Every gust has its own force, so no two look the same.
    const n = Math.floor(this.windAt / WIND_MS);
    const force = 0.72 + 0.28 * hashTile(n, n * 7 + 3, 97);
    this.wind = force * Math.pow(Math.sin((Math.PI * u) / GUST_PART), 0.9);
  }

  /**
   * How much one tree leans in the wind right now, in radians around its foot.
   * The gust crosses the wood, so a stand of trees does not move as one block;
   * each tree also has its own beat and its own stiffness.
   */
  private treeSway(tx: number, ty: number, look: TreeLook): number {
    const gx = this.state.ox + tx;
    const gy = this.state.oy + ty;
    // Trees further east answer a little later as the gust travels.
    const lag = gx * 0.012 + gy * 0.008;
    const own = hashTile(gx, gy, 89) * 6.283;
    const sec = this.windAt / 1000;
    // Slow air: one long, quiet beat that never stops.
    const slow =
      Math.sin(sec * 0.85 - lag * 1.2 + own) * 0.72 +
      Math.sin(sec * 1.7 - lag * 1.6 + own * 1.7) * 0.28;
    // Gust: a faster beat, mixed in as the gust grows.
    const fast =
      Math.sin(sec * 3.3 - lag * 4 + own) * 0.8 + Math.sin(sec * 5.7 - lag * 3 + own * 1.7) * 0.2;
    const wave = slow * (1 - this.wind) + fast * this.wind;
    // A palm bends far more than a thick pine.
    const bend = look.kind === 3 ? 1.35 : look.kind === 2 ? 0.7 : look.kind === 4 ? 1.15 : 1;
    const sway = (SWAY_CALM + SWAY_GUST * this.wind) * wave * bend;
    // Near still: the tree is drawn without a transform, which is cheaper.
    return Math.abs(sway) < 0.0015 ? 0 : sway;
  }

  /**
   * A tree sprite baked at a rounded zoom. The camera steps, it does not creep
   * by pixels; every tree with the same look shares one canvas. The foot of
   * the tree sits at (SPR_W/2, SPR_H-9) inside it.
   */
  private treeSprite(
    z: number,
    look: TreeLook,
    bare = false,
  ): { canvas: HTMLCanvasElement; zb: number } | null {
    const zb = Math.round(z * 20) / 20;
    const sdpr = Math.min(this.dpr, 1.25);
    const key = `${look.kind}|${look.variant}|${look.sizeCls}|${look.band}|${zb.toFixed(2)}|${sdpr.toFixed(2)}|${bare ? 'b' : 's'}`;
    let spr = this.spriteCache.get(key);
    if (!spr) {
      if (this.spriteCache.size > 140) this.spriteCache.clear();
      const cw = Math.max(8, Math.ceil(SPR_W * zb * sdpr));
      const ch = Math.max(8, Math.ceil(SPR_H * zb * sdpr));
      const c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      const ctx = c.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(sdpr, 0, 0, sdpr, 0, 0);
      const prev = this.g;
      const prevNo = this.noShadow;
      const prevSun = this.sunShadow;
      // Bake the sun shadow at full strength: a sprite baked at dusk must not
      // keep a weak shadow all day.
      this.sunShadow = 1;
      this.g = ctx;
      // A bare sprite leaves its ground shadow out, so the fall can turn the
      // tree without turning the shadow with it.
      this.noShadow = bare;
      this.drawTree({ x: (SPR_W * zb) / 2, y: (SPR_H - 9) * zb }, zb, false, look);
      this.noShadow = prevNo;
      this.sunShadow = prevSun;
      this.g = prev;
      this.spriteCache.set(key, c);
      spr = c;
    }
    return { canvas: spr, zb };
  }

  /** Dark silhouette of a tree sprite, used as its torch shadow. */
  private treeShadowSprite(z: number, look: TreeLook): HTMLCanvasElement | null {
    const zb = Math.round(z * 20) / 20;
    const sdpr = Math.min(this.dpr, 1.25);
    const key = `${look.kind}|${look.variant}|${look.sizeCls}|${look.band}|${zb.toFixed(2)}|${sdpr.toFixed(2)}`;
    const hit = this.shadowCache.get(key);
    if (hit) return hit;
    const spr = this.treeSprite(z, look, true);
    if (!spr) return null;
    const c = document.createElement('canvas');
    c.width = spr.canvas.width;
    c.height = spr.canvas.height;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(spr.canvas, 0, 0);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = '#0a1024';
    ctx.fillRect(0, 0, c.width, c.height);
    if (this.shadowCache.size > 140) this.shadowCache.clear();
    this.shadowCache.set(key, c);
    return c;
  }

  /**
   * A tree from the sprite cache. A tree that was just cut leaves the stump
   * and the sprite tips over around its foot, then vanishes. The falling tree
   * uses the same baked sprite as the standing one, so it does not change size
   * on the first frame.
   */
  private drawTreeSprite(
    tx: number,
    ty: number,
    p: RPoint,
    z: number,
    gone: boolean,
    look: TreeLook,
    fall?: FallPose | null,
  ): void {
    const g = this.g;
    if (fall) {
      this.drawTree(p, z, true, look);
      const spr = this.treeSprite(z, look, true);
      g.save();
      g.globalAlpha = fall.alpha;
      g.translate(p.x, p.y);
      g.rotate(fall.angle);
      g.translate(-p.x, -p.y);
      if (spr) {
        g.drawImage(
          spr.canvas,
          p.x - (SPR_W * spr.zb) / 2,
          p.y - (SPR_H - 9) * spr.zb,
          SPR_W * spr.zb,
          SPR_H * spr.zb,
        );
      } else {
        const prevNo = this.noShadow;
        this.noShadow = true;
        this.drawTree(p, z, false, look);
        this.noShadow = prevNo;
      }
      g.restore();
      return;
    }
    if (gone) {
      this.drawTree(p, z, true, look);
      return;
    }
    // A gust of wind rocks the standing tree around its foot.
    const sway = this.treeSway(tx, ty, look);
    // At night the tree drops its baked sun shadow: the torch shadow takes over.
    const bare = this.sunShadow < 0.5;
    const spr = this.treeSprite(z, look, bare);
    if (!spr) {
      const prevNo = this.noShadow;
      this.noShadow = bare;
      if (!sway) {
        this.drawTree(p, z, false, look);
        this.noShadow = prevNo;
        return;
      }
      g.save();
      g.translate(p.x, p.y);
      g.rotate(sway);
      g.translate(-p.x, -p.y);
      this.drawTree(p, z, false, look);
      g.restore();
      this.noShadow = prevNo;
      return;
    }
    if (!sway) {
      g.drawImage(
        spr.canvas,
        p.x - (SPR_W * spr.zb) / 2,
        p.y - (SPR_H - 9) * spr.zb,
        SPR_W * spr.zb,
        SPR_H * spr.zb,
      );
      return;
    }
    g.save();
    g.translate(p.x, p.y);
    g.rotate(sway);
    g.drawImage(
      spr.canvas,
      -(SPR_W * spr.zb) / 2,
      -(SPR_H - 9) * spr.zb,
      SPR_W * spr.zb,
      SPR_H * spr.zb,
    );
    g.restore();
  }

  /** One piece of scenery: no collision, nothing to gather. */
  private drawScenery(tx: number, ty: number, kind: number, variant: number): void {
    const g = this.g;
    const z = this.camera.zoom;
    const p = this.tileScreen(tx, ty);
    const j = hashTile(tx * 7 + 3, ty * 3 + 5, 733);
    const ox = (j - 0.5) * 14 * z;
    switch (kind) {
      case 0: {
        // Sapling: two thin stems and a small crown.
        const h = (12 + j * 8) * z;
        g.strokeStyle = '#5f7a3c';
        g.lineWidth = 1.4 * z;
        g.lineCap = 'round';
        g.beginPath();
        g.moveTo(p.x + ox, p.y);
        g.lineTo(p.x + ox + 2 * z, p.y - h);
        g.moveTo(p.x + ox + 1 * z, p.y);
        g.lineTo(p.x + ox - 3 * z, p.y - h * 0.8);
        g.stroke();
        g.fillStyle = '#4d7439';
        g.beginPath();
        g.arc(p.x + ox + 2 * z, p.y - h, 4.2 * z, 0, Math.PI * 2);
        g.arc(p.x + ox - 3 * z, p.y - h * 0.8, 2.8 * z, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#5f8946';
        g.beginPath();
        g.arc(p.x + ox + 1 * z, p.y - h - 1.5 * z, 2.2 * z, 0, Math.PI * 2);
        g.fill();
        break;
      }
      case 1: {
        // Fern: a fan of low blades.
        const h = (7 + j * 5) * z;
        g.strokeStyle = '#557a3d';
        g.lineWidth = 1.5 * z;
        g.lineCap = 'round';
        for (let i = 0; i < 6; i++) {
          const a = -Math.PI / 2 + (i - 2.5) * 0.42;
          g.beginPath();
          g.moveTo(p.x + ox, p.y);
          g.quadraticCurveTo(
            p.x + ox + Math.cos(a) * h * 0.6,
            p.y + Math.sin(a) * h * 0.9,
            p.x + ox + Math.cos(a) * h * 1.15,
            p.y + Math.sin(a) * h * 0.7,
          );
          g.stroke();
        }
        break;
      }
      case 2: {
        // Fallen log with moss on the upper side.
        const len = (18 + j * 10) * z;
        g.save();
        g.translate(p.x + ox, p.y - 2 * z);
        g.rotate(0.2 + variant * 0.22);
        this.shadow(0, 2 * z, len * 0.6, 3.5 * z);
        g.fillStyle = '#6b4b2c';
        g.beginPath();
        g.ellipse(0, 0, len / 2, 3.4 * z, 0, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#845c37';
        g.beginPath();
        g.ellipse(0, -1.1 * z, len / 2 - 1 * z, 2.1 * z, 0, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#a97f4e';
        g.beginPath();
        g.ellipse(len / 2 - 1.2 * z, 0, 2 * z, 3.1 * z, 0, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = 'rgba(96,124,60,0.85)';
        g.beginPath();
        g.ellipse(-len * 0.2, -2.4 * z, 3.4 * z, 1.4 * z, 0.2, 0, Math.PI * 2);
        g.fill();
        g.restore();
        break;
      }
      case 3: {
        // Stump: the mark of a tree that was cut.
        this.shadow(p.x + ox, p.y + 1 * z, 6.5 * z, 3 * z);
        g.fillStyle = '#6d4c2c';
        g.fillRect(p.x + ox - 5.5 * z, p.y - 7 * z, 11 * z, 7 * z);
        g.beginPath();
        g.ellipse(p.x + ox, p.y, 5.5 * z, 2.8 * z, 0, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#7d5733';
        g.beginPath();
        g.ellipse(p.x + ox, p.y - 7 * z, 5.5 * z, 2.8 * z, 0, 0, Math.PI * 2);
        g.fill();
        g.strokeStyle = '#a8834f';
        g.lineWidth = 0.8 * z;
        g.beginPath();
        g.ellipse(p.x + ox, p.y - 7 * z, 3 * z, 1.4 * z, 0, 0, Math.PI * 2);
        g.stroke();
        break;
      }
      case 4: {
        // Dry shrub of the desert.
        const h = (9 + j * 6) * z;
        g.strokeStyle = '#8a7c52';
        g.lineWidth = 1.3 * z;
        g.lineCap = 'round';
        for (let i = 0; i < 5; i++) {
          const a = -Math.PI / 2 + (i - 2) * 0.5;
          g.beginPath();
          g.moveTo(p.x + ox, p.y);
          g.lineTo(p.x + ox + Math.cos(a) * h * 0.8, p.y + Math.sin(a) * h);
          g.stroke();
        }
        g.fillStyle = 'rgba(120,110,68,0.5)';
        g.beginPath();
        g.arc(p.x + ox, p.y - h * 0.5, h * 0.42, 0, Math.PI * 2);
        g.fill();
        break;
      }
      case 5: {
        // Dead tree: a bare trunk and three branches.
        const h = (34 + j * 14) * z;
        this.shadow(p.x + ox, p.y, 7 * z, 3 * z);
        g.strokeStyle = '#8a755a';
        g.lineWidth = 2.6 * z;
        g.lineCap = 'round';
        g.beginPath();
        g.moveTo(p.x + ox, p.y + 1 * z);
        g.quadraticCurveTo(p.x + ox - 2 * z, p.y - h * 0.5, p.x + ox + 1 * z, p.y - h);
        g.stroke();
        g.lineWidth = 1.6 * z;
        g.beginPath();
        g.moveTo(p.x + ox - 1 * z, p.y - h * 0.45);
        g.lineTo(p.x + ox - 8 * z, p.y - h * 0.7);
        g.moveTo(p.x + ox + 0.5 * z, p.y - h * 0.62);
        g.lineTo(p.x + ox + 9 * z, p.y - h * 0.86);
        g.moveTo(p.x + ox - 0.5 * z, p.y - h * 0.8);
        g.lineTo(p.x + ox - 6 * z, p.y - h * 0.97);
        g.stroke();
        break;
      }
      case 6: {
        // Tuft of dry grass.
        g.strokeStyle = '#b09a63';
        g.lineWidth = 1.1 * z;
        g.lineCap = 'round';
        for (let i = 0; i < 4; i++) {
          const bx = p.x + ox + (i - 1.5) * 2.2 * z;
          g.beginPath();
          g.moveTo(bx, p.y);
          g.quadraticCurveTo(bx + 1 * z, p.y - 4 * z, bx + (i - 1.5) * 2.4 * z, p.y - 7 * z);
          g.stroke();
        }
        break;
      }
      case 7: {
        // Reeds at the water line.
        const h = (16 + j * 10) * z;
        g.strokeStyle = '#6f8a45';
        g.lineWidth = 1.3 * z;
        g.lineCap = 'round';
        for (let i = 0; i < 5; i++) {
          const bx = p.x + ox + (i - 2) * 2.6 * z;
          g.beginPath();
          g.moveTo(bx, p.y + 1 * z);
          g.quadraticCurveTo(bx + 1 * z, p.y - h * 0.55, bx + (i - 2) * 1.2 * z, p.y - h * (0.9 + 0.1 * (i % 2)));
          g.stroke();
        }
        g.fillStyle = '#9d8a58';
        for (let i = 0; i < 3; i++) {
          const bx = p.x + ox + (i - 1) * 3 * z;
          g.beginPath();
          g.ellipse(bx, p.y - h * (0.95 + 0.06 * i), 1.5 * z, 4 * z, 0.1, 0, Math.PI * 2);
          g.fill();
        }
        break;
      }
      default: {
        // Snow fir: a bent dark conifer with snow on the upper left.
        const h = (34 + j * 18) * z;
        const s2 = 0.85 + j * 0.3;
        const bend = (j - 0.5) * 0.6;
        this.shadow(p.x + ox, p.y, 8 * z * s2, 3.4 * z * s2);
        g.fillStyle = '#4a3624';
        g.fillRect(p.x + ox - 1.1 * z * s2, p.y - h * 0.22, 2.2 * z * s2, h * 0.22);
        for (let i = 0; i < 4; i++) {
          const by = p.y - h * 0.12 - i * h * 0.2;
          const half = (9.5 - i * 2.2) * z * s2;
          const ax = p.x + ox + bend * i * 2.2 * z;
          const apex = by - h * 0.3;
          g.fillStyle = i % 2 ? '#2a3d34' : '#31473b';
          g.beginPath();
          g.moveTo(ax, apex);
          g.lineTo(p.x + ox + half, by);
          g.quadraticCurveTo(p.x + ox, by + 1.6 * z, p.x + ox - half, by);
          g.closePath();
          g.fill();
          // Snow rests on the windward side of each skirt.
          g.fillStyle = 'rgba(240,247,249,0.92)';
          g.beginPath();
          g.moveTo(ax, apex);
          g.lineTo(p.x + ox - half * 0.72, by - h * 0.07);
          g.lineTo(p.x + ox - half * 0.2, by - h * 0.13);
          g.closePath();
          g.fill();
        }
        break;
      }
    }
  }

  /** True when the tile can hold a tree and touches sand: the beach line. */
  private nearSand(tx: number, ty: number): boolean {
    const { w, h, tiles } = this.state;
    const t = tiles[ty * w + tx] ?? TILE_GRASS;
    if (t !== TILE_GRASS && t !== TILE_FOREST && t !== TILE_HILL) return false;
    // The full ring, not only the four sides: a diagonal beach neighbour is
    // still beach. Palms stay rare, but a coast walk finds them.
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = tx + dx;
        const ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (tiles[ny * w + nx] === TILE_SAND) return true;
      }
    }
    return false;
  }

  /**
   * A canopy is much taller than its tile, so a click on the leaves must pick
   * the tree, not the ground behind it. Returns the front-most tree under the
   * point, using the same size rules as the drawing.
   */
  pickTree(px: number, py: number): NodeInfo | null {
    const z = this.camera.zoom;
    let best: NodeInfo | null = null;
    let bestDepth = -Infinity;
    for (const n of this.state.nodes.values()) {
      if (n.type !== 'tree' || n.gone) continue;
      const p = this.tileScreen(n.x, n.y);
      const look = this.treeLook(n.x, n.y);
      // A gust rocks the crown: test the point in the tree's own frame, or a
      // click on the bent crown misses it.
      const sway = this.treeSway(n.x, n.y, look);
      let px2 = px;
      let py2 = py;
      if (sway) {
        const dx = px - p.x;
        const dy = py - p.y;
        const c = Math.cos(-sway);
        const sn = Math.sin(-sway);
        px2 = p.x + dx * c - dy * sn;
        py2 = p.y + dx * sn + dy * c;
      }
      if (px2 < p.x - 76 * z || px2 > p.x + 76 * z) continue;
      if (py2 > p.y + 5 * z || py2 < p.y - 205 * z) continue;
      const kind = look.kind;
      const wm = look.wmul;
      const hm = look.hmul;
      const sc = look.sizeCls;
      const v = look.variant;
      let s: number;
      let h: number;
      let cy: number;
      let rx: number;
      let ry: number;
      let lean = 0;
      if (kind === 2) {
        s = 0.84 + sc * 0.14;
        h = (52 + sc * 5 + v * 4) * z * s * hm;
        cy = h * 0.66;
        rx = 18.5 * z * s * wm;
        ry = h * 0.4;
      } else if (kind === 3) {
        s = 0.95 + sc * 0.12;
        h = (48 + sc * 5) * z * s * hm;
        lean = (v - 1) * 6 * z;
        cy = h;
        rx = 31 * z * s * wm;
        ry = 15 * z * s * hm;
      } else if (kind === 4) {
        s = 0.8 + sc * 0.13;
        h = (13 + sc * 2.2) * z * s * hm;
        cy = h * 0.92;
        rx = 21 * z * s * wm;
        ry = 17 * z * s * hm;
      } else if (kind === 5) {
        s = 0.95 + sc * 0.12;
        h = (72 + sc * 8) * z * s * hm;
        cy = h * 0.8;
        rx = 28 * z * s * wm;
        ry = h * 0.3;
      } else if (kind === 1) {
        s = 0.8 + sc * 0.13;
        h = 58 * z * s * hm;
        cy = h * 0.83;
        rx = 16 * z * s * wm;
        ry = 18 * z * s * hm;
      } else {
        s = 0.82 + sc * 0.15;
        h = 50 * z * s * hm;
        cy = h * 0.66;
        rx = 22 * z * s * wm;
        ry = 22 * z * s * hm;
      }
      const inCrown = ((px2 - (p.x + lean)) / rx) ** 2 + ((py2 - (p.y - cy)) / ry) ** 2 <= 1;
      const trunkX = p.x + lean * (kind === 3 ? 0.5 : 0.4);
      const inTrunk =
        Math.abs(px2 - trunkX) <= (kind === 3 ? 3.5 : 4.5) * z && py2 >= p.y - cy && py2 <= p.y + 4 * z;
      if (!inCrown && !inTrunk) continue;
      const d = this.depthAt(n.x, n.y);
      if (d > bestDepth) {
        bestDepth = d;
        best = n;
      }
    }
    return best;
  }

  /**
   * A tree. The tile gives the species; the tree's own variant gives the shape
   * and the lean; the wood thickness stretches it. A closed wood grows tall
   * with narrow crowns that meet overhead; a thin stand grows low and wide.
   * 0 oak, 1 birch, 2 pine, 3 palm, 4 low bush tree, 5 tall tree.
   */
  private drawTree(p: RPoint, z: number, gone: boolean, look: TreeLook): void {
    const g = this.g;
    if (gone) {
      const s = 0.85 + look.sizeCls * 0.1;
      this.shadow(p.x, p.y, 11 * z * s, 5 * z * s);
      g.fillStyle = '#7b5c38';
      g.beginPath();
      g.ellipse(p.x, p.y - 1 * z, 5 * z * s, 3.2 * z * s, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#a3835a';
      g.beginPath();
      g.ellipse(p.x, p.y - 2.5 * z, 4.3 * z * s, 2.5 * z * s, 0, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = '#5c432a';
      g.lineWidth = 1.2 * z;
      g.beginPath();
      g.ellipse(p.x, p.y - 2.5 * z, 4.3 * z * s, 2.5 * z * s, 0, 0, Math.PI * 2);
      g.stroke();
      return;
    }
    g.save();
    g.translate(p.x, p.y);
    g.rotate(look.lean);
    g.scale(look.wmul, look.hmul);
    g.translate(-p.x, -p.y);
    switch (look.kind) {
      case 1:
        this.drawBirch(p, z, look.sizeCls, look.variant);
        break;
      case 2:
        this.drawPine(p, z, look.sizeCls, look.variant);
        break;
      case 3:
        this.drawPalm(p, z, look.sizeCls, look.variant);
        break;
      case 4:
        this.drawBushTree(p, z, look.sizeCls, look.variant);
        break;
      case 5:
        this.drawTallTree(p, z, look.sizeCls, look.variant);
        break;
      default:
        this.drawOak(p, z, look.sizeCls, look.variant);
        break;
    }
    g.restore();
  }

  /** Trunk with a root flare, a dark right side and a lit left edge. */
  private drawTrunk(
    p: RPoint,
    z: number,
    th: number,
    wBase: number,
    wTop: number,
    dark: string,
    mid: string,
    light: string,
  ): void {
    const g = this.g;
    const baseY = p.y + 1.6 * z;
    g.fillStyle = mid;
    g.beginPath();
    g.ellipse(p.x - wBase * 0.55, p.y + 1.2 * z, wBase * 0.85, 1.9 * z, 0.22, 0, Math.PI * 2);
    g.ellipse(p.x + wBase * 0.6, p.y + 1.4 * z, wBase * 0.8, 1.8 * z, -0.22, 0, Math.PI * 2);
    g.fill();
    g.beginPath();
    g.moveTo(p.x - wBase, baseY);
    g.quadraticCurveTo(p.x - wBase * 0.5, p.y - th * 0.2, p.x - wTop, p.y - th);
    g.lineTo(p.x + wTop, p.y - th);
    g.quadraticCurveTo(p.x + wBase * 0.55, p.y - th * 0.2, p.x + wBase, baseY);
    g.closePath();
    g.fill();
    g.fillStyle = dark;
    g.beginPath();
    g.moveTo(p.x + wTop, p.y - th);
    g.quadraticCurveTo(p.x + wBase * 0.55, p.y - th * 0.2, p.x + wBase, baseY);
    g.lineTo(p.x + wBase * 0.05, baseY);
    g.quadraticCurveTo(p.x + wTop * 0.25, p.y - th * 0.5, p.x + wTop, p.y - th);
    g.closePath();
    g.fill();
    g.fillStyle = light;
    g.beginPath();
    g.moveTo(p.x - wTop, p.y - th);
    g.quadraticCurveTo(p.x - wBase * 0.5, p.y - th * 0.2, p.x - wBase, baseY);
    g.lineTo(p.x - wBase * 0.55, baseY);
    g.quadraticCurveTo(p.x - wTop * 0.3, p.y - th * 0.5, p.x - wTop, p.y - th);
    g.closePath();
    g.fill();
  }

  /** Broad round crown: the common tree of the plains and the forest. */
  private drawOak(p: RPoint, z: number, sizeCls: number, variant: number): void {
    const g = this.g;
    const s = 0.82 + sizeCls * 0.15;
    const h = 50 * z * s;
    const pal =
      variant === 2
        ? ['#2e4a27', '#3d5e32', '#4d743b', '#5f8948']
        : ['#2a4425', '#38572d', '#476b35', '#588041'];
    this.shadow(p.x, p.y, 15 * z * s, 6.5 * z * s);
    this.drawTrunk(p, z * s, h * 0.52, 3.6 * z * s, 2.1 * z * s, '#4f3821', '#7a5734', '#966e44');
    const cy = p.y - h * 0.66;
    const lobes: [number, number, number][] = [
      [0, 1, 14.5],
      [-10, 4, 10],
      [10, 4, 10.5],
      [-5, -6, 9.5],
      [7, -6, 8],
      [0, -12, 6.5],
    ];
    g.fillStyle = pal[0];
    for (const [dx, dy, r] of lobes) {
      g.beginPath();
      g.arc(p.x + dx * z * s, cy + dy * z * s, (r + 1) * z * s, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = pal[1];
    for (const [dx, dy, r] of lobes) {
      g.beginPath();
      g.arc(p.x + (dx - 1) * z * s, cy + (dy - 1.2) * z * s, (r - 0.6) * z * s, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = pal[2];
    g.beginPath();
    g.arc(p.x - 5 * z * s, cy - 6 * z * s, 9.5 * z * s, 0, Math.PI * 2);
    g.arc(p.x + 4 * z * s, cy - 3 * z * s, 7 * z * s, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = pal[3];
    g.beginPath();
    g.arc(p.x - 7 * z * s, cy - 8 * z * s, 5.5 * z * s, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.beginPath();
    g.arc(p.x - 8 * z * s, cy - 10 * z * s, 3.4 * z * s, 0, Math.PI * 2);
    g.fill();
  }

  /** Slim pale trunk with dark dashes and a light, airy crown. */
  private drawBirch(p: RPoint, z: number, sizeCls: number, variant: number): void {
    const g = this.g;
    const s = 0.8 + sizeCls * 0.13;
    void variant;
    const h = 58 * z * s;
    const pal = ['#46652f', '#587d3a', '#6d9646', '#84ad57'];
    this.shadow(p.x, p.y, 12 * z * s, 5.4 * z * s);
    this.drawTrunk(p, z * s, h * 0.58, 2.7 * z * s, 1.7 * z * s, '#9a9280', '#d8d1bd', '#f0e9d6');
    g.fillStyle = 'rgba(66,58,46,0.7)';
    for (let i = 0; i < 5; i++) {
      const dy = p.y - h * 0.1 - i * h * 0.1;
      const side = i % 2 ? -1 : 1;
      g.fillRect(p.x + side * 0.8 * z * s - (side < 0 ? 1.5 * z * s : 0), dy, 1.5 * z * s, 1.1 * z * s);
    }
    const cy = p.y - h * 0.83;
    g.strokeStyle = '#8f8775';
    g.lineWidth = 1.4 * z * s;
    g.beginPath();
    g.moveTo(p.x, p.y - h * 0.56);
    g.lineTo(p.x - 6 * z * s, cy + 5 * z * s);
    g.moveTo(p.x, p.y - h * 0.6);
    g.lineTo(p.x + 6 * z * s, cy + 4 * z * s);
    g.stroke();
    const lobes: [number, number, number][] = [
      [0, 0, 11],
      [-8, 3.5, 8],
      [8, 2.5, 8],
      [-3, -7, 7.5],
      [5, -6, 6.5],
    ];
    g.fillStyle = pal[0];
    for (const [dx, dy, r] of lobes) {
      g.beginPath();
      g.arc(p.x + dx * z * s, cy + dy * z * s, (r + 0.6) * z * s, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = pal[1];
    for (const [dx, dy, r] of lobes) {
      g.beginPath();
      g.arc(p.x + (dx - 0.8) * z * s, cy + (dy - 1) * z * s, (r - 0.6) * z * s, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = pal[2];
    g.beginPath();
    g.arc(p.x - 4 * z * s, cy - 6 * z * s, 7 * z * s, 0, Math.PI * 2);
    g.arc(p.x - 9 * z * s, cy + 2 * z * s, 5 * z * s, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = pal[3];
    g.beginPath();
    g.arc(p.x - 6 * z * s, cy - 8 * z * s, 3.6 * z * s, 0, Math.PI * 2);
    g.fill();
  }

  /** Tall dark conifer: three wavy skirts, the top one narrow. */
  private drawPine(p: RPoint, z: number, sizeCls: number, variant: number): void {
    const g = this.g;
    const s = 0.84 + sizeCls * 0.14;
    const h = (52 + sizeCls * 5 + variant * 4) * z * s;
    const pal = ['#22381f', '#2d4b2b', '#3a5e36', '#4a7243'];
    this.shadow(p.x, p.y, 12.5 * z * s, 5.4 * z * s);
    this.drawTrunk(p, z * s, h * 0.5, 2.8 * z * s, 1.9 * z * s, '#3f2c1a', '#6a4a2b', '#87613a');
    // A fourth skirt on one variant: two pines side by side do not match.
    const skirts = variant === 2 ? 4 : 3;
    const step = h * (skirts === 4 ? 0.17 : 0.2);
    for (let i = 0; i < skirts; i++) {
      const baseY = p.y - h * 0.28 - i * step;
      const half = (15 - i * (skirts === 4 ? 2.9 : 3.9)) * z * s;
      const apexY = baseY - h * (skirts === 4 ? 0.3 : 0.34);
      g.fillStyle = pal[0];
      g.beginPath();
      g.moveTo(p.x, apexY);
      g.lineTo(p.x + half, baseY);
      g.quadraticCurveTo(p.x + half * 0.5, baseY + 3.4 * z * s, p.x, baseY + 0.6 * z * s);
      g.quadraticCurveTo(p.x - half * 0.5, baseY + 3.4 * z * s, p.x - half, baseY);
      g.closePath();
      g.fill();
      g.fillStyle = pal[1];
      g.beginPath();
      g.moveTo(p.x, apexY);
      g.lineTo(p.x - half, baseY);
      g.quadraticCurveTo(p.x - half * 0.5, baseY + 2.6 * z * s, p.x, baseY + 0.2 * z * s);
      g.closePath();
      g.fill();
      g.fillStyle = pal[2];
      g.beginPath();
      g.moveTo(p.x, apexY + 1 * z * s);
      g.lineTo(p.x - half * 0.7, baseY - 0.6 * z * s);
      g.quadraticCurveTo(p.x - half * 0.3, baseY + 1.4 * z * s, p.x - half * 0.05, baseY + 0.2 * z * s);
      g.closePath();
      g.fill();
      g.fillStyle = pal[3];
      g.beginPath();
      g.moveTo(p.x - half * 0.28, baseY - h * 0.1);
      g.lineTo(p.x - half * 0.55, baseY - 1 * z * s);
      g.lineTo(p.x - half * 0.2, baseY - 1.5 * z * s);
      g.closePath();
      g.fill();
    }
  }

  /** Leaning ringed trunk with a fan of fronds: the beach tree. */
  private drawPalm(p: RPoint, z: number, sizeCls: number, variant: number): void {
    const g = this.g;
    const s = 0.95 + sizeCls * 0.12;
    const h = (48 + sizeCls * 5) * z * s;
    const lean = (variant - 1) * 6 * z;
    const topX = p.x + lean;
    const topY = p.y - h;
    const pal = ['#4b7c33', '#5d923e'];
    this.shadow(p.x + lean * 0.35, p.y, 13.5 * z * s, 5.6 * z * s);
    const cx = p.x - lean * 0.45;
    const cy = p.y - h * 0.48;
    g.lineCap = 'round';
    g.strokeStyle = '#6b4f2c';
    g.lineWidth = 4.6 * z * s;
    g.beginPath();
    g.moveTo(p.x, p.y + 1.4 * z);
    g.quadraticCurveTo(cx, cy, topX, topY);
    g.stroke();
    g.strokeStyle = '#a5824c';
    g.lineWidth = 2 * z * s;
    g.beginPath();
    g.moveTo(p.x - 1 * z * s, p.y + 1 * z);
    g.quadraticCurveTo(cx - 0.8 * z * s, cy, topX - 0.7 * z * s, topY);
    g.stroke();
    g.strokeStyle = 'rgba(66,46,22,0.5)';
    g.lineWidth = 1 * z * s;
    for (let i = 1; i <= 4; i++) {
      const t = i / 5.2;
      const u = 1 - t;
      const x = u * u * p.x + 2 * u * t * cx + t * t * topX;
      const y = u * u * (p.y + 1.4 * z) + 2 * u * t * cy + t * t * topY;
      g.beginPath();
      g.moveTo(x - 1.6 * z * s, y - 0.6 * z);
      g.lineTo(x + 1.6 * z * s, y + 0.6 * z);
      g.stroke();
    }
    // Wide arched blades: a thin fan reads as a spider, not a palm.
    const baseLen = 25 * z * s;
    const blades = variant === 2 ? 11 : 9;
    for (let i = 0; i < blades; i++) {
      const u = i / (blades - 1);
      const a = -Math.PI * 0.97 + u * Math.PI * 0.94;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const len = baseLen * (0.84 + 0.3 * Math.sin(u * Math.PI));
      const droop = (2 + 3.5 * Math.abs(ca)) * z * s;
      const tipX = topX + ca * len;
      const tipY = topY + sa * len * 0.5 + droop;
      const midX = topX + ca * len * 0.5;
      const midY = topY + sa * len * 0.5 - 4.5 * z * s;
      const nx = -sa;
      const ny = ca;
      const w = 3.4 * z * s;
      g.fillStyle = pal[i % 2 ? 0 : 1];
      g.beginPath();
      g.moveTo(topX, topY - 1 * z * s);
      g.quadraticCurveTo(midX + nx * w, midY + ny * w, tipX, tipY);
      g.quadraticCurveTo(midX - nx * w, midY - ny * w, topX, topY + 1.4 * z * s);
      g.closePath();
      g.fill();
      g.strokeStyle = 'rgba(28,46,18,0.28)';
      g.lineWidth = 0.8 * z * s;
      g.beginPath();
      g.moveTo(topX, topY);
      g.quadraticCurveTo(midX, midY, tipX, tipY);
      g.stroke();
    }
    g.fillStyle = '#5b4426';
    g.beginPath();
    g.arc(topX - 2.2 * z * s, topY + 2.2 * z * s, 1.8 * z * s, 0, Math.PI * 2);
    g.arc(topX + 2.4 * z * s, topY + 2.6 * z * s, 1.7 * z * s, 0, Math.PI * 2);
    g.fill();
  }

  /** Low, wide crown on short stems: clearly smaller than a young oak. */
  private drawBushTree(p: RPoint, z: number, sizeCls: number, variant: number): void {
    const g = this.g;
    const s = 0.8 + sizeCls * 0.13;
    const h = (13 + sizeCls * 2.2) * z * s;
    void variant;
    const pal = ['#3b5a2a', '#4a6c33', '#5a7f3d', '#6c9149'];
    this.shadow(p.x, p.y, 15 * z * s, 5.5 * z * s);
    g.strokeStyle = '#6a4a2b';
    g.lineCap = 'round';
    g.lineWidth = 2.2 * z * s;
    for (let i = -1; i <= 1; i++) {
      g.beginPath();
      g.moveTo(p.x + i * 1.8 * z * s, p.y + 1.4 * z);
      g.quadraticCurveTo(p.x + i * 4 * z * s, p.y - h * 0.45, p.x + i * 7 * z * s, p.y - h * 0.85);
      g.stroke();
    }
    const cy = p.y - h * 0.92;
    const lobes: [number, number, number][] = [
      [0, 0, 14],
      [-11, 1.5, 9.5],
      [11, 1.5, 9],
      [-5, -6, 9],
      [7, -6, 7.5],
    ];
    g.fillStyle = pal[0];
    for (const [dx, dy, r] of lobes) {
      g.beginPath();
      g.arc(p.x + dx * z * s, cy + dy * z * s, (r + 0.8) * z * s, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = pal[1];
    for (const [dx, dy, r] of lobes) {
      g.beginPath();
      g.arc(p.x + (dx - 0.8) * z * s, cy + (dy - 1) * z * s, (r - 0.5) * z * s, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = pal[2];
    g.beginPath();
    g.arc(p.x - 4 * z * s, cy - 4 * z * s, 8 * z * s, 0, Math.PI * 2);
    g.arc(p.x + 5 * z * s, cy - 2 * z * s, 5.5 * z * s, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = pal[3];
    g.beginPath();
    g.arc(p.x - 6 * z * s, cy - 6 * z * s, 4 * z * s, 0, Math.PI * 2);
    g.fill();
  }

  /** Very tall tree with two crown tiers: the giant of the deep forest. */
  private drawTallTree(p: RPoint, z: number, sizeCls: number, variant: number): void {
    const g = this.g;
    const s = 0.95 + sizeCls * 0.12;
    // A giant: clearly taller than every other tree, so the size reads at once.
    const h = (72 + sizeCls * 8) * z * s;
    const pal =
      variant === 1
        ? ['#263f22', '#334f2b', '#416236', '#507741']
        : ['#223a20', '#2f4a28', '#3c5c32', '#4a6f3c'];
    this.shadow(p.x, p.y, 18 * z * s, 7.5 * z * s);
    this.drawTrunk(p, z * s, h * 0.66, 4.2 * z * s, 2.6 * z * s, '#452f1b', '#6f4e2c', '#8a6238');
    g.strokeStyle = '#5c4023';
    g.lineCap = 'round';
    g.lineWidth = 2 * z * s;
    g.beginPath();
    g.moveTo(p.x - 0.6 * z, p.y - h * 0.44);
    g.lineTo(p.x - 10 * z * s, p.y - h * 0.7);
    g.moveTo(p.x + 0.8 * z, p.y - h * 0.5);
    g.lineTo(p.x + 11 * z * s, p.y - h * 0.74);
    g.stroke();
    const tiers: [number, [number, number, number][]][] = [
      [p.y - h * 0.7, [[0, 0, 16.5], [-11, 3, 11], [11, 2, 11], [0, -6, 11]]],
      [p.y - h * 0.92, [[0, 0, 12], [-8, 2, 8.5], [8, 2, 8.5], [0, -6, 6.5]]],
    ];
    for (const [cy, lobes] of tiers) {
      g.fillStyle = pal[0];
      for (const [dx, dy, r] of lobes) {
        g.beginPath();
        g.arc(p.x + dx * z * s, cy + dy * z * s, (r + 0.8) * z * s, 0, Math.PI * 2);
        g.fill();
      }
      g.fillStyle = pal[1];
      for (const [dx, dy, r] of lobes) {
        g.beginPath();
        g.arc(p.x + (dx - 1) * z * s, cy + (dy - 1.2) * z * s, (r - 0.5) * z * s, 0, Math.PI * 2);
        g.fill();
      }
      g.fillStyle = pal[2];
      g.beginPath();
      g.arc(p.x - 5 * z * s, cy - 4 * z * s, 9.5 * z * s, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = pal[3];
      g.beginPath();
      g.arc(p.x - 7 * z * s, cy - 7 * z * s, 5 * z * s, 0, Math.PI * 2);
      g.fill();
    }
  }

  private drawRock(
    p: RPoint,
    z: number,
    gone: boolean,
    colors: [string, string, string],
    seed: number,
    scale: number,
    spec?: string,
  ): void {
    const g = this.g;
    if (gone) {
      // The stump keeps its sun shadow by day only: at night the torch rules.
      if (this.sunShadow > 0.01) {
        g.fillStyle = `rgba(50,48,42,${(0.22 * this.sunShadow).toFixed(3)})`;
        g.beginPath();
        g.ellipse(p.x, p.y + 1 * z, 8 * z, 4 * z, 0, 0, Math.PI * 2);
        g.fill();
      }
      return;
    }
    const r = 12 * z * scale;
    this.shadow(p.x, p.y, r * 1.1, r * 0.55);
    const top = p.y - r * 0.9;
    g.fillStyle = colors[0];
    g.beginPath();
    g.moveTo(p.x - r, p.y + 2 * z);
    g.lineTo(p.x - r * 0.72, top + r * 0.35);
    g.lineTo(p.x - r * 0.1 + seed * 2 * z, top - r * 0.25);
    g.lineTo(p.x + r * 0.66, top + r * 0.2);
    g.lineTo(p.x + r, p.y + 2 * z);
    g.closePath();
    g.fill();
    g.fillStyle = colors[1];
    g.beginPath();
    g.moveTo(p.x - r * 0.72, top + r * 0.35);
    g.lineTo(p.x - r * 0.1 + seed * 2 * z, top - r * 0.25);
    g.lineTo(p.x + r * 0.42, top + r * 0.4);
    g.lineTo(p.x - r * 0.2, top + r * 0.75);
    g.closePath();
    g.fill();
    g.fillStyle = colors[2];
    g.beginPath();
    g.moveTo(p.x - r * 0.2, top + r * 0.75);
    g.lineTo(p.x + r * 0.42, top + r * 0.4);
    g.lineTo(p.x + r, p.y + 2 * z);
    g.lineTo(p.x - r * 0.1, p.y + 3 * z);
    g.closePath();
    g.fill();
    if (spec) {
      g.fillStyle = spec;
      for (let i = 0; i < 5; i++) {
        const ox = ((seed * 47 + i * 13) % 17) - 8;
        const oy = ((seed * 31 + i * 7) % 11) - 8;
        g.beginPath();
        g.arc(p.x + ox * z, p.y + oy * z, (1.5 - i * 0.15) * z, 0, Math.PI * 2);
        g.fill();
      }
      if (this.state.nodes.size > 0) {
        g.fillStyle = 'rgba(255,255,255,0.25)';
        g.beginPath();
        g.arc(p.x + 2 * z, p.y - 7 * z, 1.2 * z, 0, Math.PI * 2);
        g.fill();
      }
    }
  }

  private isoCube(sx: number, sy: number, hw: number, height: number, base: string): void {
    const g = this.g;
    const hh = hw / 2;
    const ty = sy - height;
    g.fillStyle = shade(base, -34);
    g.beginPath();
    g.moveTo(sx - hw, ty);
    g.lineTo(sx, ty + hh);
    g.lineTo(sx, sy + hh);
    g.lineTo(sx - hw, sy);
    g.closePath();
    g.fill();
    g.fillStyle = shade(base, -14);
    g.beginPath();
    g.moveTo(sx + hw, ty);
    g.lineTo(sx, ty + hh);
    g.lineTo(sx, sy + hh);
    g.lineTo(sx + hw, sy);
    g.closePath();
    g.fill();
    g.fillStyle = shade(base, 16);
    g.beginPath();
    g.moveTo(sx, ty - hh);
    g.lineTo(sx + hw, ty);
    g.lineTo(sx, ty + hh);
    g.lineTo(sx - hw, ty);
    g.closePath();
    g.fill();
  }

  private drawStructure(kind: string, tx: number, ty: number, id: number, alpha: number): void {
    const g = this.g;
    const z = this.camera.zoom;
    const p = this.tileScreen(tx, ty);
    const def = BUILDS.find((b) => b.id === kind);
    void def;
    g.save();
    g.globalAlpha = alpha;

    if (kind === 'campfire') {
      this.shadow(p.x, p.y, 14 * z, 6 * z);
      g.fillStyle = '#6f6b60';
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * Math.PI * 2;
        g.beginPath();
        g.ellipse(p.x + Math.cos(a) * 12 * z, p.y + Math.sin(a) * 6 * z, 3 * z, 2 * z, 0, 0, Math.PI * 2);
        g.fill();
      }
      g.strokeStyle = '#6a4a2c';
      g.lineWidth = 3 * z;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(p.x - 6 * z, p.y + 2 * z);
      g.lineTo(p.x + 6 * z, p.y - 3 * z);
      g.moveTo(p.x + 6 * z, p.y + 2 * z);
      g.lineTo(p.x - 6 * z, p.y - 3 * z);
      g.stroke();
      const flick = 0.75 + 0.25 * Math.sin(this.time * 9 + id);
      const fh = 17 * z * flick;
      g.fillStyle = 'rgba(244,160,62,0.22)';
      g.beginPath();
      g.arc(p.x, p.y - 4 * z, 22 * z, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#e8862f';
      g.beginPath();
      g.moveTo(p.x - 5 * z, p.y - 2 * z);
      g.quadraticCurveTo(p.x - 2 * z, p.y - fh, p.x, p.y - fh * 1.15);
      g.quadraticCurveTo(p.x + 4 * z, p.y - fh * 0.7, p.x + 5 * z, p.y - 2 * z);
      g.closePath();
      g.fill();
      g.fillStyle = '#f6cf6a';
      g.beginPath();
      g.moveTo(p.x - 2.4 * z, p.y - 2 * z);
      g.quadraticCurveTo(p.x, p.y - fh * 0.62, p.x + 1.2 * z, p.y - 2 * z);
      g.closePath();
      g.fill();
    } else if (kind === 'workbench') {
      this.shadow(p.x, p.y, 17 * z, 7 * z);
      this.isoCube(p.x, p.y, 17 * z, 13 * z, '#8a6234');
      g.fillStyle = '#a87b47';
      g.beginPath();
      g.moveTo(p.x, p.y - 22 * z);
      g.lineTo(p.x + 17 * z, p.y - 13 * z);
      g.lineTo(p.x, p.y - 4 * z);
      g.lineTo(p.x - 17 * z, p.y - 13 * z);
      g.closePath();
      g.fill();
      g.strokeStyle = '#5e412a';
      g.lineWidth = 1.4 * z;
      g.beginPath();
      g.moveTo(p.x - 8 * z, p.y - 13 * z);
      g.lineTo(p.x + 8 * z, p.y - 13 * z);
      g.stroke();
      g.strokeStyle = '#d9c39a';
      g.lineWidth = 2 * z;
      g.beginPath();
      g.moveTo(p.x - 2 * z, p.y - 20 * z);
      g.lineTo(p.x + 6 * z, p.y - 16 * z);
      g.stroke();
    } else if (kind === 'furnace') {
      this.shadow(p.x, p.y, 19 * z, 8 * z);
      this.isoCube(p.x, p.y, 18 * z, 22 * z, '#7e7b70');
      // boca acesa
      const bx = p.x;
      const by = p.y - 2 * z;
      g.fillStyle = 'rgba(240,140,50,0.16)';
      g.beginPath();
      g.arc(bx, by, 24 * z, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#2a2018';
      g.beginPath();
      g.moveTo(bx - 6 * z, by + 2 * z);
      g.lineTo(bx - 5 * z, by - 8 * z);
      g.quadraticCurveTo(bx, by - 12 * z, bx + 5 * z, by - 8 * z);
      g.lineTo(bx + 6 * z, by + 2 * z);
      g.closePath();
      g.fill();
      const flick = 0.8 + 0.2 * Math.sin(this.time * 7 + id);
      g.fillStyle = `rgba(240,150,60,${(0.75 * flick).toFixed(2)})`;
      g.beginPath();
      g.ellipse(bx, by - 1 * z, 4.2 * z, 3.4 * z, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#f7d27a';
      g.beginPath();
      g.ellipse(bx, by - 1 * z, 2.2 * z, 1.8 * z, 0, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = 'rgba(60,56,48,0.5)';
      g.lineWidth = 1 * z;
      g.beginPath();
      g.moveTo(bx - 14 * z, p.y - 12 * z);
      g.lineTo(bx - 2 * z, p.y - 6 * z);
      g.moveTo(bx + 14 * z, p.y - 12 * z);
      g.lineTo(bx + 2 * z, p.y - 6 * z);
      g.stroke();
    } else if (kind === 'chest') {
      this.shadow(p.x, p.y, 14 * z, 6 * z);
      this.isoCube(p.x, p.y, 14 * z, 12 * z, '#8f6334');
      g.fillStyle = '#4d3a22';
      g.fillRect(p.x - 12 * z, p.y - 12 * z, 24 * z, 1.6 * z);
      g.fillStyle = '#c9a15c';
      g.fillRect(p.x - 1.4 * z, p.y - 9 * z, 2.8 * z, 3 * z);
    } else if (kind === 'wall') {
      this.shadow(p.x, p.y, 21 * z, 9 * z);
      this.isoCube(p.x, p.y, 22 * z, 24 * z, '#8b887c');
      g.strokeStyle = 'rgba(70,68,60,0.45)';
      g.lineWidth = 1 * z;
      for (let i = 1; i < 3; i++) {
        g.beginPath();
        g.moveTo(p.x - 22 * z, p.y - 24 * z + i * 8 * z);
        g.lineTo(p.x, p.y - 24 * z + i * 8 * z + 11 * z);
        g.stroke();
      }
    } else if (kind === 'floor') {
      const zz = this.camera.zoom;
      g.fillStyle = 'rgba(150,110,64,0.75)';
      g.beginPath();
      g.moveTo(p.x, p.y - HH * zz);
      g.lineTo(p.x + HW * zz, p.y);
      g.lineTo(p.x, p.y + HH * zz);
      g.lineTo(p.x - HW * zz, p.y);
      g.closePath();
      g.fill();
      g.strokeStyle = 'rgba(92,64,38,0.5)';
      g.lineWidth = 1;
      for (let i = -1; i <= 1; i++) {
        g.beginPath();
        g.moveTo(p.x - HW * zz + (i + 1) * HW * 0.66 * zz, p.y - HH * zz + Math.abs(i) * HH * zz * 0.5);
        g.lineTo(p.x + (i - 1) * HW * 0.66 * zz, p.y + HH * zz - Math.abs(i) * HH * zz * 0.5);
        g.stroke();
      }
    } else {
      this.shadow(p.x, p.y, 14 * z, 6 * z);
      this.isoCube(p.x, p.y, 14 * z, 12 * z, '#8b887c');
    }
    g.restore();
  }

  /**
   * Dirt piles. The ground under a placed block rises; this draws a rounded
   * heap of earth on that rise. Touching piles make one heap, so a group reads
   * as one pile of soil. The heap is smaller than the ground it stands on, and
   * the soil the shader paints around it shows as loose earth at its foot.
   */
  private drawMounds(x0: number, x1: number, y0: number, y1: number): void {
    const w = this.state.w;
    const h = this.state.h;
    type Pile = { x: number; y: number; cut: number };
    const pile = (x: number, y: number): boolean =>
      x >= 0 && y >= 0 && x < w && y < h && (this.state.cuts[y * w + x] ?? 0) < 0;
    const seen = new Uint8Array(w * h);
    const groups: { list: Pile[]; d: number }[] = [];
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        if (seen[ty * w + tx] || !pile(tx, ty)) continue;
        const list: Pile[] = [];
        const stack = [{ x: tx, y: ty }];
        seen[ty * w + tx] = 1;
        while (stack.length) {
          const p = stack.pop() as { x: number; y: number };
          list.push({ x: p.x, y: p.y, cut: this.state.cuts[p.y * w + p.x] ?? 0 });
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = p.x + dx;
            const ny = p.y + dy;
            if (!pile(nx, ny) || seen[ny * w + nx]) continue;
            seen[ny * w + nx] = 1;
            stack.push({ x: nx, y: ny });
          }
        }
        let d = 0;
        for (const p of list) d = Math.max(d, this.depthAt(p.x, p.y));
        groups.push({ list, d });
      }
    }
    // Back to front, so a heap covers the one behind it.
    groups.sort((a, b) => a.d - b.d);
    for (const grp of groups) this.drawHeap(grp.list);
  }

  /** One rounded heap of soil over a group of touching dirt piles. */
  private drawHeap(list: { x: number; y: number; cut: number }[]): void {
    const g = this.g;
    const z = this.camera.zoom;
    const fw = HW * z;
    const layers = Math.max(...list.map((t) => Math.min(2, -t.cut)));
    const lift = MOUND_LIFT * layers * RELIEF * this.camera.pitch * z;
    // Center and width of the group, on the screen.
    let cx = 0;
    let cy = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    const spots: RPoint[] = [];
    for (const t of list) {
      const p = this.tileScreen(t.x, t.y);
      spots.push(p);
      cx += p.x / list.length;
      cy += p.y / list.length;
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
    }
    // The heap is smaller than the group: a big block of soil covers too much
    // of the map. One block gets a heap under one tile, a group a wider one.
    const span = maxX - minX + fw;
    const rx = Math.max(fw * 0.8, Math.min(span * 0.45, fw * 1.2));
    const ry = rx * 0.42;
    const base = cy + ry * 0.55;
    const apex = Math.max(6 * z, lift * 0.9 + 5 * z);
    const light = this.shadeAt(list[0].x, list[0].y);
    const tone = (k: number, a = 1): string => {
      const r = Math.max(0, Math.min(255, Math.round(168 * light * k)));
      const gg = Math.max(0, Math.min(255, Math.round(126 * light * k)));
      const b = Math.max(0, Math.min(255, Math.round(80 * light * k)));
      return a >= 1 ? `rgb(${r},${gg},${b})` : `rgba(${r},${gg},${b},${a})`;
    };
    // Silhouette: a dome over a low, wide foot. The points carry a little
    // noise, so the outline of the heap is not a clean curve.
    const topPts: RPoint[] = [];
    const around = 9;
    for (let i = 0; i <= around; i++) {
      const a = (i / around) * Math.PI;
      const wob = 1 + (hashTile(11, i, 31) - 0.5) * 0.18;
      topPts.push({
        x: cx - Math.cos(a) * rx * wob,
        y: base - Math.sin(a) * apex * (0.94 + (hashTile(12, i, 32) - 0.5) * 0.2),
      });
    }
    const footPts: RPoint[] = [];
    const foot = 7;
    for (let i = 1; i < foot; i++) {
      const a = (i / foot) * Math.PI;
      footPts.push({
        x: cx + Math.cos(a) * rx * (1 + (hashTile(13, i, 33) - 0.5) * 0.14),
        y: base + Math.sin(a) * ry * (1 + (hashTile(14, i, 34) - 0.5) * 0.34),
      });
    }
    const outline = [...topPts, ...footPts];
    const smoothPath = (pts: RPoint[]): void => {
      const n = pts.length;
      const at = (k: number): RPoint => pts[(k + n) % n];
      g.beginPath();
      g.moveTo(pts[0].x, pts[0].y);
      for (let k = 0; k < n; k++) {
        const p0 = at(k - 1);
        const p1 = at(k);
        const p2 = at(k + 1);
        const p3 = at(k + 2);
        g.bezierCurveTo(
          p1.x + (p2.x - p0.x) / 6,
          p1.y + (p2.y - p0.y) / 6,
          p2.x - (p3.x - p1.x) / 6,
          p2.y - (p3.y - p1.y) / 6,
          p2.x,
          p2.y,
        );
      }
      g.closePath();
    };
    const shape = (): void => smoothPath(outline);
    // Soft shadow at the near foot: the heap stands on the lawn.
    g.save();
    g.translate(cx + rx * 0.16, base + ry * 0.55);
    g.scale(1, 0.42);
    const sh = g.createRadialGradient(0, 0, 0, 0, 0, rx * 1.1);
    sh.addColorStop(0, 'rgba(16,22,11,0.13)');
    sh.addColorStop(0.65, 'rgba(16,22,11,0.06)');
    sh.addColorStop(1, 'rgba(16,22,11,0)');
    g.fillStyle = sh;
    g.beginPath();
    g.arc(0, 0, rx * 1.1, 0, Math.PI * 2);
    g.fill();
    g.restore();
    // The heap: light on the northwest crest, packed earth at the foot.
    shape();
    const grd = g.createRadialGradient(
      cx - rx * 0.28,
      base - apex * 0.62,
      2 * z,
      cx,
      base,
      rx * 1.45,
    );
    grd.addColorStop(0, tone(1.3));
    grd.addColorStop(0.4, tone(1.05));
    grd.addColorStop(0.78, tone(0.82));
    grd.addColorStop(1, tone(0.66));
    g.fillStyle = grd;
    g.fill();
    g.save();
    shape();
    g.clip();
    // The foot only gains a little weight. A dark band here reads as a ring
    // drawn around the heap, so the shade fades out well before the edge.
    const foot2 = g.createLinearGradient(0, base + ry * 0.1, 0, base + ry);
    foot2.addColorStop(0, tone(0.92, 0));
    foot2.addColorStop(1, tone(0.84, 0.2));
    g.fillStyle = foot2;
    g.fillRect(cx - rx * 1.4, base - apex, rx * 2.8, apex + ry * 2);
    // Light dust on the crest.
    g.strokeStyle = tone(1.5, 0.2);
    g.lineWidth = 3.5 * z;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(cx - rx * 0.5, base - apex * 0.55);
    g.quadraticCurveTo(cx - rx * 0.05, base - apex * 0.95, cx + rx * 0.45, base - apex * 0.5);
    g.stroke();
    // Clods: lumps of turned soil, each with a lit side.
    const clods = 7 + list.length * 2;
    for (let s = 0; s < clods; s++) {
      const t = list[(s * 7 + 3) % list.length];
      const at = spots[(s * 5) % spots.length];
      const spread = 0.9;
      const ox = (hashTile(t.x, t.y, 900 + s) - 0.5) * rx * spread * 1.2;
      const rise = Math.max(0, 1 - Math.abs(ox) / (rx * 1.1));
      const px = at.x + ox;
      const py = base - apex * 0.32 * rise + (hashTile(t.x, t.y, 930 + s) - 0.5) * apex * 0.5;
      const rr = (1.4 + hashTile(t.x, t.y, 960 + s) * 2.4) * z;
      g.fillStyle = tone(0.86 + hashTile(t.x, t.y, 970 + s) * 0.14);
      g.beginPath();
      g.ellipse(px, py, rr * 1.3, rr * 0.8, (hashTile(t.x, t.y, 990 + s) - 0.5) * 0.7, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = tone(1.22, 0.5);
      g.beginPath();
      g.ellipse(px - rr * 0.3, py - rr * 0.3, rr * 0.55, rr * 0.28, 0, 0, Math.PI * 2);
      g.fill();
    }
    g.restore();
    // Crumbs on the loose earth around the foot.
    for (let s = 0; s < 4 + list.length; s++) {
      const px = cx + (hashTile(21, s, 1010) - 0.5) * rx * 2.3;
      const py = base + ry * 0.5 + hashTile(22, s, 1011) * ry * 0.9;
      const rr = (0.7 + hashTile(23, s, 1012) * 0.8) * z;
      g.fillStyle = tone(0.7, 0.8);
      g.beginPath();
      g.ellipse(px, py, rr * 1.3, rr * 0.75, 0, 0, Math.PI * 2);
      g.fill();
    }
  }

  /**
   * Pit: the ground sinks, so the hole is drawn from the rim the mesh already
   * has. The floor and the soil walls fill that drop, which stops the smooth
   * green slope of the sunk tile from showing through.
   *
   * A side next to another dug tile has no lip: the floor and the rim go on
   * into that tile, so a group of holes becomes one pit with one outer edge.
   */
  private drawPit(tx: number, ty: number, cut: number): void {
    const g = this.g;
    const z = this.camera.zoom;
    const w = this.state.w;
    const h = this.state.h;
    const rock = this.state.tiles[ty * w + tx] === TILE_ROCK;
    const dug = (x: number, y: number): boolean =>
      x >= 0 && y >= 0 && x < w && y < h && (this.state.cuts[y * w + x] ?? 0) > 0;
    // Open sides face plain ground; merged sides face another hole.
    const openN = !dug(tx, ty - 1);
    const openE = !dug(tx + 1, ty);
    const openS = !dug(tx, ty + 1);
    const openW = !dug(tx - 1, ty);

    // The rim sits on the ground the mesh draws: the four corners take the
    // height of the tiles around them. One height for the whole lip keeps the
    // diamond shape of the grid even on a slope.
    const corners = [
      this.cornerScreen(tx, ty), // top
      this.cornerScreen(tx + 1, ty), // right
      this.cornerScreen(tx + 1, ty + 1), // bottom
      this.cornerScreen(tx, ty + 1), // left
    ];
    const mid = this.tileScreen(tx, ty);
    const lipY = (corners[0].y + corners[1].y + corners[2].y + corners[3].y) / 4;
    const wall = Math.max(0, mid.y - lipY);
    const fw = HW * z;
    const fh = HH * z;
    // The hole covers the whole tile: the ground of the un-dug tile next to it
    // is what the edge blends into, with no flat strip in between.
    const [a, b, c, d] = corners;
    // A dug hole is not a clean diamond. Only the open sides get a ragged
    // edge; a side next to another hole keeps the grid edge, so holes join.
    const jit = (seed: number): number => (hashTile(tx, ty, seed) - 0.5) * 0.28 * fw;
    const edge = (p: RPoint, q: RPoint, open: boolean, seed: number): RPoint[] => {
      if (!open) return [p, q];
      const dx = q.x - p.x;
      const dy = q.y - p.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const pt = (t: number, s: number): RPoint => ({
        x: p.x + dx * t + nx * jit(s),
        y: p.y + dy * t + ny * jit(s + 1),
      });
      return [
        p,
        pt(0.14, seed),
        pt(0.3, seed + 2),
        pt(0.45, seed + 4),
        pt(0.6, seed + 6),
        pt(0.75, seed + 8),
        pt(0.9, seed + 10),
        q,
      ];
    };
    const nPts = edge(a, b, openN, 300);
    const ePts = edge(b, c, openE, 320);
    const sPts = edge(c, d, openS, 340);
    const wPts = edge(d, a, openW, 360);
    const loop = [...nPts, ...ePts.slice(1), ...sPts.slice(1), ...wPts.slice(1, -1)];
    const poly = loop;

    const path = (pts: RPoint[]): void => {
      g.beginPath();
      g.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
      g.closePath();
    };
    const floor = rock ? '#4c4a44' : '#4d3a24';
    // Draw the wall lower than the mesh drops, so the hole reads as a shallow
    // scrape in the lawn, not as a dark well.
    const wallH = Math.min(wall * 0.6, fh * 1.5);

    // Floor of the whole pit, one flat tone, so neighbouring holes join with
    // no seam in the middle. The same tone as a stroke closes the hairline the
    // antialiasing leaves between two fills.
    // A soft soil shadow first, so the ground changes from grass to earth
    // gradually and no hard line follows the tile border.
    path(poly);
    g.shadowColor = rock ? 'rgba(96,94,86,0.5)' : 'rgba(96,74,46,0.5)';
    g.shadowBlur = 3 * z;
    g.fillStyle = floor;
    g.fill();
    g.shadowColor = 'rgba(0,0,0,0)';
    g.shadowBlur = 0;
    g.strokeStyle = floor;
    g.lineWidth = Math.max(0.5, 0.5 * z);
    g.lineJoin = 'round';
    g.stroke();
    g.lineJoin = 'miter';

    // Walls and debris stay inside the shape of the pit.
    g.save();
    path(poly);
    g.clip();

    // Walls: only on open sides, and only the far half, which is the part you
    // can see from the camera. A merged side has no wall.
    if (wallH > 0.6) {
      const grad = g.createLinearGradient(0, a.y, 0, a.y + wallH);
      grad.addColorStop(0, rock ? '#a8a69c' : '#ad8d66');
      grad.addColorStop(0.55, rock ? '#7a786f' : '#836040');
      grad.addColorStop(1, floor);
      g.fillStyle = grad;
      const band = (pts: RPoint[]): void => {
        g.beginPath();
        g.moveTo(pts[0].x, pts[0].y);
        for (const p of pts) g.lineTo(p.x, p.y);
        for (let i = pts.length - 1; i >= 0; i--) g.lineTo(pts[i].x, pts[i].y + wallH);
        g.closePath();
        g.fill();
      };
      if (openN) band(nPts);
      if (openW) band(wPts);
      // Soil grain on the walls: layers and loose earth, like the floor.
      const wallTex = (p: RPoint, q: RPoint, seed: number): void => {
        for (let s = 1; s <= 3; s++) {
          const dy = (wallH * s) / 4;
          g.strokeStyle =
            s % 2
              ? rock
                ? 'rgba(190,188,176,0.10)'
                : 'rgba(178,142,98,0.12)'
              : rock
                ? 'rgba(18,18,16,0.14)'
                : 'rgba(22,15,9,0.16)';
          g.lineWidth = Math.max(0.8, 1 * z);
          g.beginPath();
          g.moveTo(p.x, p.y + dy);
          g.lineTo(q.x, q.y + dy);
          g.stroke();
        }
        for (let s = 0; s < 7; s++) {
          const t = hashTile(tx, ty, seed + s);
          const d = 0.12 + hashTile(tx, ty, seed + 20 + s) * 0.82;
          const px = p.x + (q.x - p.x) * t;
          const py = p.y + (q.y - p.y) * t + wallH * d;
          g.fillStyle =
            s % 2
              ? rock
                ? 'rgba(196,194,182,0.16)'
                : 'rgba(184,148,104,0.18)'
              : rock
                ? 'rgba(12,12,10,0.18)'
                : 'rgba(16,10,5,0.2)';
          g.fillRect(px - 0.7, py - 0.7, 1.4, 1.4);
        }
      };
      if (openN) wallTex(a, b, 160);
      if (openW) wallTex(d, a, 180);
      // Mine levels: a lit ledge every three cuts, on the far wall only.
      const steps = Math.min(3, Math.floor((cut - 1) / 3));
      if (steps > 0) {
        g.strokeStyle = rock ? 'rgba(190,188,176,0.26)' : 'rgba(198,160,112,0.28)';
        g.lineWidth = Math.max(1, 1.2 * z);
        for (let s = 1; s <= steps; s++) {
          const dy = (wallH * s) / (steps + 1);
          if (openN) {
            g.beginPath();
            g.moveTo(a.x, a.y + dy);
            g.lineTo(b.x, b.y + dy);
            g.stroke();
          }
          if (openW) {
            g.beginPath();
            g.moveTo(d.x, d.y + dy);
            g.lineTo(a.x, a.y + dy);
            g.stroke();
          }
        }
      }
    }

    // Loose earth on the floor, so it has a texture and is not a flat tone.
    g.save();
    path(poly);
    g.clip();
    g.fillStyle = rock ? 'rgba(190,188,176,0.30)' : 'rgba(180,146,104,0.36)';
    for (let s = 0; s < 6; s++) {
      const px = mid.x + (hashTile(tx, ty, 80 + s) - 0.5) * fw * 1.5;
      const py = mid.y + (hashTile(tx, ty, 90 + s) - 0.5) * fh * 1.6;
      g.fillRect(px - 0.7, py - 0.7, 1.4, 1.4);
    }
    g.restore();
    g.restore();

    // The edge is the important part: a dug hole must read as turned soil the
    // lawn runs into, not as a moat with a clean rim. So: a faint contact
    // shadow, broken soil crumbs, grass that hangs over the lip and a little
    // earth thrown onto the grass. A merged side gets nothing.
    const openEdges: RPoint[][] = [];
    if (openN) openEdges.push(nPts);
    if (openE) openEdges.push(ePts);
    if (openS) openEdges.push(sPts);
    if (openW) openEdges.push(wPts);
    g.lineCap = 'butt';
    // Loose soil spilling onto the lawn: short soft tongues, not a band. This
    // is what makes the ground change slowly from grass to turned earth.
    g.lineCap = 'round';
    for (let e = 0; e < openEdges.length; e++) {
      const pts = openEdges[e];
      for (let i = 0; i < pts.length - 1; i++) {
        const p = pts[i];
        const q = pts[i + 1];
        for (let k = 0; k < 2; k++) {
          const r = hashTile(tx, ty, 760 + e * 19 + i * 7 + k);
          if (r < 0.3) continue;
          const t = (k + 0.3 + r * 0.4) / 2;
          const cx = p.x + (q.x - p.x) * t;
          const cy = p.y + (q.y - p.y) * t;
          const mx = cx - mid.x;
          const my = cy - mid.y;
          const ml = Math.hypot(mx, my) || 1;
          const d = (r * 7 - 1) * z;
          // A few soft clumps of loose earth on the lawn, not a band.
          // Some straddle the rim, so the border does not stay a clean line.
          for (let b = 0; b < 3; b++) {
            const r2 = hashTile(tx, ty, 790 + e * 13 + i * 3 + k * 3 + b);
            const off = (b - 1) * (1.4 + r2 * 2) * z;
            const rad = (1.6 + r2 * 2.4) * z;
            g.fillStyle = rock
              ? `rgba(150,148,138,${(0.16 + r2 * 0.12).toFixed(3)})`
              : `rgba(136,104,66,${(0.18 + r2 * 0.12).toFixed(3)})`;
            g.beginPath();
            g.ellipse(
              cx + (mx / ml) * d - (my / ml) * off,
              cy + (my / ml) * d + (mx / ml) * off,
              rad,
              rad * 0.8,
              0,
              0,
              Math.PI * 2,
            );
            g.fill();
          }
        }
      }
    }
    g.lineCap = 'butt';
    // Soil crumbs on the rim, with gaps, so no clean line is left.
    for (let e = 0; e < openEdges.length; e++) {
      const pts = openEdges[e];
      for (let i = 0; i < pts.length - 1; i++) {
        for (let k = 0; k < 3; k++) {
          const r = hashTile(tx, ty, 500 + e * 17 + i * 5 + k);
          if (r < 0.28) continue;
          const p = pts[i];
          const q = pts[i + 1];
          const t = (k + 0.35 + r * 0.3) / 3;
          const cx = p.x + (q.x - p.x) * t;
          const cy = p.y + (q.y - p.y) * t;
          g.fillStyle = rock ? 'rgba(128,126,116,0.5)' : 'rgba(124,96,60,0.55)';
          const s = (0.7 + r) * z;
          g.fillRect(cx - s / 2, cy - s / 2, s, s);
        }
      }
    }
    for (let e = 0; e < openEdges.length; e++) {
      const pts = openEdges[e];
      for (let i = 0; i < pts.length - 1; i++) {
        const p = pts[i];
        const q = pts[i + 1];
        for (let k = 0; k < 3; k++) {
          const r = hashTile(tx, ty, 700 + e * 31 + i * 5 + k);
          if (r < 0.3) continue;
          const t = (k + 0.2 + r * 0.5) / 3;
          const cx = p.x + (q.x - p.x) * t;
          const cy = p.y + (q.y - p.y) * t;
          const mx = cx - mid.x;
          const my = cy - mid.y;
          const ml = Math.hypot(mx, my) || 1;
          const dd = (5 + r * 16) * z;
          const s = (0.7 + r * 1.1) * z;
          g.fillStyle = rock ? 'rgba(140,138,128,0.45)' : 'rgba(120,92,58,0.5)';
          g.fillRect(cx + (mx / ml) * dd - s / 2, cy + (my / ml) * dd - s / 2, s, s);
        }
      }
    }
    g.lineCap = 'butt';
  }

  /**
   * 2.5D character. It faces where it walks (or the resource it gathers),
   * moves with alternating steps and body sway, breathes when idle and swings
   * a tool while gathering or digging.
   */
  private drawPlayer(
    player: PlayerInfo,
    x: number,
    y: number,
    isYou: boolean,
    phase: number,
    act: ActInfo | null,
    node: NodeInfo | null,
  ): void {
    const g = this.g;
    const z = this.camera.zoom;
    const p = this.worldScreen(x, y);
    const color = player.color;
    const t = this.time;
    const digging = act?.kind === 'dig';
    // In the boat the character floats at the water plane, not on the sea floor.
    if (player.boat) {
      p.y = this.baseScreen(x, y).y - (SEA_LEVEL - H_MIN) * RELIEF * this.camera.pitch * z;
    }

    // Screen direction: (x − y) goes right, (x + y) comes toward the camera.
    const look = this.turn(player.dx, player.dy);
    const fx = look.x - look.y;
    const fd = look.x + look.y;
    const side = Math.max(-1, Math.min(1, fx * 1.2));
    const face = Math.max(0, Math.min(1, (fd + 0.9) / 1.8));

    // Stride: one foot rises while the other stays on the ground; the body
    // rises twice per cycle (one touch per foot).
    const walking = player.moving && !act;
    const strideT = t * 9.4 + phase;
    const stride = walking ? Math.sin(strideT) : 0;
    const bobWalk = walking ? (-Math.abs(Math.sin(strideT)) + 0.62) * 1.7 * z : 0;
    const bob = bobWalk + Math.sin(t * 2.1 + phase) * 0.45 * z;

    const hipY = p.y - 9.5 * z + bob * 0.4;
    const bodyY = p.y - 16 * z + bob;
    const headY = bodyY - 9.4 * z;

    // Swing: the body moves toward the resource (or the ground it digs).
    const aimP = digging
      ? this.tileScreen(act?.x ?? x, act?.y ?? y)
      : node
        ? this.tileScreen(node.x, node.y)
        : null;
    const toolAct = !!act && !!aimP;
    const aim = aimP ? Math.atan2(aimP.y - 7 * z - bodyY, aimP.x - p.x) : 0;
    const swing = toolAct ? Math.sin(t * 11.5 + phase) : 0;
    const hit = toolAct ? Math.max(0, swing - 0.3) / 0.7 : 0;
    const bx = p.x + (toolAct ? Math.cos(aim) * hit * 2.2 * z : 0);
    const by = bodyY + (toolAct ? Math.sin(aim) * hit * 1.1 * z : 0);

    // ---------- shadow ----------
    const lift = Math.max(0, -bobWalk) / (1.7 * z);
    g.fillStyle = `rgba(16,20,11,${Math.max(0, 0.3 * this.sunShadow - lift * 0.09).toFixed(3)})`;
    g.beginPath();
    g.ellipse(p.x + 2 * z, p.y + 2 * z, (9 - lift) * z, (4.2 - lift * 0.5) * z, 0, 0, Math.PI * 2);
    g.fill();

    // ---------- dust and chips from the swing ----------
    if (toolAct && aimP) {
      g.fillStyle = `rgba(214,196,158,${(0.14 * (1 - hit * 0.7)).toFixed(3)})`;
      g.beginPath();
      g.ellipse(aimP.x, aimP.y - 2 * z, (7 + hit * 5) * z, (3 + hit * 2) * z, 0, 0, Math.PI * 2);
      g.fill();
      if (hit > 0.05) {
        // impact flash: the swing must read from far away
        g.strokeStyle = `rgba(255,238,190,${(0.55 * hit).toFixed(3)})`;
        g.lineWidth = 2 * z;
        g.beginPath();
        g.arc(aimP.x, aimP.y - 6 * z, (5 + hit * 9) * z, Math.PI * 0.15, Math.PI * 0.85);
        g.stroke();
        const chip = digging
          ? '#8a6a44'
          : node?.type === 'tree'
            ? '#7a9a44'
            : node?.type === 'fiber'
              ? '#9fb35a'
              : '#a8a08e';
        g.fillStyle = chip;
        g.globalAlpha = 0.95 * (1 - hit * 0.5);
        for (let i = 0; i < 5; i++) {
          const h = hashTile(i + 1, Math.round(phase * 7), 31);
          const h2 = hashTile(i + 7, Math.round(phase * 7), 53);
          g.beginPath();
          g.arc(
            aimP.x + (h - 0.5) * 20 * z * hit,
            aimP.y - 6 * z - (3 + h2 * 12) * z * hit,
            1.9 * z,
            0,
            Math.PI * 2,
          );
          g.fill();
        }
        g.globalAlpha = 1;
      }
    }

    // footstep dust: appears when a foot touches the ground
    if (walking && Math.abs(stride) < 0.3) {
      g.fillStyle = `rgba(216,204,170,${(0.18 * (1 - Math.abs(stride) / 0.3)).toFixed(3)})`;
      g.beginPath();
      g.ellipse(p.x, p.y + 1 * z, 5.4 * z, 2.2 * z, 0, 0, Math.PI * 2);
      g.fill();
    }

    // ---------- boat ----------
    if (player.boat) {
      const hw = 12.5 * z;
      const hh = 6.2 * z;
      const bobw = Math.sin(t * 2.4 + phase) * 1.2 * z;
      g.fillStyle = '#6f4c2e';
      g.beginPath();
      g.moveTo(p.x - hw, p.y + bobw);
      g.quadraticCurveTo(p.x, p.y + hh * 2.2 + bobw, p.x + hw, p.y + bobw);
      g.quadraticCurveTo(p.x, p.y - hh * 0.9 + bobw, p.x - hw, p.y + bobw);
      g.closePath();
      g.fill();
      g.fillStyle = '#8a6234';
      g.beginPath();
      g.ellipse(p.x, p.y + bobw, hw * 0.84, hh * 0.66, 0, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = 'rgba(38,26,16,0.65)';
      g.lineWidth = 1.2 * z;
      g.stroke();
      g.strokeStyle = '#b98f5c';
      g.lineWidth = 1.7 * z;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(p.x - hw * 0.15, p.y + bobw);
      g.lineTo(p.x + hw * 0.95, p.y - hh * 0.6 + bobw);
      g.stroke();
    }

    // ---------- legs ----------
    const drawLeg = (ox: number, foot: number, liftUp: number): void => {
      const hx = bx + ox;
      g.strokeStyle = '#4a4030';
      g.lineWidth = 3.1 * z;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(hx, hipY);
      g.lineTo(hx + foot * 0.75, hipY + 8 * z - liftUp);
      g.stroke();
      g.fillStyle = '#3a2f24';
      g.beginPath();
      g.ellipse(hx + foot * 0.85, hipY + 8.6 * z - liftUp, 2.4 * z, 1.5 * z, 0, 0, Math.PI * 2);
      g.fill();
    };
    drawLeg(-2.9 * z, -stride * 3.9 * z, Math.max(0, -stride) * 3 * z);
    drawLeg(2.9 * z, stride * 3.9 * z, Math.max(0, stride) * 3 * z);

    // ---------- cloak ----------
    const hemY = by + 9.6 * z;
    g.fillStyle = color;
    g.beginPath();
    g.moveTo(bx - 6.3 * z, by + 1 * z);
    g.quadraticCurveTo(bx - 8.6 * z, by + 8 * z, bx - 7.4 * z, hemY);
    g.quadraticCurveTo(bx, hemY + 2.6 * z, bx + 7.4 * z, hemY);
    g.quadraticCurveTo(bx + 8.6 * z, by + 8 * z, bx + 6.3 * z, by + 1 * z);
    g.closePath();
    g.fill();
    g.fillStyle = shade(color, -34);
    g.beginPath();
    g.moveTo(bx - 7.3 * z, hemY - 1.6 * z);
    g.quadraticCurveTo(bx, hemY + 1.4 * z, bx + 7.3 * z, hemY - 1.6 * z);
    g.quadraticCurveTo(bx, hemY + 3.4 * z, bx - 7.3 * z, hemY - 1.6 * z);
    g.fill();

    // torso
    g.fillStyle = shade(color, 10);
    g.beginPath();
    g.ellipse(bx, by - 1 * z, 6.5 * z, 7.4 * z, 0, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = shade(color, -20);
    g.beginPath();
    g.ellipse(bx, by + 3.4 * z, 6.5 * z, 4.2 * z, 0, 0, Math.PI);
    g.fill();
    // belt
    g.strokeStyle = 'rgba(46,34,22,0.7)';
    g.lineWidth = 1.5 * z;
    g.beginPath();
    g.moveTo(bx - 6.2 * z, by + 3.4 * z);
    g.quadraticCurveTo(bx, by + 5.2 * z, bx + 6.2 * z, by + 3.4 * z);
    g.stroke();
    // northwest light
    g.strokeStyle = 'rgba(255,246,214,0.2)';
    g.lineWidth = 1.6 * z;
    g.beginPath();
    g.arc(bx, by - 1 * z, 5.9 * z, Math.PI * 1.1, Math.PI * 1.5);
    g.stroke();
    // outline
    g.strokeStyle = 'rgba(20,24,16,0.5)';
    g.lineWidth = 1.1 * z;
    g.beginPath();
    g.ellipse(bx, by - 1 * z, 6.5 * z, 7.4 * z, 0, 0, Math.PI * 2);
    g.stroke();

    // ---------- arms ----------
    const shY = by - 3.4 * z;
    const armSw = stride * 3.2 * z;
    let hx1 = bx - 7.2 * z - armSw;
    let hy1 = shY + 6.6 * z;
    let hx2 = bx + 7.2 * z + armSw;
    let hy2 = shY + 6.6 * z;
    if (toolAct) {
      hx2 = bx + Math.cos(aim) * 7.4 * z;
      hy2 = by - 3.4 * z + Math.sin(aim) * 4.4 * z - swing * 2.2 * z;
      hx1 = bx - Math.cos(aim) * 5 * z;
      hy1 = by + 1 * z + Math.sin(aim) * 2 * z;
    }
    const drawArm = (sx: number, sy: number, hx: number, hy: number): void => {
      g.strokeStyle = shade(color, -12);
      g.lineWidth = 2.9 * z;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(sx, sy);
      g.lineTo(hx, hy);
      g.stroke();
      g.fillStyle = '#e0b891';
      g.beginPath();
      g.arc(hx, hy, 1.7 * z, 0, Math.PI * 2);
      g.fill();
    };
    drawArm(bx - 5.4 * z, shY, hx1, hy1);
    drawArm(bx + 5.4 * z, shY, hx2, hy2);

    // ---------- torch ----------
    // A short torch in the back hand. The flame is drawn here; the pool of
    // light around the player is drawn after the night tint.
    const flick = 0.86 + 0.14 * Math.sin(t * 12.5 + phase * 3.1);
    const tx = hx1 - 1.2 * z;
    const ty = hy1 - 1.6 * z;
    g.strokeStyle = '#6b4a2a';
    g.lineWidth = 2.1 * z;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(tx, ty + 4.6 * z);
    g.lineTo(tx + 1.4 * z, ty - 5.4 * z);
    g.stroke();
    g.fillStyle = 'rgba(255,146,54,0.92)';
    g.beginPath();
    g.ellipse(tx + 1.4 * z, ty - 7.6 * z, 2.3 * z * flick, 4.1 * z * flick, 0, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = 'rgba(255,230,160,0.95)';
    g.beginPath();
    g.ellipse(tx + 1.4 * z, ty - 7 * z, 1.1 * z * flick, 2.3 * z * flick, 0, 0, Math.PI * 2);
    g.fill();
    // The night layer needs the flame on screen: the light follows the hand.
    if (isYou) this.torchAt = { x: tx + 1.4 * z, y: ty - 7 * z };

    // tool in the front hand: rises high and comes down on the swing
    if (toolAct) {
      g.save();
      g.translate(hx2, hy2);
      // the tool points at the resource; on the swing it comes down hard
      g.rotate(aim - 0.55 + swing * 0.75);
      g.strokeStyle = '#9a7448';
      g.lineWidth = 2.4 * z;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(-1.5 * z, 0);
      g.lineTo(13 * z, 0);
      g.stroke();
      g.fillStyle = digging ? '#a6a294' : node?.type === 'tree' ? '#9aa7ad' : '#b0aa9a';
      g.beginPath();
      g.moveTo(10 * z, 1.4 * z);
      g.lineTo(14 * z, -7 * z);
      g.lineTo(17.2 * z, -5.4 * z);
      g.lineTo(13.2 * z, 2.4 * z);
      g.closePath();
      g.fill();
      g.strokeStyle = 'rgba(30,30,26,0.35)';
      g.lineWidth = 0.8 * z;
      g.stroke();
      g.restore();
    }

    // ---------- head ----------
    // neck
    g.fillStyle = '#cf9f78';
    g.beginPath();
    g.rect(bx - 1.7 * z, headY + 2.6 * z, 3.4 * z, 2.6 * z);
    g.fill();
    g.fillStyle = '#463423';
    g.beginPath();
    g.arc(bx + side * 0.5 * z, headY - 0.6 * z, 5 * z, 0, Math.PI * 2);
    g.fill();
    // hair highlight: without it the head from behind becomes a black ball
    g.strokeStyle = 'rgba(158,126,90,0.5)';
    g.lineWidth = 1.5 * z;
    g.beginPath();
    g.arc(bx + side * 0.5 * z, headY - 0.6 * z, 3.8 * z, Math.PI * 1.12, Math.PI * 1.6);
    g.stroke();
    g.fillStyle = '#eac49b';
    g.beginPath();
    g.ellipse(bx + side * 0.7 * z, headY + 0.5 * z, 4.2 * z, 4.1 * z, 0, 0, Math.PI * 2);
    g.fill();
    // bangs: cover more of the head when seen from behind
    g.fillStyle = '#463423';
    g.beginPath();
    g.arc(
      bx + side * 0.6 * z,
      headY - 0.5 * z,
      4.4 * z,
      Math.PI * (0.96 - 0.4 * (1 - face)),
      Math.PI * (2.04 + 0.4 * (1 - face)),
    );
    g.fill();
    if (face > 0.4) {
      const ey = headY + 1.1 * z;
      const ex = 1.5 * z;
      const cx = bx + side * 0.9 * z;
      g.fillStyle = '#2d2418';
      if (Math.sin(t * 1.9 + phase * 2.3) > 0.99) {
        g.strokeStyle = '#2d2418';
        g.lineWidth = 0.9 * z;
        g.beginPath();
        g.moveTo(cx - ex - 0.8 * z, ey);
        g.lineTo(cx - ex + 0.8 * z, ey);
        g.moveTo(cx + ex - 0.8 * z, ey);
        g.lineTo(cx + ex + 0.8 * z, ey);
        g.stroke();
      } else {
        g.beginPath();
        g.arc(cx - ex, ey, 0.95 * z, 0, Math.PI * 2);
        g.arc(cx + ex, ey, 0.95 * z, 0, Math.PI * 2);
        g.fill();
      }
      g.strokeStyle = 'rgba(122,76,54,0.65)';
      g.lineWidth = 0.9 * z;
      g.beginPath();
      g.arc(cx, headY + 2.1 * z, 1.3 * z, Math.PI * 0.15, Math.PI * 0.85);
      g.stroke();
    }

    // ---------- name ----------
    g.font = `${Math.round(11 * z)}px ui-sans-serif, system-ui, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const label = isYou ? `${player.name} (you)` : player.name;
    const w = g.measureText(label).width;
    g.fillStyle = 'rgba(12,15,9,0.66)';
    g.beginPath();
    g.roundRect(p.x - w / 2 - 5 * z, headY - 16 * z, w + 10 * z, 11.5 * z, 4 * z);
    g.fill();
    g.fillStyle = isYou ? '#f7d686' : '#f2ecdd';
    g.fillText(label, p.x, headY - 10.2 * z);
  }
}
