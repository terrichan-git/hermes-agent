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
