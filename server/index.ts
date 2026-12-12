/** Server: HTTP for the built client + authoritative WebSocket. */
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { TICK_MS, TOKEN_RE } from '../shared/constants.ts';
import type { ClientMsg } from '../shared/types.ts';
import { Room, clampName, cleanRoom } from './sim.ts';

const PORT = Number(process.env.PORT ?? 3001);
const DIST = resolve(process.cwd(), 'dist');
const rooms = new Map<string, Room>();
const conns = new Map<WebSocket, { room: Room; playerId: string }>();

function getRoom(id: string): Room {
  const key = cleanRoom(id) || 'colonia';
  let room = rooms.get(key);
  if (!room) {
    room = new Room(key);
    rooms.set(key, room);
    console.log(`room created: ${key} (seed ${room.seed})`);
  }
  return room;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: [...rooms.keys()] }));
    return;
  }
  if (!existsSync(join(DIST, 'index.html'))) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Client not built. Run "npm run dev" (Vite on port 3000) or "npm run build".');
    return;
  }
  let file = join(DIST, decodeURIComponent(url.pathname));
  if (!file.startsWith(DIST)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) file = join(DIST, 'index.html');
  try {
    const body = readFileSync(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(500);
    res.end('error');
  }
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws: WebSocket) => {
  alive.add(ws);
  ws.on('pong', () => alive.add(ws));

  ws.on('message', (raw) => {
    let msg: ClientMsg;
    try {
      msg = JSON.parse(String(raw)) as ClientMsg;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.t === 'join') {
      const room = getRoom(String(msg.room ?? 'colonia'));
      const asked = String(msg.token ?? '');
      const token = TOKEN_RE.test(asked) ? asked : `guest-${Math.random().toString(36).slice(2, 12)}`;
      if (token !== asked) console.warn(`[join] bad token from ${String(msg.name ?? '?')}: ${token}`);
      const player = room.addPlayer(token, clampName(msg.name), ws);
      conns.set(ws, { room, playerId: player.id });
      ws.send(JSON.stringify(room.welcomeFor(player)));
      return;
    }

    const ctx = conns.get(ws);
    if (!ctx) return;
    const player = ctx.room.players.get(ctx.playerId);
    if (!player) return;
    ctx.room.handle(player, msg);
  });

  ws.on('close', () => {
    const ctx = conns.get(ws);
    if (ctx) ctx.room.removeSocket(ws);
    conns.delete(ws);
  });

  ws.on('error', () => {
    const ctx = conns.get(ws);
    if (ctx) ctx.room.removeSocket(ws);
    conns.delete(ws);
  });
});

/** Connections that answered the last ping. iPhone Safari sometimes leaves the
 *  socket open on the server with nobody on the other side; without this the
 *  room collects ghost players. */
const alive = new WeakSet<WebSocket>();
setInterval(() => {
  for (const ws of wss.clients) {
    if (!alive.has(ws)) {
      ws.terminate();
      continue;
    }
    alive.delete(ws);
    ws.ping();
  }
}, 30_000);

let last = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.15, (now - last) / 1000);
  last = now;
  for (const room of rooms.values()) {
    room.tick(dt);
    room.broadcastTick();
  }
}, TICK_MS);

function shutdown(): void {
  for (const room of rooms.values()) room.save();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`human live at http://0.0.0.0:${PORT} (ws /ws)`);
});
