import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createKillLatch } from './kill_latch.js';

test('latch is durable across instances, owner-only, and clears only explicitly', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-latch-'));
  const file = path.join(dir, 'state', 'kill.latch');
  try {
    const first = createKillLatch(file, { enabled: true });
    first.latch('test');
    assert.equal(first.isLatched(), true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
    const restarted = createKillLatch(file, { enabled: true });
    assert.equal(restarted.status().reason, 'test');
    restarted.unlatch();
    assert.equal(first.isLatched(), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('disabled latch is inert', () => {
  const latch = createKillLatch('/not-created', { enabled: false });
  assert.equal(latch.latch(), false);
  assert.equal(latch.isLatched(), false);
});

// --- vault#658 phase 2 review additions ---
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createBridgeApp } from './http_app.js';
import { createAuth } from './auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEND = 's'.repeat(40);
const OPER = 'o'.repeat(40);
const GROUP = '120363012345678901@g.us';

test('local CLI writes the latch where bridge.js looks for it (beside the session dir)', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'wa-latch-cli-'));
  const session = path.join(home, 'wa', 'session-main');
  const run = (...args) => spawnSync(process.execPath, [path.join(here, 'kill-latch.mjs'), ...args],
    { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' });
  try {
    assert.equal(run('set', '--session', session).status, 0);
    const expected = path.join(home, 'wa', 'kill.latch');
    assert.equal(existsSync(expected), true);
    assert.equal(statSync(expected).mode & 0o777, 0o600);
    assert.equal(JSON.parse(run('status', '--session', session).stdout).latched, true);
    assert.equal(run('clear', '--session', session).status, 0);
    assert.equal(existsSync(expected), false);
    assert.equal(run('bogus').status, 2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('latched bridge refuses every write route even with the send gate open, and kill closes the socket', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-latch-http-'));
  const latch = createKillLatch(path.join(dir, 'kill.latch'), { enabled: true });
  const sent = [];
  let ended = 0;
  let stopped = 0;
  const sock = { async sendMessage(...a) { sent.push(a); return { key: { id: 'X' } }; }, end() { ended += 1; } };
  const auth = createAuth({ enabled: true, sendEnabled: true, tokens: { send: SEND, operator: OPER } });
  const app = createBridgeApp({ getSock: () => sock, getConnectionState: () => 'connected', messageQueue: [],
    messageStore: { remember() {}, get() {} }, sendWithTimeout: (chatId, payload, options) => sock.sendMessage(chatId, payload, options), trackSentMessageId() {},
    rememberSentMessage() {}, formatOutgoingMessage: x => x, splitLongMessage: x => [x], sleep: async () => {},
    chunkDelayMs: 0, sendReadReceipts: false, scriptHash: 'x', auth, v1Enabled: true, killLatch: latch,
    historySync: { stop() { stopped += 1; }, isRunning: () => false } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, token, body = {}) => fetch(base + url, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/send', SEND, { chatId: GROUP, message: 'x' })).status, 200, 'gate open, not latched');
    assert.equal(sent.length, 1);
    assert.equal((await post('/v1/operator/kill', SEND)).status, 403, 'send token cannot kill');
    assert.equal((await post('/v1/operator/kill', OPER, { reason: 'test' })).status, 200);
    assert.equal(ended, 1);
    assert.equal(stopped, 1);
    for (const route of ['/send', '/edit', '/send-media', '/send-poll', '/send-location', '/typing', '/read']) {
      const res = await post(route, SEND, { chatId: GROUP, message: 'x' });
      assert.equal(res.status, 503, route);
      assert.equal((await res.json()).error, 'kill_latched');
    }
    assert.equal(sent.length, 1, 'nothing sent while latched');
    // Survives a restart: a fresh latch object on the same path is still latched.
    assert.equal(createKillLatch(latch.path, { enabled: true }).isLatched(), true);
    assert.equal((await post('/v1/operator/unlatch', OPER)).status, 200);
    assert.equal(latch.isLatched(), false);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
