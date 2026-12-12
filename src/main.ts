import './style.css';
import { BUILD_RANGE, DIG_RANGE, INTERACT_RANGE, TOKEN_RE } from '../shared/constants.ts';
import { NODES, buildDef, itemName, toolTier } from '../shared/data.ts';
import {
  TILE_WATER,
  type ClientMsg,
  type StructureInfo,
  type TickMsg,
  type WelcomeMsg,
} from '../shared/types.ts';
import { Net } from './net.ts';
import { Renderer } from './render.ts';
import { ClientState } from './state.ts';
import { UI, type GameRef, type PanelState } from './ui.ts';

const TOKEN_KEY = 'colonia.token';
const NAME_KEY = 'colonia.name';

/**
 * A new token for this browser. `crypto.randomUUID` only exists in a secure
 * context: a page opened from a LAN address over http does not have it, so the
 * token is built here from `getRandomValues`, which works everywhere.
 */
function newToken(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  // Version 4 and variant bits, like a real UUID.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getToken(): string {
  let token = localStorage.getItem(TOKEN_KEY);
  if (!token || !TOKEN_RE.test(token)) {
    token = newToken();
    localStorage.setItem(TOKEN_KEY, token);
  }
  return token;
}

function sanitizeRoom(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 24);
}

class Game implements GameRef {
  state = new ClientState();
  net = new Net();
  renderer: Renderer;
  ui: UI;
  placement: string | null = null;
  digMode: 'dig' | 'fill' | 'plant' | null = null;
  panel: PanelState | null = null;

  private canvas: HTMLCanvasElement;
  private tooltip = document.getElementById('tooltip') as HTMLElement;
  private keys = new Set<string>();
  private lastSent = { x: 0, y: 0 };
  private moveSentAt = 0;
  private mouse = { x: 0, y: 0 };
  private joined = false;
  private token = getToken();
  private last = performance.now();
  private touchPoints = new Map<number, { x: number; y: number }>();
  private touchStart: { id: number; x: number; y: number; t: number } | null = null;
  private pinch: { dist: number; zoom: number } | null = null;
  /** Middle-mouse drag: last screen point of the drag. */
  private panning: { x: number; y: number } | null = null;

  constructor() {
    this.canvas = document.getElementById('game') as HTMLCanvasElement;
    this.renderer = new Renderer(this.canvas, this.state);
    this.ui = new UI(this);

    this.net.onWelcome = (m) => this.onWelcome(m);
    this.net.onTick = (m) => this.onTick(m);
    this.net.onChat = (m) => {
      this.state.applyChat(m);
      this.ui.chat(m.from, m.color, m.text, !m.from);
    };
    this.net.onToast = (text, kind) => {
      const k = kind === 'good' || kind === 'bad' ? kind : 'info';
      this.ui.toast(text, k);
    };
    this.net.onStatus = (s) => this.onStatus(s);

    this.bindJoin();
    this.bindInput();
    this.loop();
    console.info('%cColony', 'color:#d9a441;font-weight:700', 'ready. Have fun!');
  }

  // ---------- GameRef ----------

  send(msg: ClientMsg): void {
    this.net.send(msg);
  }

  setPlacement(kind: string | null): void {
    this.placement = kind;
    if (kind) this.digMode = null;
    this.ui.applyPlacement();
    this.renderer.ghost = null;
    if (kind && this.renderer.hover) this.refreshGhost();
  }

  setDigMode(mode: 'dig' | 'fill' | 'plant' | null): void {
    const next = this.digMode === mode ? null : mode;
    this.digMode = next;
    if (next) this.placement = null;
    this.renderer.ghost = null;
    this.ui.applyPlacement();
    if (next === 'dig') this.toast('Dig mode: tap the ground near you.', 'info');
    else if (next === 'fill') this.toast('Fill mode: tap a hole to fill it, or open ground to place a dirt block. Uses 1 soil.', 'info');
    else if (next === 'plant') this.toast('Plant mode: tap open ground. Uses 1 sapling.', 'info');
  }

  /** Enter or leave the boat. The server checks water, land and the item. */
  toggleBoat(): void {
    if (!this.joined) return;
    this.send({ t: 'boat' });
  }

  /** Turns the map view by 90°. It only changes the view, not the world. */
  rotateView(step = 1): void {
    if (!this.joined) return;
    this.renderer.rotate(step);
    this.ui.redrawMinimap();
  }

  /** View rotation in 90° steps (0..3). */
  viewRotation(): number {
    return this.renderer.rotation;
  }

  setPanel(panel: PanelState | null): void {
    this.digMode = null;
    if (panel) this.setPlacement(null);
    this.ui.applyPlacement();
    this.panel = panel;
    this.ui.renderPanel();
  }

  toast(text: string, kind: 'good' | 'bad' | 'info' = 'info'): void {
    this.ui.toast(text, kind);
  }

  // ---------- connection ----------

  private bindJoin(): void {
    const form = document.getElementById('join-form') as HTMLFormElement;
    const nameInput = document.getElementById('join-name') as HTMLInputElement;
    const roomInput = document.getElementById('join-room') as HTMLInputElement;
    const savedName = localStorage.getItem(NAME_KEY);
    if (savedName) nameInput.value = savedName;
    const fromUrl = sanitizeRoom(new URLSearchParams(location.search).get('sala') ?? '');
    if (fromUrl) roomInput.value = fromUrl;

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = (nameInput.value.trim() || 'Anonymous').slice(0, 16);
      const room = sanitizeRoom(roomInput.value) || 'colonia';
      localStorage.setItem(NAME_KEY, name);
      // Keep the test clock (`?hora=22`) when the join rewrites the address.
      const hora = new URLSearchParams(location.search).get('hora');
      const clock = hora === null ? '' : `&hora=${encodeURIComponent(hora)}`;
      history.replaceState(null, '', `?sala=${encodeURIComponent(room)}${clock}`);
      this.token = getToken();
      document.getElementById('join')?.classList.add('hidden');
      document.getElementById('loading')?.classList.remove('hidden');
      const err = document.getElementById('join-error');
      if (err) err.textContent = '';
      this.net.connect(room, name, this.token);
    });

    if (!savedName) nameInput.focus();
  }

  private onStatus(status: string): void {
    this.ui.setConnection(status);
    if (!this.joined && (status === 'offline' || status === 'reconnecting')) {
      document.getElementById('loading')?.classList.add('hidden');
      document.getElementById('join')?.classList.remove('hidden');
      const err = document.getElementById('join-error');
      if (err) err.textContent = 'Server is offline. Run "npm run dev" and try again.';
    }
  }

  private onWelcome(m: WelcomeMsg): void {
    this.state.applyWelcome(m);
    this.joined = true;
    document.getElementById('join')?.classList.add('hidden');
    document.getElementById('loading')?.classList.add('hidden');
    this.ui.resetChat();
    for (const c of m.chat) this.ui.chat(c.from, c.color, c.text, !c.from);
    const you = this.state.you();
    if (you) this.renderer.focus(you.x, you.y);
    this.toast('Welcome to the colony. The map belongs to everyone.', 'good');
  }

  private onTick(m: TickMsg): void {
    const ox = this.state.ox;
    const oy = this.state.oy;
    this.state.applyTick(m);
    if (m.world) this.renderer.shift(ox - m.world.ox, oy - m.world.oy);
    if (this.panel?.kind === 'structure' && !this.state.structures.has(this.panel.sid)) {
      this.setPanel(null);
    }
    this.refreshGhost();
  }

  // ---------- input ----------

  private bindInput(): void {
    window.addEventListener('keydown', (e) => {
      if (!this.joined) return;
      if (this.ui.chatFocused()) return;
      const k = e.key.toLowerCase();
      if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) {
        this.keys.add(k);
        e.preventDefault();
        return;
      }
      if (k === 'c') {
        this.setPanel(this.panel?.kind === 'craft' ? null : { kind: 'craft' });
        this.setPlacement(null);
      } else if (k === 'b') {
        this.setPanel(this.panel?.kind === 'build' ? null : { kind: 'build' });
        this.setPlacement(null);
      } else if (k === 'e') {
        this.setDigMode('dig');
      } else if (k === 'r') {
        this.setDigMode('fill');
      } else if (k === 'p') {
        this.setDigMode('plant');
      } else if (k === 'v') {
        this.toggleBoat();
      } else if (k === 'q') {
        this.rotateView();
      } else if (k === 'escape') {
        if (!document.getElementById('help')?.classList.contains('hidden')) this.ui.toggleHelp(false);
        else if (this.digMode) this.setDigMode(null);
        else if (this.placement) this.setPlacement(null);
        else if (this.panel) this.setPanel(null);
      } else if (k === 'h' || k === '?') {
        this.ui.toggleHelp();
      } else if (k === 'enter') {
        e.preventDefault();
        this.ui.focusChat();
      }
    });

    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.key.toLowerCase());
    });

    window.addEventListener('blur', () => {
      this.keys.clear();
      if (this.joined && (this.lastSent.x !== 0 || this.lastSent.y !== 0)) {
        this.lastSent = { x: 0, y: 0 };
        this.send({ t: 'move', dx: 0, dy: 0 });
      }
    });

    this.canvas.addEventListener('mousemove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      this.mouse = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      if (!this.joined) return;
      const tile = this.renderer.screenToTile(this.mouse.x, this.mouse.y);
      // A canopy belongs to its tree: hover the leaves and the tree lights up.
      // During build/dig the ground tile wins, so the ghost stays on the map.
      const tree = !this.placement && !this.digMode ? this.renderer.pickTree(this.mouse.x, this.mouse.y) : null;
      this.renderer.hover = tree ? { x: tree.x, y: tree.y } : tile;
      this.refreshGhost();
      this.updateTooltip();
    });

    this.canvas.addEventListener('mouseleave', () => {
      this.renderer.hover = null;
      this.renderer.ghost = null;
      this.tooltip.classList.add('hidden');
    });

    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    // A middle click must not start the browser's auto-scroll.
    this.canvas.addEventListener('mousedown', (e) => {
      if (e.button === 1) e.preventDefault();
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.joined) return;
      if (e.pointerType === 'touch') {
        e.preventDefault();
        this.touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch {
          /* some older browsers do not support capture */
        }
        if (this.touchPoints.size >= 2) {
          this.touchStart = null;
          const pts = [...this.touchPoints.values()];
          this.pinch = {
            dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
            zoom: this.renderer.camera.zoom,
          };
        } else {
          this.touchStart = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() };
        }
        return;
      }
      if (e.button === 1) {
        e.preventDefault();
        this.panning = { x: e.clientX, y: e.clientY };
        this.canvas.classList.add('panning');
        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch {
          /* capture is optional */
        }
        return;
      }
      if (e.button === 2) {
        this.gotoAt(e.clientX, e.clientY);
        return;
      }
      if (e.button !== 0) return;
      this.pointerAction(e.clientX, e.clientY);
    });

    const endPan = (): void => {
      if (!this.panning) return;
      this.panning = null;
      this.canvas.classList.remove('panning');
    };
    this.canvas.addEventListener('pointerup', endPan);
    this.canvas.addEventListener('pointercancel', endPan);
    window.addEventListener('blur', endPan);

    this.canvas.addEventListener('pointermove', (e) => {
      if (this.panning) {
        this.renderer.panBy(e.clientX - this.panning.x, e.clientY - this.panning.y);
        this.panning = { x: e.clientX, y: e.clientY };
        return;
      }
      if (e.pointerType !== 'touch') return;
      if (!this.touchPoints.has(e.pointerId)) return;
      this.touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.touchPoints.size >= 2 && this.pinch) {
        const pts = [...this.touchPoints.values()];
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        if (this.pinch.dist > 8) {
          const zoom = this.pinch.zoom * (dist / this.pinch.dist);
          this.renderer.camera.zoom = Math.max(0.7, Math.min(1.9, zoom));
        }
        e.preventDefault();
      }
    });

    const endTouch = (e: PointerEvent): void => {
      if (e.pointerType !== 'touch') return;
      const wasPinch = !!this.pinch;
      const start = this.touchStart;
      this.touchPoints.delete(e.pointerId);
      if (this.touchPoints.size < 2) this.pinch = null;
      this.touchStart = null;
      if (wasPinch) return;
      if (!start || start.id !== e.pointerId) return;
      const moved = Math.hypot(e.clientX - start.x, e.clientY - start.y);
      if (moved < 14 && performance.now() - start.t < 550) this.pointerAction(e.clientX, e.clientY);
    };
    this.canvas.addEventListener('pointerup', endTouch);
    this.canvas.addEventListener('pointercancel', (e) => {
      this.touchPoints.delete(e.pointerId);
      this.touchStart = null;
      this.pinch = null;
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.renderer.zoomBy(-e.deltaY * 0.0013);
      },
      { passive: false },
    );
  }

  private pointerAction(clientX: number, clientY: number): void {
    const tile = this.tileAtClient(clientX, clientY);
    if (this.placement) {
      if (tile) this.tryBuild(tile.x, tile.y);
      return;
    }
    if (this.digMode) {
      if (tile) this.tryTerrain(tile.x, tile.y);
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const tree = this.renderer.pickTree(clientX - rect.left, clientY - rect.top);
    const node = tree ?? (tile ? this.state.nodeAt(tile.x, tile.y) : undefined);
    if (node) {
      this.send({ t: 'gather', nodeId: node.id });
      return;
    }
    if (!tile) return;
    const st = this.state.structureAt(tile.x, tile.y);
    if (st) {
      this.tryOpen(st);
      return;
    }
    this.send({ t: 'goto', x: tile.x + 0.5, y: tile.y + 0.5 });
  }

  /** Dig or fill: close by, send the action; far away, walk there. */
  private tryTerrain(tx: number, ty: number): void {
    const you = this.state.you();
    if (!you) return;
    const tile = this.state.tiles[ty * this.state.w + tx];
    if (tile === TILE_WATER) {
      this.toast("You can't change the ground in the water.", 'bad');
      return;
    }
    if (Math.hypot(tx + 0.5 - you.x, ty + 0.5 - you.y) > DIG_RANGE) {
      this.toast('Get closer to the ground. Walking there — tap again.');
      this.send({ t: 'goto', x: tx + 0.5, y: ty + 0.5 });
      return;
    }
    const action = this.digMode === 'fill' ? 'fill' : this.digMode === 'plant' ? 'plant' : 'dig';
    this.send({ t: action, x: tx, y: ty });
  }

  private gotoAt(clientX: number, clientY: number): void {
    const tile = this.tileAtClient(clientX, clientY);
    if (tile) this.send({ t: 'goto', x: tile.x + 0.5, y: tile.y + 0.5 });
  }

  private tileAtClient(clientX: number, clientY: number): { x: number; y: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    const tile = this.renderer.screenToTile(clientX - rect.left, clientY - rect.top);
    if (tile.x < 0 || tile.y < 0 || tile.x >= this.state.w || tile.y >= this.state.h) return null;
    return tile;
  }

  private tryBuild(tx: number, ty: number): void {
    if (!this.placement) return;
    const def = buildDef(this.placement);
    if (!def) return;
    if (!this.canPlace(this.placement, tx, ty)) {
      this.toast(`You can't build ${def.name} there now.`, 'bad');
      return;
    }
    this.send({ t: 'build', kind: this.placement, x: tx, y: ty });
  }

  private tryOpen(st: StructureInfo): void {
    const you = this.state.you();
    if (!you) return;
    const cx = st.x + 0.5;
    const cy = st.y + 0.5;
    if (Math.hypot(cx - you.x, cy - you.y) > INTERACT_RANGE + 0.7) {
      const dx = you.x - cx;
      const dy = you.y - cy;
      const len = Math.hypot(dx, dy) || 1;
      this.send({ t: 'goto', x: cx + (dx / len) * 1.5, y: cy + (dy / len) * 1.5 });
      this.toast('Walking to the structure…');
      return;
    }
    this.setPanel({ kind: 'structure', sid: st.id });
  }

  private canPlace(kind: string, tx: number, ty: number): boolean {
    const def = buildDef(kind);
    const you = this.state.you();
    if (!def || !you) return false;
    if (def.requires && !def.requires.every((d) => this.state.hasTech(d))) return false;
    if (!Object.entries(def.cost).every(([id, n]) => (this.state.inv[id] ?? 0) >= n)) return false;
    if (Math.hypot(tx + 0.5 - you.x, ty + 0.5 - you.y) > BUILD_RANGE) return false;
    const tile = this.state.tiles[ty * this.state.w + tx];
    if (tile === undefined || tile === TILE_WATER) return false;
    if (this.state.structureAt(tx, ty)) return false;
    const node = this.state.nodeAt(tx, ty);
    if (node && !node.gone) return false;
    return true;
  }

  private refreshGhost(): void {
    if (!this.placement) {
      this.renderer.ghost = null;
      return;
    }
    const t = this.renderer.hover;
    if (!t) {
      this.renderer.ghost = null;
      return;
    }
    this.renderer.ghost = {
      kind: this.placement,
      x: t.x,
      y: t.y,
      valid: this.canPlace(this.placement, t.x, t.y),
    };
  }

  // ---------- tooltip ----------

  private updateTooltip(): void {
    const el = this.tooltip;
    const tile = this.renderer.hover;
    if (!tile || this.placement || this.digMode || this.ui.chatFocused()) {
      el.classList.add('hidden');
      return;
    }
    const node =
      this.renderer.pickTree(this.mouse.x, this.mouse.y) ?? this.state.nodeAt(tile.x, tile.y);
    const st = this.state.structureAt(tile.x, tile.y);
    if (!node && !st) {
      el.classList.add('hidden');
      return;
    }
    el.innerHTML = '';
    if (node) {
      const def = NODES[node.type];
      if (!def) {
        el.classList.add('hidden');
        return;
      }
      const tier = def.tool ? toolTier(this.state.inv, def.tool) : 0;
      const locked = !!def.tool && tier < def.tier;
      const title = document.createElement('div');
      title.className = 'tt-title';
      title.textContent = def.name;
      el.append(title);
      const sub = document.createElement('div');
      sub.className = locked ? 'tt-bad' : 'tt-sub';
      sub.textContent = node.gone
        ? node.regrowAt > 0
          ? `Grows back in ${Math.max(0, Math.ceil((node.regrowAt - Date.now()) / 1000))}s`
          : node.type === 'tree'
            ? 'Chopped down — plant a sapling'
            : 'Gone for good'
        : locked
          ? `Needs ${toolName(def.tool!, def.tier)}`
          : 'Click to gather';
      el.append(sub);
      const yields = document.createElement('div');
      yields.className = 'tt-good';
      yields.textContent = def.yields.map((y) => `+${y.count} ${itemName(y.item)}`).join(' · ');
      el.append(yields);
    } else if (st) {
      const def = buildDef(st.kind);
      const title = document.createElement('div');
      title.className = 'tt-title';
      title.textContent = def?.name ?? st.kind;
      el.append(title);
      const you = this.state.you();
      const far = you ? Math.hypot(st.x + 0.5 - you.x, st.y + 0.5 - you.y) > INTERACT_RANGE + 0.7 : false;
      const sub = document.createElement('div');
      sub.className = far ? 'tt-sub' : 'tt-good';
      sub.textContent = far ? 'Walk here to use it' : 'Click to open';
      el.append(sub);
      if (st.furnace) {
        const info = document.createElement('div');
        info.className = 'tt-sub';
        info.textContent =
          st.furnace.progress > 0
            ? 'Furnace lit, smelting.'
            : st.furnace.input && st.furnace.fuel
              ? 'Furnace ready to light.'
              : 'Furnace empty.';
        el.append(info);
      }
      if (st.items) {
        const total = Object.values(st.items).reduce((a, b) => a + b, 0);
        const info = document.createElement('div');
        info.className = 'tt-sub';
        info.textContent = `${total} items stored`;
        el.append(info);
      }
    }
    el.classList.remove('hidden');
    const maxX = window.innerWidth - 250;
    const maxY = window.innerHeight - 120;
    el.style.left = `${Math.min(maxX, this.mouse.x + 20)}px`;
    el.style.top = `${Math.min(maxY, this.mouse.y + 16)}px`;
  }

  // ---------- loop ----------

  private frameError = '';

  private loop = (): void => {
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    // A draw error cannot kill the loop: without rAF the game freezes.
    try {
      this.renderer.draw(dt);
      if (this.joined) {
        this.ui.sync(now);
        this.tickMove(now);
      }
    } catch (err) {
      const text = String((err as Error)?.message ?? err);
      if (text !== this.frameError) {
        this.frameError = text;
        console.error('failed to draw the frame', err);
      }
    }
    requestAnimationFrame(this.loop);
  };

  private tickMove(now: number): void {
    let x = 0;
    let y = 0;
    if (this.keys.has('w') || this.keys.has('arrowup')) y -= 1;
    if (this.keys.has('s') || this.keys.has('arrowdown')) y += 1;
    if (this.keys.has('a') || this.keys.has('arrowleft')) x -= 1;
    if (this.keys.has('d') || this.keys.has('arrowright')) x += 1;
    const len = Math.hypot(x, y);
    if (len > 0) {
      x /= len;
      y /= len;
      // Walking brings the view back to the character.
      if (this.renderer.detached) this.renderer.recenter();
      // The keys point at the screen, not at the map: W walks up the screen.
      const d = this.renderer.screenDir(x, y);
      x = d.x;
      y = d.y;
    }
    if (x === this.lastSent.x && y === this.lastSent.y) return;
    if (now - this.moveSentAt < 60) return;
    this.moveSentAt = now;
    this.lastSent = { x, y };
    this.send({ t: 'move', dx: x, dy: y });
  }
}

function toolName(kind: 'axe' | 'pickaxe', tier: number): string {
  return kind === 'axe'
    ? ['hands', 'hatchet', 'copper axe', 'bronze axe'][Math.min(3, tier)]
    : ['hands', 'stone pickaxe', 'copper pickaxe', 'bronze pickaxe'][Math.min(3, tier)];
}

// Start after the DOM is ready (the script is a module, run after the parse).
new Game();

