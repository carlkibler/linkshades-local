import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

export async function until(fn, { timeout = 3000, interval = 10, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Start server.js on a free port with a temp data file and fast timers.
export async function startServer(env = {}, { dataFile } = {}) {
  const port = await freePort();
  const dir = dataFile ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'linkshades-test-'));
  const file = dataFile || path.join(dir, 'shades_data.json');
  const child = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      DATA_FILE: file,
      PING_INTERVAL_MS: '100',
      DEAD_AFTER_MS: '60000',
      ONLINE_GRACE_MS: '600',
      QUEUE_TTL_MS: '5000',
      SWEEP_MS: '50',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  const base = `http://127.0.0.1:${port}`;
  const srv = {
    port, base, file, child,
    wsUrl: `ws://127.0.0.1:${port}/`,
    get: async (p) => { const r = await fetch(base + p); return { status: r.status, text: await r.text() }; },
    json: async (p) => (await fetch(base + p)).json(),
    shades: () => srv.json('/api/shades'),
    shade: async (id) => (await srv.shades()).find((s) => s.chipID === String(id)),
    post: async (p, body) => {
      const r = await fetch(base + p, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    },
    stop: async () => {
      if (child.exitCode === null) {
        const exited = new Promise((r) => child.once('exit', r));
        child.kill('SIGKILL');
        await exited;
      }
    },
    cleanup: () => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); },
  };
  await until(async () => (await fetch(base + '/api/health')).ok, { timeout: 8000, what: 'server health' });
  return srv;
}
