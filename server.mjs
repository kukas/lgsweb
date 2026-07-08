// Local HTTP server exposing UVC camera controls to a browser app.
// Designed to be reachable from both http://localhost:47808/ (when serving the
// page itself) and from a static GitHub-Pages-hosted page (CORS + Private
// Network Access).

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { UvcCamera, CONTROLS } from './uvc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 47808;
const WEB_ROOT = path.join(__dirname, 'web');
const YUY2_SOURCE = path.join(__dirname, 'scripts', 'yuy2-stream.swift');
const YUY2_BIN = path.join(__dirname, 'scripts', 'yuy2-stream');

const cam = new UvcCamera();

class Yuy2Streamer {
  constructor() {
    this.clients = new Set();
    this.child = null;
    this.buffer = Buffer.alloc(0);
    this.buildPromise = null;
    this.lastMeta = null;
    this.lastError = null;
  }

  status() {
    return {
      available: process.platform === 'darwin',
      platform: process.platform,
      running: !!this.child,
      clients: this.clients.size,
      meta: this.lastMeta,
      error: this.lastError,
    };
  }

  async addClient(socket) {
    this.clients.add(socket);
    socket.on('close', () => this.removeClient(socket));
    socket.on('error', () => this.removeClient(socket));
    socket.on('data', () => {});
    try {
      await this.start();
      this.sendText(socket, JSON.stringify({ type: 'status', ...this.status() }));
    } catch (e) {
      this.lastError = e.message;
      this.sendText(socket, JSON.stringify({ type: 'error', error: e.message }));
      socket.end();
    }
  }

  removeClient(socket) {
    this.clients.delete(socket);
    if (this.clients.size === 0) this.stop();
  }

  async start() {
    if (this.child) return;
    if (process.platform !== 'darwin') {
      throw new Error('Native YUY2 capture is currently implemented for macOS/AVFoundation only.');
    }
    await this.ensureBuilt();
    this.buffer = Buffer.alloc(0);
    this.lastError = null;
    this.child = spawn(YUY2_BIN, ['--device', process.env.YUY2_CAMERA || 'USB-ZH', '--fps', '5'], {
      cwd: __dirname,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', chunk => this.consume(chunk));
    this.child.stderr.on('data', chunk => {
      const msg = chunk.toString('utf8').trim();
      if (msg) console.error(`[yuy2] ${msg}`);
    });
    this.child.on('exit', (code, signal) => {
      this.child = null;
      if (code !== 0 && this.clients.size) {
        this.lastError = `YUY2 helper exited${signal ? ` with ${signal}` : ` with code ${code}`}`;
        this.broadcastText(JSON.stringify({ type: 'error', error: this.lastError }));
      }
    });
  }

  stop() {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    child.kill('SIGTERM');
  }

  async ensureBuilt() {
    if (this.buildPromise) return this.buildPromise;
    this.buildPromise = (async () => {
      const [src, bin] = await Promise.all([
        fs.stat(YUY2_SOURCE),
        fs.stat(YUY2_BIN).catch(() => null),
      ]);
      if (bin && bin.mtimeMs >= src.mtimeMs) return;
      await new Promise((resolve, reject) => {
        const p = spawn('swiftc', [YUY2_SOURCE, '-O', '-o', YUY2_BIN], {
          cwd: __dirname,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let err = '';
        p.stderr.on('data', chunk => { err += chunk.toString('utf8'); });
        p.on('exit', code => {
          if (code === 0) resolve();
          else reject(new Error(`swiftc failed: ${err.trim() || `exit ${code}`}`));
        });
      });
    })();
    try { await this.buildPromise; }
    finally { this.buildPromise = null; }
  }

  consume(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl < 0) return;
      const line = this.buffer.subarray(0, nl).toString('utf8');
      if (!line.startsWith('FRAME ')) {
        this.buffer = this.buffer.subarray(nl + 1);
        continue;
      }
      let meta;
      try { meta = JSON.parse(line.slice(6)); }
      catch {
        this.buffer = this.buffer.subarray(nl + 1);
        continue;
      }
      const dataLength = meta.dataLength | 0;
      const frameEnd = nl + 1 + dataLength;
      if (this.buffer.length < frameEnd) return;
      const payload = this.buffer.subarray(nl + 1, frameEnd);
      this.buffer = this.buffer.subarray(frameEnd);
      this.lastMeta = meta;
      this.broadcastFrame(meta, payload);
    }
  }

  broadcastFrame(meta, payload) {
    const header = Buffer.alloc(32);
    header.write('YUY2', 0, 4, 'ascii');
    header.writeUInt32LE(meta.width >>> 0, 4);
    header.writeUInt32LE(meta.height >>> 0, 8);
    header.writeUInt32LE(meta.bytesPerRow >>> 0, 12);
    header.writeUInt32LE(payload.length >>> 0, 16);
    header.writeUInt32LE(meta.formatCode >>> 0, 20);
    header.writeUInt32LE(meta.seq >>> 0, 24);
    header.writeUInt32LE(Math.round(meta.fps || 0) >>> 0, 28);
    const frame = Buffer.concat([header, payload]);
    for (const socket of this.clients) this.sendBinary(socket, frame);
  }

  broadcastText(text) {
    for (const socket of this.clients) this.sendText(socket, text);
  }

  sendText(socket, text) {
    this.sendWs(socket, 0x1, Buffer.from(text, 'utf8'));
  }

  sendBinary(socket, data) {
    this.sendWs(socket, 0x2, data);
  }

  sendWs(socket, opcode, payload) {
    if (socket.destroyed || !socket.writable) return;
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length <= 0xffff) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    socket.write(Buffer.concat([header, payload]));
  }
}

const yuy2 = new Yuy2Streamer();

// ── helpers ───────────────────────────────────────────────────────────────

function setCors(res) {
  // Permissive — the server only listens on localhost, so origin doesn't really
  // matter from a security standpoint for a personal tool. We need both regular
  // CORS and Private Network Access for HTTPS pages (GitHub Pages) to reach us.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function json(res, status, body) {
  setCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
};

async function serveStatic(req, res) {
  let url = req.url.split('?')[0];
  if (url === '/') url = '/index.html';
  // Block traversal
  const filePath = path.normalize(path.join(WEB_ROOT, url));
  if (!filePath.startsWith(WEB_ROOT)) { res.writeHead(403); res.end(); return; }
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath);
    setCors(res);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  } catch (e) {
    if (e.code === 'ENOENT') { res.writeHead(404); res.end('Not Found'); }
    else { res.writeHead(500); res.end(String(e.message)); }
  }
}

// ── routes ────────────────────────────────────────────────────────────────

async function handleApi(req, res, url) {
  // Health: lightweight ping, also reports whether camera is reachable.
  if (url === '/api/health' && req.method === 'GET') {
    let cameraOk = false, error = null;
    try {
      if (!cam.isOpen()) cam.open();
      // Touch one cheap control to confirm transport works.
      await cam.getValue('ae_mode');
      cameraOk = true;
    } catch (e) { error = e.message; }
    return json(res, 200, { ok: true, camera: cameraOk, error });
  }

  if (url === '/api/yuy2/status' && req.method === 'GET') {
    return json(res, 200, yuy2.status());
  }

  // List all controls with metadata.
  if (url === '/api/controls' && req.method === 'GET') {
    try {
      if (!cam.isOpen()) cam.open();
      const all = await cam.listAll();
      return json(res, 200, all);
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  // Set a control: POST /api/controls/<name>  body: { value }
  const setMatch = url.match(/^\/api\/controls\/([a-z_]+)$/);
  if (setMatch && req.method === 'POST') {
    const name = setMatch[1];
    if (!CONTROLS[name]) return json(res, 404, { error: `unknown control "${name}"` });
    try {
      const body = await readBody(req);
      if (typeof body.value !== 'number') return json(res, 400, { error: '"value" must be a number' });
      if (!cam.isOpen()) cam.open();
      const applied = await cam.setValue(name, body.value);
      return json(res, 200, { name, value: applied });
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  // Reset every control to its UVC-reported default (GET_DEF).
  // Order matters: unlock auto-controlled controls first so writes to their
  // dependents (exposure, wb_temp) actually take effect, then restore the
  // locks last.
  if (url === '/api/reset' && req.method === 'POST') {
    try {
      if (!cam.isOpen()) cam.open();
      const all = await cam.listAll();
      const LOCK_LAST = new Set(['ae_mode', 'wb_auto']);

      // Phase 1: unlock so dependent writes are accepted.
      try { await cam.setValue('ae_mode', 1); } catch {}
      try { await cam.setValue('wb_auto', 0); } catch {}

      // Phase 2: write defaults for every control that reports one.
      const skipped = [];
      for (const c of all) {
        if (LOCK_LAST.has(c.name)) continue;
        if (c.default == null) { skipped.push(c.name); continue; }
        try { await cam.setValue(c.name, c.default); }
        catch (e) { skipped.push(`${c.name} (${e.message})`); }
      }

      // Phase 3: restore the locks themselves to their defaults.
      for (const name of LOCK_LAST) {
        const c = all.find(x => x.name === name);
        if (c && c.default != null) {
          try { await cam.setValue(name, c.default); }
          catch (e) { skipped.push(`${name} (${e.message})`); }
        }
      }
      return json(res, 200, { reset: true, skipped });
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  // Convenience: switch AE mode in one call.
  if (url === '/api/mode' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      if (!cam.isOpen()) cam.open();
      if (body.mode === 'manual') {
        await cam.setValue('ae_mode', 1);
      } else if (body.mode === 'auto') {
        await cam.setValue('ae_mode', 8);
        await cam.setValue('wb_auto', 1);
      } else {
        return json(res, 400, { error: 'mode must be "manual" or "auto"' });
      }
      return json(res, 200, { mode: body.mode });
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  return json(res, 404, { error: 'not found' });
}

// ── server ────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { setCors(res); res.writeHead(204); res.end(); return; }

  const url = req.url.split('?')[0];
  if (url.startsWith('/api/')) return handleApi(req, res, url);
  return serveStatic(req, res);
});

server.on('upgrade', (req, socket) => {
  const url = req.url.split('?')[0];
  if (url !== '/api/yuy2/ws') {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n'));
  yuy2.addClient(socket);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Spectrometer server listening on http://localhost:${PORT}`);
  console.log(`  Web UI:        http://localhost:${PORT}/`);
  console.log(`  Health check:  http://localhost:${PORT}/api/health`);
  console.log(`  Controls API:  http://localhost:${PORT}/api/controls`);
});

// Clean shutdown so the camera handle is released.
function shutdown() {
  console.log('\nShutting down…');
  yuy2.stop();
  cam.close();
  server.close(() => process.exit(0));
}
process.on('SIGINT',  shutdown);
process.on('SIGTERM', shutdown);
