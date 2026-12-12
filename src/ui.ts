/** HTML/CSS interface on top of the canvas. */
import {
  BUILDS,
  DISCOVERIES,
  ERAS,
  FUELS,
  ITEMS,
  NODES,
  RECIPES,
  SMELTS,
  buildDef,
  formatCost,
  itemName,
} from '../shared/data.ts';
import type { ClientMsg, StructureInfo } from '../shared/types.ts';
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
import { buildIcon, itemIcon } from './icons.ts';
import { dayHour, dayLight } from './daylight.ts';

export type PanelState = { kind: 'craft' } | { kind: 'build' } | { kind: 'structure'; sid: number };

export interface GameRef {
  state: ClientState;
  placement: string | null;
  digMode: 'dig' | 'fill' | 'plant' | null;
  panel: PanelState | null;
  send(msg: ClientMsg): void;
  setPlacement(kind: string | null): void;
  setDigMode(mode: 'dig' | 'fill' | 'plant' | null): void;
  toggleBoat(): void;
  /** Turns the view by 90° steps: 1 clockwise, -1 anti-clockwise. */
  rotateView(step?: number): void;
  /** View rotation in 90° steps (0..3). */
  viewRotation(): number;
  setPanel(panel: PanelState | null): void;
  toast(text: string, kind?: 'good' | 'bad' | 'info'): void;
}

const MINI_COLORS: Record<number, string> = {
  [TILE_WATER]: '#2f5a64',
  [TILE_SAND]: '#c3ac7e',
  [TILE_GRASS]: '#6b8746',
  [TILE_FOREST]: '#4b6638',
  [TILE_ROCK]: '#8f8b7e',
  [TILE_HILL]: '#7f8d52',
  [TILE_DESERT]: '#c8ab7a',
  [TILE_SNOW]: '#eef4f6',
};

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export class UI {
  private game: GameRef;
  private eraEl = document.getElementById('era') as HTMLElement;
  private eraDots = document.getElementById('era-dots') as HTMLElement;
  private objectiveEl = document.getElementById('objective-text') as HTMLElement;
  private roomEl = document.getElementById('room-id') as HTMLElement;
  private clockIcon = document.getElementById('clock-icon') as HTMLElement;
  private clockTime = document.getElementById('clock-time') as HTMLElement;
  private clockIconMini = document.getElementById('clock-icon-mini') as HTMLElement;
  private clockTimeMini = document.getElementById('clock-time-mini') as HTMLElement;
  private clockAt = 0;
  private connEl = document.getElementById('connection') as HTMLElement;
  private playersEl = document.getElementById('players-list') as HTMLElement;
  private hotbar = document.getElementById('hotbar') as HTMLElement;
  private panels = document.getElementById('panels') as HTMLElement;
  private toasts = document.getElementById('toasts') as HTMLElement;
  private chatLog = document.getElementById('chat-log') as HTMLElement;
  private chatInput = document.getElementById('chat-input') as HTMLInputElement;
  private minimap = document.getElementById('minimap') as HTMLCanvasElement;
  private buildHint = document.getElementById('build-hint') as HTMLElement;
  private buildHintText = document.getElementById('build-hint-text') as HTMLElement;
  private helpModal = document.getElementById('help') as HTMLElement;

  private hotbarSig = '<init>';
  private panelSig = '';
  private miniTerrain: HTMLCanvasElement | null = null;
  private miniTerrainKey = '';
  private lastMini = 0;
  private lastSync = 0;
  private furnaceRefs: { bar: HTMLElement; note: HTMLElement } | null = null;
  private chatCount = 0;

  constructor(game: GameRef) {
    this.game = game;
    this.copyButton();
    this.helpSetup();
    this.chatSetup();
    this.touchSetup();
    this.chatInput.addEventListener('blur', () => {
      this.chatInput.style.pointerEvents = 'auto';
    });
    // The clock is right before the first join, not only after it.
    this.updateClock(performance.now());
  }

  // ---------- fixed events ----------

  private copyButton(): void {
    const btn = document.getElementById('copy-link');
    btn?.addEventListener('click', () => {
      const url = `${location.origin}${location.pathname}?sala=${encodeURIComponent(this.game.state.roomId)}`;
      const done = (): void => this.toast('Invite link copied. Send it to your friends.', 'good');
      // A LAN address over http has no navigator.clipboard: copy from a hidden
      // field instead, and show the link in a prompt if even that fails.
      const oldWay = (): void => {
        const field = document.createElement('textarea');
        field.value = url;
        field.setAttribute('readonly', '');
        field.style.position = 'fixed';
        field.style.top = '-1000px';
        document.body.appendChild(field);
        field.select();
        let ok = false;
        try {
          ok = document.execCommand('copy');
        } catch {
          ok = false;
        }
        field.remove();
        if (ok) done();
        else window.prompt('Copy the invite link and send it to your friends:', url);
      };
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(url).then(done, oldWay);
      } else {
        oldWay();
      }
    });
  }

  private helpSetup(): void {
    document.getElementById('help-btn')?.addEventListener('click', () => this.toggleHelp());
    this.helpModal.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target === this.helpModal || target.hasAttribute('data-close')) this.toggleHelp(false);
    });
  }

  private chatSetup(): void {
    this.chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const text = this.chatInput.value.trim();
        if (text) this.game.send({ t: 'chat', text });
        this.chatInput.value = '';
        this.chatInput.blur();
        document.getElementById('app')?.classList.remove('chat-open');
      } else if (e.key === 'Escape') {
        this.chatInput.value = '';
        this.chatInput.blur();
        e.stopPropagation();
      }
    });
    this.chatInput.addEventListener('focus', () => {
      this.chatInput.style.pointerEvents = 'auto';
    });
  }

  private touchSetup(): void {
    document.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.act;
        if (act === 'craft') this.game.setPanel(this.game.panel?.kind === 'craft' ? null : { kind: 'craft' });
        else if (act === 'build') this.game.setPanel(this.game.panel?.kind === 'build' ? null : { kind: 'build' });
        else if (act === 'dig') this.game.setDigMode('dig');
        else if (act === 'fill') this.game.setDigMode('fill');
        else if (act === 'plant') this.game.setDigMode('plant');
        else if (act === 'boat') this.game.toggleBoat();
        else if (act === 'rotate') this.game.rotateView();
        else if (act === 'rotate-cw') this.game.rotateView(1);
        else if (act === 'rotate-ccw') this.game.rotateView(-1);
        else if (act === 'chat') {
          const app = document.getElementById('app');
          const open = app?.classList.toggle('chat-open');
          if (open) window.setTimeout(() => this.chatInput.focus(), 40);
        } else if (act === 'help') this.toggleHelp();
      });
    });
    document.getElementById('build-cancel')?.addEventListener('click', () => {
      this.game.setPlacement(null);
      this.game.setDigMode(null);
    });
  }

  toggleHelp(force?: boolean): void {
    const hidden = this.helpModal.classList.contains('hidden');
    const show = force ?? hidden;
    this.helpModal.classList.toggle('hidden', !show);
  }

  focusChat(): void {
    document.getElementById('app')?.classList.add('chat-open');
    this.chatInput.focus();
  }

  chatFocused(): boolean {
    return document.activeElement === this.chatInput;
  }

  // ---------- state ----------

  setConnection(status: string): void {
    this.connEl.textContent = status;
    this.connEl.classList.toggle('ok', status === 'connected');
    this.connEl.classList.toggle('bad', status === 'offline' || status === 'reconnecting');
  }

  applyPlacement(): void {
    const kind = this.game.placement;
    const def = kind ? buildDef(kind) : undefined;
    const dig = this.game.digMode;
    this.buildHint.classList.toggle('hidden', !def && !dig);
    if (def) this.buildHintText.textContent = `Placing ${def.name} — click the map`;
    else if (dig === 'dig') this.buildHintText.textContent = 'Digging — tap the ground near you';
    else if (dig === 'fill') this.buildHintText.textContent = 'Filling — tap a hole to fill it, or open ground to place a dirt block (1 soil per layer, max 2)';
    else if (dig === 'plant') this.buildHintText.textContent = 'Planting — tap open ground (1 sapling per tree)';
  }

  toast(text: string, kind: 'good' | 'bad' | 'info' = 'info'): void {
    const el = h('div', `toast ${kind}`, text);
    this.toasts.append(el);
    window.setTimeout(() => {
      el.style.transition = 'opacity 300ms';
      el.style.opacity = '0';
      window.setTimeout(() => el.remove(), 320);
    }, 3600);
  }

  chat(from: string, color: string, text: string, sys = false): void {
    const row = h('div', `msg${sys ? ' sys' : ''}`);
    if (sys) {
      row.textContent = text;
    } else {
      const b = h('b', undefined, `${from}: `);
      b.style.color = color;
      row.append(b, document.createTextNode(text));
    }
    this.chatLog.append(row);
    while (this.chatLog.children.length > 26) this.chatLog.firstElementChild?.remove();
    this.chatCount++;
  }

  /** Called often (but not on every frame). */
  sync(now: number): void {
    if (now - this.lastSync < 120) return;
    this.lastSync = now;
    const s = this.game.state;
    if (!s.w) return;

    this.eraEl.textContent = ERAS[s.era] ?? '—';
    this.objectiveEl.textContent = s.objective;
    this.roomEl.textContent = s.roomId;

    this.updateClock(now);

    if (this.eraDots.childElementCount !== 5) {
      this.eraDots.innerHTML = '';
      for (let i = 0; i < 5; i++) this.eraDots.append(h('i'));
    }
    for (let i = 0; i < this.eraDots.childElementCount; i++) {
      this.eraDots.children[i].classList.toggle('on', i <= s.era);
    }

    this.renderPlayers();
    this.renderHotbar();

    if (now - this.lastMini > 260) {
      this.lastMini = now;
      this.drawMinimap();
    }

    if (this.game.panel) {
      const sig = this.panelSignature(s);
      if (sig !== this.panelSig) {
        this.panelSig = sig;
        this.renderPanel();
      } else if (this.game.panel.kind === 'structure') {
        this.updateFurnaceLive();
      }
    } else if (this.panelSig) {
      this.panelSig = '';
      this.panels.innerHTML = '';
      this.furnaceRefs = null;
    }
  }

  /** Clock of the world: the sun or the moon, and the hour. */
  private updateClock(now: number): void {
    if (now - this.clockAt < 500) return;
    this.clockAt = now;
    const hour = dayHour();
    const hh = Math.floor(hour);
    const mm = Math.floor((hour - hh) * 60);
    const text = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    const night = dayLight().night > 0.5;
    const icon = night ? '☾' : '☀';
    this.clockTime.textContent = text;
    this.clockTimeMini.textContent = text;
    this.clockIcon.textContent = icon;
    this.clockIconMini.textContent = icon;
    this.clockIcon.classList.toggle('moon', night);
    this.clockIconMini.classList.toggle('moon', night);
  }

  private renderPlayers(): void {
    const s = this.game.state;
    this.playersEl.innerHTML = '';
    for (const p of s.players.values()) {
      const span = h('span');
      const dot = h('i');
      dot.style.background = p.color;
      span.append(dot, document.createTextNode(p.id === s.youId ? `${p.name} (you)` : p.name));
      this.playersEl.append(span);
    }
    if (!s.players.size) this.playersEl.append(h('span', undefined, 'here alone'));
  }

  private renderHotbar(): void {
    const s = this.game.state;
    const entries = Object.entries(s.inv).filter(([, n]) => n > 0);
    entries.sort((a, b) => {
      const da = ITEMS[a[0]];
      const db = ITEMS[b[0]];
      const ta = da?.tool ? 0 : 1;
      const tb = db?.tool ? 0 : 1;
      if (ta !== tb) return ta - tb;
      return (da?.name ?? a[0]).localeCompare(db?.name ?? b[0]);
    });
    const sig = entries.map(([id, n]) => `${id}:${n}`).join('|');
    if (sig === this.hotbarSig) return;
    this.hotbarSig = sig;
    this.hotbar.innerHTML = '';
    if (!entries.length) {
      this.hotbar.append(h('span', 'slot-hint', 'Empty hands — click sticks or stone to start.'));
      return;
    }
    for (const [id, n] of entries) {
      const slot = h('div', 'slot');
      slot.title = `${itemName(id)} ×${n}`;
      slot.append(itemIcon(id, 30));
      slot.append(h('span', 'count', String(n)));
      this.hotbar.append(slot);
    }
  }

  // ---------- minimap ----------

  /** Draws the minimap right away, without waiting for the next sync. */
  redrawMinimap(): void {
    this.lastMini = performance.now();
    this.drawMinimap();
  }

  private drawMinimap(): void {
    const s = this.game.state;
    const g = this.minimap.getContext('2d');
    if (!g || !s.w) return;
    const size = this.minimap.width;
    const key = `${s.seed}:${size}:${s.w}x${s.h}:relief`;
    if (this.miniTerrainKey !== key) {
      const off = document.createElement('canvas');
      off.width = s.w;
      off.height = s.h;
      const og = off.getContext('2d');
      if (og) {
        for (let y = 0; y < s.h; y++) {
          for (let x = 0; x < s.w; x++) {
            const t = s.tiles[y * s.w + x];
            og.fillStyle = MINI_COLORS[t] ?? '#555';
            og.fillRect(x, y, 1, 1);
            // Light relief shading: hills stay readable on the minimap.
            if (t !== TILE_WATER && s.heights.length) {
              const e = s.heights[y * s.w + x] ?? 0;
              const shade = Math.round((e - 0.45) * 120);
              if (shade !== 0) {
                og.fillStyle = shade > 0 ? `rgba(255,248,220,${(shade / 260).toFixed(3)})` : `rgba(10,14,8,${(-shade / 220).toFixed(3)})`;
                og.fillRect(x, y, 1, 1);
              }
            }
          }
        }
      }
      this.miniTerrain = off;
      this.miniTerrainKey = key;
    }
    g.imageSmoothingEnabled = false;
    g.clearRect(0, 0, size, size);
    // The minimap turns with the map view, so its north matches the screen.
    const rot = this.game.viewRotation() & 3;
    const kx = size / s.w;
    const ky = size / s.h;
    // Marks are drawn in the square centered on (0, 0), then turned as a whole.
    const mx = (x: number): number => x * kx - size / 2;
    const my = (y: number): number => y * ky - size / 2;
    g.save();
    g.translate(size / 2, size / 2);
    g.rotate((rot * Math.PI) / 2);
    if (this.miniTerrain) g.drawImage(this.miniTerrain, -size / 2, -size / 2, size, size);
    for (const st of s.structures.values()) {
      g.fillStyle = st.kind === 'furnace' || st.kind === 'campfire' ? '#f0c368' : '#e6ddc8';
      g.fillRect(mx(st.x) - 1, my(st.y) - 1, Math.max(2, kx), Math.max(2, ky));
    }
    for (const p of s.players.values()) {
      g.beginPath();
      g.arc(mx(p.x + 0.5), my(p.y + 0.5), p.id === s.youId ? 3.4 : 2.6, 0, Math.PI * 2);
      g.fillStyle = p.color;
      g.fill();
      g.strokeStyle = 'rgba(0,0,0,0.6)';
      g.lineWidth = 1;
      g.stroke();
    }
    g.restore();
  }

  // ---------- panels ----------

  private panelSignature(s: ClientState): string {
    const p = this.game.panel;
    if (!p) return '';
    if (p.kind === 'craft') return `craft|${JSON.stringify(s.inv)}|${s.tech.join(',')}`;
    if (p.kind === 'build') return `build|${JSON.stringify(s.inv)}|${s.tech.join(',')}`;
    const st = s.structures.get(p.sid);
    if (!st) return 'struct|missing';
    const f = st.furnace;
    const furnace = f
      ? `${f.input}:${f.inputN}:${f.fuel}:${f.fuelN}:${f.out}:${f.outN}`
      : '';
    return `struct|${st.id}:${st.kind}:${st.x}:${st.y}|${furnace}|${JSON.stringify(st.items ?? {})}|${JSON.stringify(s.inv)}|${this.near(s, st) ? 1 : 0}`;
  }

  private near(s: ClientState, st?: StructureInfo): boolean {
    const you = s.you();
    if (!st || !you) return false;
    return Math.hypot(st.x + 0.5 - you.x, st.y + 0.5 - you.y) <= 3.2;
  }

  renderPanel(): void {
    this.panels.innerHTML = '';
    this.furnaceRefs = null;
    const p = this.game.panel;
    if (!p) return;
    if (p.kind === 'craft') this.panels.append(this.buildCraftPanel());
    else if (p.kind === 'build') this.panels.append(this.buildBuildPanel());
    else {
      const panel = this.buildStructurePanel(p.sid);
      if (panel) this.panels.append(panel);
    }
    this.panelSig = this.panelSignature(this.game.state);
  }

  resetChat(): void {
    this.chatLog.innerHTML = '';
    this.chatCount = 0;
  }

  private shell(title: string, sub: string, cls: string): { root: HTMLElement; body: HTMLElement } {
    const root = h('section', `panel ${cls}`);
    const header = h('header');
    const left = h('div');
    left.append(h('h2', undefined, title), h('p', 'sub', sub));
    const close = h('button', 'close', '×');
    close.type = 'button';
    close.title = 'Close (Esc)';
    close.addEventListener('click', () => this.game.setPanel(null));
    header.append(left, close);
    const body = h('div', 'panel-body');
    root.append(header, body);
    return { root, body };
  }

  private costRow(cost: Record<string, number>): HTMLElement {
    const wrap = h('div', 'cost');
    const inv = this.game.state.inv;
    for (const [id, n] of Object.entries(cost)) {
      const have = inv[id] ?? 0;
      const chip = h('span', have >= n ? 'ok' : 'missing');
      chip.append(itemIcon(id, 15), document.createTextNode(` ${n} ${itemName(id)}`));
      if (have < n) chip.title = `You have ${have}`;
      wrap.append(chip);
    }
    return wrap;
  }

  private buildCraftPanel(): HTMLElement {
    const s = this.game.state;
    const you = s.you();
    const { root, body } = this.shell('Crafting', 'Everything the colony knows how to make.', 'centered');
    const nearStation = (kind: string): boolean => {
      if (!you) return false;
      for (const st of s.structures.values()) {
        if (st.kind === kind && Math.hypot(st.x + 0.5 - you.x, st.y + 0.5 - you.y) <= 3.2) return true;
      }
      return false;
    };
    const ready: HTMLElement[] = [];
    const upcoming: HTMLElement[] = [];
    const locked: HTMLElement[] = [];
    for (const r of RECIPES) {
      const requiresOk = !r.requires || r.requires.every((d) => s.tech.includes(d));
      const stationOk = !r.station || nearStation(r.station);
      const canPay = Object.entries(r.cost).every(([id, n]) => (s.inv[id] ?? 0) >= n);
      const available = requiresOk && stationOk && canPay;
      const row = h('div', `row${requiresOk ? (available ? ' available' : '') : ' locked'}`);
      const iconWrap = h('div', 'row-icon');
      iconWrap.append(itemIcon(r.out.item, 26));
      const main = h('div', 'row-main');
      const title = h('div', 'row-title');
      title.append(document.createTextNode(`${r.out.count > 1 ? `${r.out.count}× ` : ''}${itemName(r.out.item)}`));
      if (r.station) title.append(h('span', 'tag station', stationLabel(r.station)));
      main.append(title);
      if (r.note) main.append(h('div', 'row-note', r.note));
      else main.append(h('div', 'row-note', formatCost(r.cost)));
      if (requiresOk) main.append(this.costRow(r.cost));
      if (!requiresOk) {
        main.append(h('div', 'row-note', `Requires: ${r.requires!.map((d) => DISCOVERIES[d]?.name ?? d).join(', ')}`));
      } else if (r.station && !stationOk) {
        main.append(h('div', 'row-note', `Stand near a ${stationLabel(r.station)}.`));
      } else if (!canPay) {
        main.append(h('div', 'row-note', 'Missing materials.'));
      }
      row.append(iconWrap, main);
      if (available) {
        row.addEventListener('click', () => this.game.send({ t: 'craft', recipe: r.id }));
        ready.push(row);
      } else if (requiresOk) {
        upcoming.push(row);
      } else {
        locked.push(row);
      }
    }
    const addSection = (label: string, rows: HTMLElement[]): void => {
      if (!rows.length) return;
      body.append(h('div', 'section-label', label));
      for (const r of rows) body.append(r);
    };
    addSection('Available', ready);
    addSection('Almost ready', upcoming);
    addSection('Not discovered yet', locked);
    return root;
  }

  private buildBuildPanel(): HTMLElement {
    const s = this.game.state;
    const { root, body } = this.shell('Build', 'Pick a piece and click the map.', 'centered');

    // Terrain first: digging is how you find ore that is not on the
    // surface. It lives here because it is also a "piece" choice on the map.
    const soil = s.inv.soil ?? 0;
    const saplings = s.inv.sapling ?? 0;
    body.append(h('div', 'section-label', 'Terrain'));
    body.append(
      h(
        'div',
        'row-note',
        'Cutting a tree gives wood and 3 saplings. It does not grow back: plant a sapling to grow another. Stone and ore do not come back either. Digging lowers the ground. Filling raises it: a hole goes back up, and the grass gets a pile of dirt.',
      ),
    );
    const terrain = h('div', 'btn-grid');
    const digBtn = h('button', 'chip-btn', '⛏ Dig ground');
    digBtn.type = 'button';
    digBtn.title = 'Dig (E)';
    digBtn.addEventListener('click', () => {
      this.game.setPanel(null);
      this.game.setDigMode('dig');
    });
    const fillBtn = h('button', 'chip-btn', `Fill (${soil} soil)`);
    fillBtn.type = 'button';
    fillBtn.title = 'Fill (R)';
    fillBtn.addEventListener('click', () => {
      this.game.setPanel(null);
      this.game.setDigMode('fill');
    });
    const plantBtn = h('button', 'chip-btn', `🌱 Plant (${saplings})`);
    plantBtn.type = 'button';
    plantBtn.title = 'Plant sapling (P)';
    plantBtn.addEventListener('click', () => {
      this.game.setPanel(null);
      this.game.setDigMode('plant');
    });
    terrain.append(digBtn, fillBtn, plantBtn);
    body.append(terrain);
    body.append(h('div', 'section-label', 'Buildings'));

    const rows: HTMLElement[] = [];
    for (const b of BUILDS) {
      const requiresOk = !b.requires || b.requires.every((d) => s.tech.includes(d));
      const canPay = Object.entries(b.cost).every(([id, n]) => (s.inv[id] ?? 0) >= n);
      const row = h('div', `row${requiresOk ? ' available' : ' locked'}`);
      const iconWrap = h('div', 'row-icon');
      iconWrap.append(buildIcon(b.id, 26));
      const main = h('div', 'row-main');
      main.append(h('div', 'row-title', b.name));
      main.append(h('div', 'row-note', b.desc));
      if (requiresOk) main.append(this.costRow(b.cost));
      else main.append(h('div', 'row-note', `Requires: ${b.requires!.map((d) => DISCOVERIES[d]?.name ?? d).join(', ')}`));
      if (requiresOk && !canPay) main.append(h('div', 'row-note', 'Missing materials for this piece.'));
      row.append(iconWrap, main);
      if (requiresOk) {
        row.addEventListener('click', () => {
          this.game.setPlacement(b.id);
          this.game.setPanel(null);
        });
      }
      rows.push(row);
    }
    for (const r of rows) body.append(r);
    return root;
  }

  private buildStructurePanel(sid: number): HTMLElement | null {
    const s = this.game.state;
    const st = s.structures.get(sid);
    if (!st) return null;
    const def = buildDef(st.kind);
    if (!def) return null;
    const near = this.near(s, st);
    const { root, body } = this.shell(def.name, near ? 'Shared by the colony.' : 'Get closer to use it.', 'side-panel');
    body.append(h('div', 'row-note', def.desc));
    if (!near) {
      body.append(h('p', 'empty-note', 'You are too far away. Walk here to use it.'));
      return root;
    }

    if (st.furnace) {
      const f = st.furnace;
      const grid = h('div', 'furnace-grid');
      const input = h('div', 'furnace-slot');
      const inBox = h('div', 'box');
      if (f.input) {
        inBox.append(itemIcon(f.input, 38));
        inBox.append(h('span', 'n', String(f.inputN)));
      }
      input.append(inBox, h('small', undefined, f.input ? itemName(f.input) : 'ore'));
      const arrow = h('div', 'furnace-arrow');
      arrow.append(h('div', 'flame', f.input && f.fuel ? '🔥' : '·'));
      const bar = h('div', 'progress');
      const fill = h('i');
      bar.append(fill);
      const note = h('div', 'row-note', f.input && f.fuel ? 'Smelting…' : 'No batch');
      arrow.append(bar, note);
      const out = h('div', 'furnace-slot');
      const outBox = h('div', 'box');
      if (f.out) {
        outBox.append(itemIcon(f.out, 38));
        outBox.append(h('span', 'n', String(f.outN)));
      }
      out.append(outBox, h('small', undefined, f.out ? itemName(f.out) : 'output'));
      grid.append(input, arrow, out);
      body.append(grid);
      this.furnaceRefs = { bar: fill, note };

      const loadable = Object.keys(s.inv).filter((id) => (SMELTS[id] || FUELS.has(id)) && (s.inv[id] ?? 0) > 0);
      body.append(h('div', 'section-label', 'Put in the furnace'));
      if (!loadable.length) {
        body.append(h('p', 'empty-note', 'You have no ore or fuel. Coal comes from dark veins or the campfire.'));
      }
      const grid2 = h('div', 'btn-grid');
      for (const id of loadable) {
        const btn = h('button', 'chip-btn');
        btn.type = 'button';
        btn.append(itemIcon(id, 18), document.createTextNode(` ${itemName(id)} (${s.inv[id]})`));
        btn.addEventListener('click', () => this.game.send({ t: 'furnace', sid, op: 'load', item: id }));
        grid2.append(btn);
      }
      if (loadable.length) body.append(grid2);
      if (f.out && f.outN > 0) {
        const take = h('button', 'primary-btn', `Take ${f.outN} ${itemName(f.out)}`);
        take.style.marginTop = '12px';
        take.addEventListener('click', () => this.game.send({ t: 'furnace', sid, op: 'take' }));
        body.append(take);
      }
    }

    if (st.items) {
      const mine = Object.entries(s.inv).filter(([, n]) => n > 0);
      body.append(h('div', 'section-label', 'Your inventory — click to store'));
      if (!mine.length) body.append(h('p', 'empty-note', 'Your hands are empty.'));
      else {
        const grid = h('div', 'inv-grid');
        for (const [id, n] of mine) {
          const item = h('div', 'inv-item');
          item.append(itemIcon(id, 24), h('span', undefined, itemName(id)), h('span', 'n', String(n)));
          item.style.cursor = 'pointer';
          item.title = 'Store 1';
          item.addEventListener('click', () => this.game.send({ t: 'chest', sid, op: 'deposit', item: id }));
          grid.append(item);
        }
        body.append(grid);
      }
      const stored = Object.entries(st.items).filter(([, n]) => n > 0);
      body.append(h('div', 'section-label', 'In the chest — click to take'));
      if (!stored.length) body.append(h('p', 'empty-note', 'The chest is empty.'));
      else {
        const grid = h('div', 'inv-grid');
        for (const [id, n] of stored) {
          const item = h('div', 'inv-item');
          item.append(itemIcon(id, 24), h('span', undefined, itemName(id)), h('span', 'n', String(n)));
          item.style.cursor = 'pointer';
          item.title = 'Take 1';
          item.addEventListener('click', () => this.game.send({ t: 'chest', sid, op: 'withdraw', item: id }));
          grid.append(item);
        }
        body.append(grid);
      }
    }

    if (def.station && !st.furnace) {
      body.append(h('p', 'empty-note', 'Stand near this station to craft recipes that need it.'));
    }

    const demolish = h('button', 'chip-btn', 'Demolish (returns half)');
    demolish.style.marginTop = '16px';
    demolish.addEventListener('click', () => this.game.send({ t: 'demolish', sid }));
    body.append(demolish);
    return root;
  }

  private updateFurnaceLive(): void {
    const p = this.game.panel;
    if (!p || p.kind !== 'structure' || !this.furnaceRefs) return;
    const st = this.game.state.structures.get(p.sid);
    if (!st?.furnace) return;
    const f = st.furnace;
    const pct = Math.max(0, Math.min(100, f.progress * 100));
    this.furnaceRefs.bar.style.width = `${pct.toFixed(1)}%`;
    this.furnaceRefs.note.textContent =
      f.input && f.fuel ? (f.progress > 0 ? 'Smelting…' : 'Lighting…') : 'No batch';
  }

  // ---------- helpers used by the game ----------

  nodeHint(nodeType: string, tier: number): { label: string; locked: boolean; detail: string } {
    const def = NODES[nodeType];
    if (!def) return { label: nodeType, locked: false, detail: '' };
    const locked = !!def.tool && tier < def.tier;
    const detail = def.tool
      ? locked
        ? `Needs ${toolLabelFor(def.tool, def.tier)}`
        : `Gathers with ${toolLabelFor(def.tool, Math.max(tier, def.tier))}`
      : 'Gathers with your hands';
    return { label: def.name, locked, detail };
  }

}


function stationLabel(station: string): string {
  if (station === 'workbench') return 'workbench';
  if (station === 'campfire') return 'campfire';
  if (station === 'furnace') return 'furnace';
  return station;
}

function toolLabelFor(kind: 'axe' | 'pickaxe', tier: number): string {
  const names =
    kind === 'axe'
      ? ['hands', 'hatchet', 'copper axe', 'bronze axe']
      : ['hands', 'stone pickaxe', 'copper pickaxe', 'bronze pickaxe'];
  return names[Math.min(tier, names.length - 1)];
}

