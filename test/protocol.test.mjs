// Status/ack/command/validation/calibration behavior over a single shared server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, until, sleep } from './harness.mjs';
import { connectShade } from './fake-shade.mjs';

let srv;
const shades = [];
before(async () => { srv = await startServer(); });
after(async () => {
  for (const s of shades) { try { s.close(); } catch {} }
  await srv.stop();
  srv.cleanup();
});
const connect = async (id) => { const s = await connectShade(srv.wsUrl, id); shades.push(s); return s; };

test('status frame registers shade and gets exactly one ack', async () => {
  const s = await connect(1001);
  s.status(1000);
  await until(() => s.frames.length >= 1, { what: 'ack' });
  await sleep(60);
  assert.deepEqual(s.frames, [{ chipID: 1001 }]);
  const info = await srv.shade(1001);
  assert.equal(info.online, true);
  assert.equal(info.model, 'wired');
  assert.equal(info.firmware, 22);
  assert.equal(info.rawPosition, 1000);
});

test('every status gets an ack', async () => {
  const s = await connect(1002);
  for (let i = 0; i < 3; i++) s.status(1000);
  await until(() => s.frames.length >= 3, { what: '3 acks' });
  await sleep(60);
  assert.equal(s.frames.length, 3);
  assert.ok(s.frames.every((f) => f.chipID === 1002 && Object.keys(f).length === 1));
});

test('position POST maps through calibration and reaches the shade', async () => {
  const s = await connect(1003);
  s.status(1000);
  await until(() => s.frames.length === 1);
  for (const [pct, cmd] of [[50, 87], [0, 73], [100, 100]]) {
    const before = s.frames.length;
    const r = await srv.post('/api/shades/1003/position', { position: pct });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'sent');
    assert.equal(r.body.command, cmd);
    await until(() => s.frames.length === before + 1, { what: `command for ${pct}%` });
    assert.deepEqual(s.frames.at(-1), { chipID: 1003, command: cmd });
  }
});

test('raw command goes through uncalibrated', async () => {
  const s = await connect(1004);
  s.status(1000);
  await until(() => s.frames.length === 1);
  const r = await srv.post('/api/shades/1004/command', { command: 90 });
  assert.equal(r.body.status, 'sent');
  await until(() => s.frames.length === 2);
  assert.deepEqual(s.frames[1], { chipID: 1004, command: 90 });
});

test('validation rejects bad positions and commands with 400', async () => {
  const s = await connect(1005);
  s.status(1000);
  await until(() => s.frames.length === 1);
  for (const position of ['50', null, -1, 101, {}, [], true]) {
    const r = await srv.post('/api/shades/1005/position', { position });
    assert.equal(r.status, 400, `position ${JSON.stringify(position)}`);
  }
  assert.equal((await srv.post('/api/shades/1005/position', '{not json')).status, 400);
  assert.equal((await srv.post('/api/shades/1005/position', {})).status, 400);
  for (const command of ['90', null, {}, undefined]) {
    const r = await srv.post('/api/shades/1005/command', { command });
    assert.equal(r.status, 400, `command ${JSON.stringify(command)}`);
  }
  await sleep(60);
  assert.equal(s.frames.length, 1, 'nothing was sent to the shade');
});

test('currentPosition is calibrated and clamped', async () => {
  const s = await connect(1006);
  for (const [raw, pct] of [[870, 52], [1000, 100], [730, 0], [500, 0], [0, 0]]) {
    s.status(raw);
    await until(async () => (await srv.shade(1006))?.rawPosition === raw, { what: `raw ${raw}` });
    assert.equal((await srv.shade(1006)).currentPosition, pct, `raw ${raw}`);
  }
});

test('reconnect race: old socket closing does not take the shade offline', async () => {
  const a = await connect(1007);
  a.status(1000);
  await until(() => a.frames.length === 1);
  const b = await connect(1007);
  b.status(1000);
  await until(() => b.frames.length === 1);
  await until(() => a.closed, { what: 'server drops stale socket A' });
  await sleep(100);
  assert.equal((await srv.shade(1007)).online, true);
  assert.equal((await srv.json('/api/health')).connectedShades >= 1, true);
  const r = await srv.post('/api/shades/1007/position', { position: 50 });
  assert.equal(r.body.status, 'sent');
  await until(() => b.frames.length === 2, { what: 'command on B' });
  assert.deepEqual(b.frames[1], { chipID: 1007, command: 87 });
  assert.equal(a.frames.length, 1, 'A received nothing further');
  // Even after outliving the grace window, B's live socket keeps it online.
  await sleep(800);
  assert.equal((await srv.shade(1007)).online, true);
});

test('health shape and unknown route', async () => {
  const h = await srv.json('/api/health');
  assert.equal(h.status, 'ok');
  assert.equal(typeof h.connectedShades, 'number');
  assert.equal(typeof h.totalShades, 'number');
  assert.equal(h.mqttEnabled, false);
  assert.equal(h.mqtt, false);
  assert.ok('dnsMatch' in h && 'serverIP' in h);
  assert.equal((await srv.get('/nope')).status, 404);
  assert.equal((await srv.get('/api/shades/1/unknown')).status, 404);
});

test('moving survives a mid-move heartbeat and clears when the new position arrives', async () => {
  const s = await connect(1020);
  s.status(870);                                   // 52% open
  await until(() => s.frames.length === 1);
  await srv.post('/api/shades/1020/position', { position: 100 });
  await until(() => s.frames.length === 2);
  assert.equal((await srv.shade(1020)).moving, true);
  s.status(870);                                   // 60s heartbeat lands mid-move, old position
  await until(() => s.frames.length === 3);
  assert.equal((await srv.shade(1020)).moving, true, 'heartbeat with old position must not end the move');
  s.status(1000);                                  // move finished
  await until(() => s.frames.length === 4);
  assert.equal((await srv.shade(1020)).moving, false);
});

test('a no-op command (already at target) clears moving on the next status', async () => {
  const s = await connect(1021);
  s.status(1000);
  await until(() => s.frames.length === 1);
  await srv.post('/api/shades/1021/position', { position: 100 });
  await until(() => s.frames.length === 2);
  s.status(1000);
  await until(() => s.frames.length === 3);
  assert.equal((await srv.shade(1021)).moving, false);
});
