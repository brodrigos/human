import type { ChatMsg, ClientMsg, ServerMsg, TickMsg, WelcomeMsg } from '../shared/types.ts';

type Status = 'conectando' | 'conectado' | 'reconectando' | 'offline';

/** Tempo máximo sem nenhuma mensagem do servidor antes de jogar a conexão fora.
 *  O servidor manda 15 ticks por segundo, então 8 s de silêncio é conexão morta
 *  — mesmo que o navegador ainda diga que ela está aberta. */
const DEAD_AFTER_MS = 8000;

export class Net {
  private ws: WebSocket | null = null;
  private room = '';
  private name = '';
  private token = '';
  private wantOpen = false;
  private attempts = 0;
  private retryTimer: number | null = null;
  private watchdog: number | null = null;
  private lastMsg = 0;
  private watching = false;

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
    this.startWatch();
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
      this.lastMsg = performance.now();
      const join: ClientMsg = { t: 'join', room: this.room, name: this.name, token: this.token };
      ws.send(JSON.stringify(join));
    };

    ws.onmessage = (ev) => {
      this.lastMsg = performance.now();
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
      // Um socket já descartado (pelo vigia ou por uma reconexão) não pode
      // derrubar a conexão nova.
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.wantOpen) return;
      this.status('offline');
      this.scheduleRetry();
    };

    ws.onerror = () => {
      /* onclose cuida da reconexão */
    };
  }

  /** Reconecta na hora quando a aba volta do segundo plano. No iPhone o Safari
   *  congela a página e a conexão costuma morrer sem disparar `close`. */
  private onVisible = (): void => {
    if (document.visibilityState !== 'visible' || !this.wantOpen) return;
    if (this.ws?.readyState === WebSocket.OPEN && performance.now() - this.lastMsg < 3000) return;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const dead = this.ws;
    this.ws = null;
    try {
      dead?.close();
    } catch {
      /* socket já morto */
    }
    this.attempts = 0;
    this.open();
  };

  private startWatch(): void {
    if (this.watching) return;
    this.watching = true;
    document.addEventListener('visibilitychange', this.onVisible);
    this.watchdog = window.setInterval(() => {
      if (!this.wantOpen || this.ws?.readyState !== WebSocket.OPEN) return;
      if (performance.now() - this.lastMsg <= DEAD_AFTER_MS) return;
      // Nada chega há 8 s: fecha o socket morto e tenta de novo.
      const dead = this.ws;
      this.ws = null;
      try {
        dead.close();
      } catch {
        /* socket já morto */
      }
      this.status('offline');
      this.scheduleRetry();
    }, 2000);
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
    if (this.watchdog !== null) window.clearInterval(this.watchdog);
    this.watchdog = null;
    if (this.watching) document.removeEventListener('visibilitychange', this.onVisible);
    this.watching = false;
    this.ws?.close();
    this.ws = null;
  }
}
