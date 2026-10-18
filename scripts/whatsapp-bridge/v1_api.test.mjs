import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { openArchive } from './archive_store.js';
import { createBridgeApp } from './http_app.js';
import { createAuth } from './auth.js';
import { createKillLatch } from './kill_latch.js';

const GROUP = '120363012345678901@g.us';
const DM = '5550002222@s.whatsapp.net';
const READ = 'r'.repeat(40);
const OPER = 'o'.repeat(40);

function deps(archive, auth, extras = {}) {
  return { getSock: () => extras.sock || null, getConnectionState: () => 'connected', messageQueue: [],
    messageStore: { remember() {}, get() {} }, sendWithTimeout() {}, trackSentMessageId() {},
    rememberSentMessage() {}, formatOutgoingMessage: x => x, splitLongMessage: x => [x], sleep: async () => {},
    chunkDelayMs: 0, sendReadReceipts: false, scriptHash: 'x', auth, archive, ...extras };
}

async function request(base, url, token, options = {}) {
  const res = await fetch(base + url, { ...options, headers: { Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json', ...options.headers } });
  const text = await res.text();
  let body = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body };
}

test('/v1 stays absent when off; when on it reads archive, rejects DMs, and separates operator control', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-v1-'));
  const archive = openArchive({ path: path.join(dir, 'archive.db'), getKey: () => randomBytes(32) });
  archive.recordMessages([{ key: { remoteJid: GROUP, id: 'M1' }, message: { conversation: 'needle' }, timestamp: 10 }]);
  const auth = createAuth({ enabled: true, sendEnabled: false, tokens: { read: READ, operator: OPER } });
  const off = createBridgeApp(deps(archive, auth));
  const offServer = off.listen(0, '127.0.0.1');
  await new Promise(resolve => offServer.once('listening', resolve));
  assert.equal((await request(`http://127.0.0.1:${offServer.address().port}`, '/v1/chats', READ)).status, 404);
  offServer.closeAllConnections();
  await new Promise(resolve => offServer.close(resolve));

  let backfills = 0;
  const latch = createKillLatch(path.join(dir, 'kill.latch'), { enabled: true });
  const app = createBridgeApp(deps(archive, auth, { v1Enabled: true, killLatch: latch,
    historySync: { isRunning: () => false, stop() {}, async backfill() { backfills += 1; return { started: true }; } } }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await request(base, '/v1/chats', READ)).body.chats[0].chatId, GROUP);
    assert.equal((await request(base, `/v1/messages?chat_id=${encodeURIComponent(DM)}`, READ)).status, 403);
    assert.equal((await request(base, '/v1/search?q=needle', READ)).body.messages.length, 1);
    assert.equal((await request(base, '/v1/sync/backfill', READ, { method: 'POST', body: JSON.stringify({ chat_id: GROUP }) })).status, 403);
    assert.equal((await request(base, '/v1/sync/backfill', OPER, { method: 'POST', body: JSON.stringify({ chat_id: GROUP }) })).status, 202);
    assert.equal(backfills, 1);
    assert.equal((await request(base, '/v1/operator/kill', OPER, { method: 'POST', body: '{}' })).body.latched, true);
    assert.equal((await request(base, '/send', OPER, { method: 'POST', body: JSON.stringify({ chatId: GROUP, message: 'x' }) })).status, 403);
  } finally {
    await new Promise(resolve => server.close(resolve)); archive.close(); rmSync(dir, { recursive: true, force: true });
  }
});

// --- vault#658 phase 2 review additions ---
const SEND = 's'.repeat(40);

async function serve(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}`,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

test('/v1 refuses to serve when auth is off, even if enabled', async () => {
  const auth = createAuth({ enabled: false, sendEnabled: false, tokens: {} });
  const { base, close } = await serve(createBridgeApp(deps(null, auth, { v1Enabled: true })));
  try {
    for (const url of ['/v1/chats', '/v1/messages?chat_id=x', '/v1/search?q=x', '/v1/sync/status']) {
      const r = await request(base, url, 'none');
      assert.equal(r.status, 403, url);
      assert.equal(r.body.error, 'v1_requires_auth');
    }
  } finally { await close(); }
});

test('/v1 read routes: token scopes, pagination caps, cursors, DM refusal everywhere, and no socket calls', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-v1b-'));
  const archive = openArchive({ path: path.join(dir, 'archive.db'), getKey: () => randomBytes(32) });
  const batch = [];
  for (let i = 0; i < 250; i += 1) batch.push({ key: { remoteJid: GROUP, id: `M${String(i).padStart(3, '0')}` }, message: { conversation: `hello ${i}` }, timestamp: 1000 + i });
  archive.recordMessages(batch);
  archive.recordMessages([{ key: { remoteJid: DM, id: 'P1' }, message: { conversation: 'hello private' }, timestamp: 5 }]);
  const socketCalls = [];
  const sock = new Proxy({}, { get: (t, prop) => (...a) => { socketCalls.push(prop); } });
  const auth = createAuth({ enabled: true, sendEnabled: false, tokens: { read: READ, send: SEND, operator: OPER } });
  const { base, close } = await serve(createBridgeApp(deps(archive, auth, { v1Enabled: true, sock })));
  try {
    assert.equal((await request(base, '/v1/chats', 'x'.repeat(40))).status, 401);
    assert.equal((await request(base, '/v1/chats', SEND)).status, 403, 'send token cannot read history');
    assert.equal((await request(base, '/v1/chats?type=dm', READ)).status, 400);

    const first = await request(base, `/v1/messages?chat_id=${encodeURIComponent(GROUP)}&limit=1000`, READ);
    assert.equal(first.status, 200);
    assert.equal(first.body.messages.length, 200, 'max 200 rows per page');
    assert.equal(first.body.messages[0].messageId, 'M000', 'chronological');
    const second = await request(base, `/v1/messages?chat_id=${encodeURIComponent(GROUP)}&limit=200&cursor=${first.body.nextCursor}`, READ);
    assert.equal(second.body.messages.length, 50);
    assert.equal(second.body.messages[0].messageId, 'M200');
    assert.equal(second.body.nextCursor, null);
    assert.equal((await request(base, `/v1/messages?chat_id=${encodeURIComponent(GROUP)}&cursor=garbage`, READ)).status, 400);
    assert.equal((await request(base, `/v1/messages?chat_id=${encodeURIComponent(GROUP)}&before=abc`, READ)).status, 400);
    const ranged = await request(base, `/v1/messages?chat_id=${encodeURIComponent(GROUP)}&after=1240&before=1245`, READ);
    assert.deepEqual(ranged.body.messages.map(m => m.timestamp), [1241, 1242, 1243, 1244]);

    for (const url of [`/v1/messages?chat_id=${encodeURIComponent(DM)}`, `/v1/search?q=hello&chat_id=${encodeURIComponent(DM)}`,
      `/v1/messages?chat_id=status%40broadcast`, `/v1/messages?chat_id=${encodeURIComponent('123@lid')}`]) {
      assert.equal((await request(base, url, READ)).status, 403, url);
    }
    const search = await request(base, '/v1/search?q=private', READ);
    assert.equal(search.body.messages.length, 0, 'DM content never reaches search');
    const capped = await request(base, '/v1/search?q=hello&limit=500', READ);
    assert.equal(capped.body.messages.length, 200);
    assert.ok(capped.body.nextCursor);
    const status = await request(base, '/v1/sync/status', READ);
    assert.deepEqual(status.body.chats.map(c => c.chatId), [GROUP]);
    assert.equal((await request(base, '/v1/operator/kill', READ, { method: 'POST', body: '{}' })).status, 403);
    assert.deepEqual(socketCalls, [], 'no read receipts, presence or other socket calls from /v1');
  } finally { await close(); archive.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('operator backfill answers 202 immediately and rejects out-of-scope and disabled cases', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-v1c-'));
  const archive = openArchive({ path: path.join(dir, 'archive.db'), getKey: () => randomBytes(32) });
  const auth = createAuth({ enabled: true, sendEnabled: false, tokens: { read: READ, operator: OPER } });
  let running = false;
  let release;
  const historySync = { isRunning: () => running, stop() {},
    backfill() { running = true; return new Promise(resolve => { release = () => { running = false; resolve({ started: true }); }; }); } };
  const { base, close } = await serve(createBridgeApp(deps(archive, auth, { v1Enabled: true, historySync })));
  const { base: base2, close: close2 } = await serve(createBridgeApp(deps(archive, auth, { v1Enabled: true })));
  const post = (b, body) => request(b, '/v1/sync/backfill', OPER, { method: 'POST', body: JSON.stringify(body) });
  try {
    assert.equal((await post(base, { chat_id: DM })).status, 403);
    const r = await post(base, { chat_id: GROUP });
    assert.equal(r.status, 202);
    assert.equal(r.body.started, true);
    release();
    assert.equal((await post(base2, { chat_id: GROUP })).body.error, 'history_sync_disabled');
  } finally { await close(); await close2(); archive.close(); rmSync(dir, { recursive: true, force: true }); }
});
