// Queueing, TTL, offline, and persistence: each test gets its own server with tuned timers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { startServer, until, sleep } from './harness.mjs';
import { connectShade } from './fake-shade.mjs';

async function withServer(env, fn) {
  const srv = await startServer(env);
  try { await fn(srv); } finally { await srv.stop(); srv.cleanup(); }
}

async function onlineThenDisconnect(srv, id) {
  const s = await connectShade(srv.wsUrl, id);
  s.status(1000);
  await until(() => s.frames.length === 1);
  s.close();
  await until(async () => (await srv.json('/api/health')).connectedShades === 0, { what: 'socket gone' });
}

test('command while reconnecting is queued; newest wins; delivered as reply to next status', async () => {
  await withServer({ ONLINE_GRACE_MS: '5000' }, async (srv) => {
    await onlineThenDisconnect(srv, 2001);
    const r1 = await srv.post('/api/shades/2001/position', { position: 0 });
    assert.equal(r1.body.status, 'queued');
    const r2 = await srv.post('/api/shades/2001/position', { position: 50 });
    assert.equal(r2.body.status, 'queued');
    const info = await srv.shade(2001);
    assert.equal(info.online, true);
    assert.equal(info.pendingCommand, 87);

    const s = await connectShade(srv.wsUrl, 2001);
    s.status(1000);
    await until(() => s.frames.length >= 1, { what: 'reply to status' });
    await sleep(60);
    assert.deepEqual(s.frames, [{ chipID: 2001, command: 87 }], 'queued command replaces the ack');
    assert.equal((await srv.shade(2001)).pendingCommand, null);

    s.status(1000); // queue is drained: back to plain acks
    await until(() => s.frames.length === 2);
    assert.deepEqual(s.frames[1], { chipID: 2001 });
  });
});

test('queued command older than QUEUE_TTL is dropped (ack instead)', async () => {
  // Slow sweep so the reply path (not the sweeper) is what enforces TTL.
  await withServer({ ONLINE_GRACE_MS: '5000', QUEUE_TTL_MS: '200', SWEEP_MS: '60000' }, async (srv) => {
    await onlineThenDisconnect(srv, 2002);
    assert.equal((await srv.post('/api/shades/2002/position', { position: 0 })).body.status, 'queued');
    await sleep(350);
    const s = await connectShade(srv.wsUrl, 2002);
    s.status(1000);
    await until(() => s.frames.length >= 1);
    await sleep(60);
    assert.deepEqual(s.frames, [{ chipID: 2002 }]);
  });
});

test('sweeper also expires stale queued commands', async () => {
  await withServer({ ONLINE_GRACE_MS: '5000', QUEUE_TTL_MS: '150', SWEEP_MS: '30' }, async (srv) => {
    await onlineThenDisconnect(srv, 2003);
    await srv.post('/api/shades/2003/position', { position: 0 });
    assert.equal((await srv.shade(2003)).pendingCommand, 73);
    await until(async () => (await srv.shade(2003)).pendingCommand === null, { what: 'pending cleared' });
  });
});

test('after the grace window with no connection: offline, nothing queued', async () => {
  await withServer({ ONLINE_GRACE_MS: '250' }, async (srv) => {
    await onlineThenDisconnect(srv, 2004);
    await until(async () => (await srv.shade(2004)).online === false, { what: 'offline' });
    const r = await srv.post('/api/shades/2004/position', { position: 50 });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'offline');
    assert.equal((await srv.shade(2004)).pendingCommand, null);
    // Unknown chip is offline too.
    assert.equal((await srv.post('/api/shades/999999/command', { command: 90 })).body.status, 'offline');
  });
});

test('SHADE_ACK=false: status gets no ack', async () => {
  await withServer({ SHADE_ACK: 'false' }, async (srv) => {
    const s = await connectShade(srv.wsUrl, 2005);
    s.status(1000);
    s.status(1000);
    await until(async () => (await srv.shade(2005))?.online === true);
    await sleep(150);
    assert.deepEqual(s.frames, []);
    s.close();
  });
});

test('liveness: a socket that never answers pings or speaks is dropped after DEAD_AFTER_MS', async () => {
  // The global WebSocket client auto-pongs, so use a raw TCP client that completes the
  // handshake and then goes silent.
  await withServer({ PING_INTERVAL_MS: '50', DEAD_AFTER_MS: '250' }, async (srv) => {
    const sock = net.connect(srv.port, '127.0.0.1');
    const got = [];
    sock.on('data', (d) => got.push(d));
    sock.on('error', () => {});
    let closed = false;
    sock.on('close', () => { closed = true; });
    sock.write(
      'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
      'Sec-WebSocket-Protocol: arduino\r\n\r\n');
    await until(() => got.length > 0, { what: 'handshake' });
    assert.match(Buffer.concat(got).toString('latin1'), /^HTTP\/1\.1 101/);
    const t0 = Date.now();
    await until(() => closed, { timeout: 2000, what: 'server drops silent socket' });
    assert.ok(Date.now() - t0 >= 150, 'not dropped immediately');
    // It was pinged (opcode 0x9 frame: 0x89 0x00) while silent.
    assert.ok(Buffer.concat(got).includes(Buffer.from([0x89, 0x00])), 'received ping frames');
  });
});

test('persistence: shade survives restart, offline until it reconnects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-persist-'));
  const dataFile = path.join(dir, 'shades_data.json');
  let srv = await startServer({}, { dataFile });
  try {
    const s = await connectShade(srv.wsUrl, 2006);
    s.status(870);
    await until(() => s.frames.length === 1);
    await until(() => fs.existsSync(dataFile), { what: 'data file saved' });
    await srv.stop();

    srv = await startServer({ ONLINE_GRACE_MS: '300' }, { dataFile });
    const info = await srv.shade(2006);
    assert.ok(info, 'shade still listed');
    assert.equal(info.rawPosition, 870);
    assert.equal(info.model, 'wired');
    assert.equal((await srv.json('/api/health')).connectedShades, 0);
    // Nothing is connected after a restart. (lastSeen from the previous run can still be inside
    // the grace window right after a fast restart, so wait for it to lapse.)
    await until(async () => (await srv.shade(2006)).online === false, { what: 'offline after restart' });
    const s2 = await connectShade(srv.wsUrl, 2006);
    s2.status(870);
    await until(() => s2.frames.length === 1);
    assert.equal((await srv.shade(2006)).online, true);
    s2.close();
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
