import type { ChatMsg, ClientMsg, ServerMsg, TickMsg, WelcomeMsg } from '../shared/types.ts';

type Status = 'conectando' | 'conectado' | 'reconectando' | 'offline';

export class Net {
  private ws: WebSocket | null = null;
  private room = '';
  private name = '';
  private token = '';
  private wantOpen = false;
  private attempts = 0;
  private retryTimer: number | null = null;

  onWelcome: ((m: WelcomeMsg) => void) | null = null;
  onTick: ((m: TickMsg) => void) | null = null;
  onChat: ((m: ChatMsg) => void) | null = null;
  onToast: ((text: string, kind?: string) => void) | null = null;
  onStatus: ((s: Status) => void) | null = null;

  connect(room: string, name: string, token: string): void {
    this.room = room;
    this.name = name;
    this.token = token;
    this.wantOpen = true;
    this.attempts = 0;
    this.open();
  }

  private status(s: Status): void {
    this.onStatus?.(s);
  }

  private open(): void {
    if (!this.wantOpen) return;
    this.status(this.attempts === 0 ? 'conectando' : 'reconectando');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${proto}://${location.host}/ws`);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.attempts = 0;
      const join: ClientMsg = { t: 'join', room: this.room, name: this.name, token: this.token };
      ws.send(JSON.stringify(join));
    };

    ws.onmessage = (ev) => {
      let msg: ServerMsg;
      try {
        msg = JSON.parse(String(ev.data)) as ServerMsg;
      } catch {
        return;
      }
      if (msg.t === 'welcome') {
        this.status('conectado');
        this.onWelcome?.(msg);
      } else if (msg.t === 'tick') {
        this.onTick?.(msg);
      } else if (msg.t === 'chat') {
        this.onChat?.({ id: 0, from: msg.from, color: msg.color, text: msg.text, ts: msg.ts });
      } else if (msg.t === 'toast') {
        this.onToast?.(msg.text, msg.kind);
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (!this.wantOpen) return;
      this.status('offline');
      this.scheduleRetry();
    };

    ws.onerror = () => {
      /* onclose cuida da reconexão */
    };
  }

  private scheduleRetry(): void {
    if (!this.wantOpen || this.retryTimer !== null) return;
    this.attempts++;
    const delay = Math.min(5000, 900 + this.attempts * 700);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  send(msg: ClientMsg): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  close(): void {
    this.wantOpen = false;
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.ws?.close();
    this.ws = null;
  }
}
