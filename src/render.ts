/** 2.5D renderer: diamonds on the grid, objects with height and long shadows.
 *  The rule is legibility: every important thing has its own silhouette. */
import { HEIGHT_PX, SEA_LEVEL, TILE_H, TILE_W } from '../shared/constants.ts';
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

const HW = TILE_W / 2;
const HH = TILE_H / 2;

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
  camera = { x: 48, y: 48, zoom: 1.15, pitch: 1 };
  /** View rotation in 90° steps: 0..3. */
  private rot = 0;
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
      if (nt.x === t.x && nt.y === t.y) return nt;
      t = nt;
    }
    return t;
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

    // Terrain on its own layer: a minimal blur when compositing hides the seams
    // between tiles and gives the ground a painted texture, not a grid.
    this.lg.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.lg.clearRect(0, 0, cw, ch);
    this.lg.fillStyle = '#0d110b';
    this.lg.fillRect(0, 0, cw, ch);

    if (!this.state.tiles.length) return;

    // The camera follows the character smoothly.
    const you = this.state.you();
    if (you) {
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
    }
    this.ensureShadows();
    this.ensureColors();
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
          else if (cut < 0) this.drawMound(tx, ty, cut);
        }
      }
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

    for (const n of this.state.nodes.values()) {
      const p = this.tileScreen(n.x, n.y);
      if (p.x < -margin || p.x > cw + margin || p.y < -margin || p.y > ch + margin) continue;
      const def = NODES[n.type];
      if (!def) continue;
      const seed = hashTile(n.x, n.y, 11);
      list.push({ d: this.depthAt(n.x, n.y) + 0.9, f: () => this.drawNode(n.x, n.y, n.type, n.gone, seed) });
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

    list.sort((a, b) => a.d - b.d);
    for (const item of list) item.f();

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
    const g = this.g;
    g.fillStyle = 'rgba(18,24,14,0.26)';
    g.beginPath();
    g.ellipse(sx + rx * 0.3, sy + ry * 0.55, rx, ry, 0, 0, Math.PI * 2);
    g.fill();
  }

  private drawNode(tx: number, ty: number, type: string, gone: boolean, seed: number): void {
    const g = this.g;
    const z = this.camera.zoom;
    const p = this.tileScreen(tx, ty);
    const s = 0.9 + seed * 0.25;
    switch (type) {
      case 'tree':
        this.drawTree(p, z * s, gone, seed);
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

  private drawTree(p: RPoint, z: number, gone: boolean, seed: number): void {
    const g = this.g;
    if (gone) {
      this.shadow(p.x, p.y, 11 * z, 5 * z);
      g.fillStyle = '#7b5c38';
      g.beginPath();
      g.ellipse(p.x, p.y - 1 * z, 5 * z, 3.2 * z, 0, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = '#5c432a';
      g.lineWidth = 1.2 * z;
      g.beginPath();
      g.ellipse(p.x, p.y - 2.6 * z, 4.4 * z, 2.4 * z, 0, 0, Math.PI * 2);
      g.stroke();
      return;
    }
    const h = (40 + seed * 16) * z;
    const palettes = [
      ['#3d5731', '#49683a', '#5b7c47'],
      ['#405c30', '#4e6e3b', '#648a4b'],
      ['#37502c', '#436136', '#527841'],
    ];
    const pal = palettes[Math.floor(seed * 3) % 3];
    this.shadow(p.x, p.y, 15 * z, 6.5 * z);
    // tronco
    g.fillStyle = '#6d4d2f';
    g.beginPath();
    g.moveTo(p.x - 3 * z, p.y + 2 * z);
    g.lineTo(p.x - 2 * z, p.y - h * 0.52);
    g.lineTo(p.x + 2 * z, p.y - h * 0.52);
    g.lineTo(p.x + 3 * z, p.y + 2 * z);
    g.closePath();
    g.fill();
    g.fillStyle = '#8a6238';
    g.fillRect(p.x - 1.2 * z, p.y - h * 0.5, 1.6 * z, h * 0.45);
    // copa
    const cy = p.y - h * 0.62;
    g.fillStyle = pal[0];
    g.beginPath();
    g.arc(p.x, cy, 15 * z, 0, Math.PI * 2);
    g.arc(p.x - 10 * z, cy + 5 * z, 10 * z, 0, Math.PI * 2);
    g.arc(p.x + 11 * z, cy + 4 * z, 11 * z, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = pal[1];
    g.beginPath();
    g.arc(p.x - 3 * z, cy - 3 * z, 11 * z, 0, Math.PI * 2);
    g.arc(p.x + 8 * z, cy - 1 * z, 8 * z, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = pal[2];
    g.beginPath();
    g.arc(p.x - 5 * z, cy - 6 * z, 7 * z, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = 'rgba(255,255,255,0.07)';
    g.beginPath();
    g.arc(p.x - 7 * z, cy - 8 * z, 4.2 * z, 0, Math.PI * 2);
    g.fill();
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
      g.fillStyle = 'rgba(50,48,42,0.22)';
      g.beginPath();
      g.ellipse(p.x, p.y + 1 * z, 8 * z, 4 * z, 0, 0, Math.PI * 2);
      g.fill();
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
   * Dirt pile: soil dropped on open grass. It is a small block of earth that
   * sits on the lawn, not a change in the ground mesh.
   */
  private drawMound(tx: number, ty: number, cut: number): void {
    const g = this.g;
    const z = this.camera.zoom;
    const fw = HW * z;
    const fh = HH * z;
    const mid = this.tileScreen(tx, ty);
    const h = (4 + Math.min(2, -cut) * 4) * z;
    const inset = 0.08;
    const corner = (x: number, y: number): RPoint => {
      const p = this.cornerScreen(x, y);
      return { x: p.x + (mid.x - p.x) * inset, y: p.y + (mid.y - p.y) * inset };
    };
    const a = corner(tx, ty);
    const b = corner(tx + 1, ty);
    const c = corner(tx + 1, ty + 1);
    const d = corner(tx, ty + 1);
    const up = (p: RPoint): RPoint => ({ x: p.x, y: p.y - h });
    const ap = up(a);
    const bp = up(b);
    const cp = up(c);
    const dp = up(d);

    // A soft shadow at the foot, so the pile sits on the grass.
    g.save();
    g.shadowColor = 'rgba(28,40,22,0.26)';
    g.shadowBlur = 3 * z;
    g.fillStyle = '#6b4f33';
    g.beginPath();
    g.moveTo(a.x, a.y);
    g.lineTo(b.x, b.y);
    g.lineTo(c.x, c.y);
    g.lineTo(d.x, d.y);
    g.closePath();
    g.fill();
    g.restore();

    // The two faces that look at the camera.
    g.fillStyle = '#7a5a39';
    g.beginPath();
    g.moveTo(bp.x, bp.y);
    g.lineTo(cp.x, cp.y);
    g.lineTo(c.x, c.y);
    g.lineTo(b.x, b.y);
    g.closePath();
    g.fill();
    g.fillStyle = '#63472c';
    g.beginPath();
    g.moveTo(cp.x, cp.y);
    g.lineTo(dp.x, dp.y);
    g.lineTo(d.x, d.y);
    g.lineTo(c.x, c.y);
    g.closePath();
    g.fill();

    // Top: loose soil, a little lighter, with crumbs.
    g.fillStyle = '#9d7d54';
    g.beginPath();
    g.moveTo(ap.x, ap.y);
    g.lineTo(bp.x, bp.y);
    g.lineTo(cp.x, cp.y);
    g.lineTo(dp.x, dp.y);
    g.closePath();
    g.fill();
    g.fillStyle = 'rgba(186,152,110,0.5)';
    for (let s = 0; s < 5; s++) {
      const r1 = hashTile(tx, ty, 910 + s);
      const r2 = hashTile(tx, ty, 930 + s);
      const px = mid.x + (r1 - 0.5) * fw * 0.9;
      const py = mid.y - h + (r2 - 0.5) * fh * 0.7;
      const ss = (0.7 + r1) * z;
      g.fillRect(px, py, ss, ss);
    }
    // A few crumbs on the grass at the foot.
    for (let s = 0; s < 3; s++) {
      const r = hashTile(tx, ty, 950 + s);
      const px = mid.x + (r - 0.5) * fw * 1.5;
      const py = mid.y + fh * (0.35 + r * 0.3);
      g.fillStyle = `rgba(120,92,58,${(0.3 + r * 0.2).toFixed(3)})`;
      const ss = (0.8 + r) * z;
      g.fillRect(px, py, ss, ss);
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
    g.fillStyle = `rgba(16,20,11,${(0.3 - lift * 0.09).toFixed(3)})`;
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
