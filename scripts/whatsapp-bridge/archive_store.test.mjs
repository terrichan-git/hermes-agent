// Archive store: migrations, dedup, scope refusal, encryption at rest, getMessage.
// All files live in a per-test temp directory; no real session or ~/.hermes path is touched.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import { openArchive, parseArchiveKeyHex } from './archive_store.js';

const GROUP = '120363012345678901@g.us';
const CHANNEL = '120363999999999999@newsletter';
const DM = '5550002222@s.whatsapp.net';
const CANARY = 'CANARY-PLAINTEXT-7f3a9c';

let dir;
let dbPath;
let key;
let open;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'archive-store-test-'));
  dbPath = path.join(dir, 'archive.db');
  key = randomBytes(32);
  open = (k = key) => openArchive({ path: dbPath, getKey: () => k });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function item(remoteJid, id, { participant, fromMe = false, ts = 1_700_000_000, message } = {}) {
  return {
    key: { remoteJid, id, participant, fromMe },
    message: message ?? { conversation: `body of ${id}` },
    timestamp: ts,
  };
}

function rawCount(sql, ...params) {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return raw.prepare(sql).get(...params).n;
  } finally {
    raw.close();
  }
}

test('fresh database migrates to a version and reopens cleanly with the same key', () => {
  const a = open();
  const version = a.schemaVersion();
  assert.ok(version >= 1);
  a.close();

  const b = open();
  assert.equal(b.schemaVersion(), version, 'reopening must not re-apply or drop migrations');
  b.close();
});

test('the key must be a 32-byte buffer; a missing or short key refuses to open', () => {
  assert.throws(() => openArchive({ path: dbPath, getKey: () => null }), /key is missing or invalid/);
  assert.throws(() => openArchive({ path: dbPath, getKey: () => randomBytes(16) }), /key is missing or invalid/);
  assert.throws(() => openArchive({ path: dbPath }), /key provider is required/);
  assert.equal(parseArchiveKeyHex('zz'.repeat(32)), null);
  assert.equal(parseArchiveKeyHex('ab'.repeat(31)), null);
  assert.equal(parseArchiveKeyHex('ab'.repeat(32)).length, 32);
});

test('a repeated batch is idempotent and the dedup key is the full Baileys key', () => {
  const a = open();
  const batch = [
    item(GROUP, 'M1', { participant: '5550003333@s.whatsapp.net' }),
    item(GROUP, 'M2', { participant: '5550003333@s.whatsapp.net' }),
    item(GROUP, 'M3', { participant: '5550004444@s.whatsapp.net' }),
  ];
  assert.equal(a.recordMessages(batch).written, 3);
  assert.equal(a.countMessages(GROUP), 3);

  assert.equal(a.recordMessages(batch).written, 3, 'replaying the same batch is accepted');
  assert.equal(a.countMessages(GROUP), 3, 'replaying the same batch does not duplicate rows');

  // Same message id but a different participant or fromMe is a different Baileys key.
  a.recordMessages([
    item(GROUP, 'M1', { participant: '5550009999@s.whatsapp.net' }),
    item(GROUP, 'M1', { participant: '5550003333@s.whatsapp.net', fromMe: true }),
  ]);
  assert.equal(a.countMessages(GROUP), 5);
  a.close();
});

test('a malformed item is refused and counted without aborting the rest of the batch', () => {
  const a = open();
  const batch = [item(GROUP, 'OK1'), { key: { remoteJid: GROUP }, message: {} }];
  const result = a.recordMessages(batch);
  assert.equal(result.written, 1);
  assert.equal(result.refused.malformed_key, 1);
  a.close();
});

test('DMs, self-chat and status are refused and never stored', () => {
  const a = open();
  const result = a.recordMessages([
    item(DM, 'D1'),
    item('status@broadcast', 'S1'),
    item('5550002222@lid', 'L1'),
    item(GROUP, 'G1'),
  ]);
  assert.equal(result.written, 1);
  assert.equal(result.refused.direct_message, 2);
  assert.equal(result.refused.status_broadcast, 1);
  assert.equal(a.countMessages(DM), 0);
  assert.equal(rawCount("SELECT COUNT(*) AS n FROM messages WHERE remote_jid LIKE '%@s.whatsapp.net'"), 0);
  assert.equal(rawCount("SELECT COUNT(*) AS n FROM messages WHERE remote_jid LIKE '%@lid'"), 0);
  assert.equal(rawCount("SELECT COUNT(*) AS n FROM chats WHERE chat_id = ?", DM), 0, 'no chat row for a refused DM');
  a.close();
});

test('self-chat is refused with reason self_chat when the bridge identity is configured', () => {
  const a = openArchive({ path: dbPath, getKey: () => key, selfIds: ['5550001111@s.whatsapp.net'] });
  const result = a.recordMessages([item('5550001111:4@s.whatsapp.net', 'SELF1')]);
  assert.equal(result.written, 0);
  assert.equal(result.refused.self_chat, 1);
  a.close();
});

test('the database and WAL files never contain the plaintext canary', () => {
  const a = open();
  a.recordMessages([item(GROUP, 'C1', { message: { conversation: CANARY } })]);
  a.upsertChat({ chatId: GROUP, name: `name ${CANARY}` });
  a.recordEvent({
    key: { remoteJid: GROUP, id: 'C1' },
    kind: 'reaction',
    timestamp: 1_700_000_100,
    payload: { text: CANARY },
  });
  a.setCoverage(GROUP, 'failed', `error ${CANARY}`);

  // Scan while the WAL still holds uncheckpointed pages, then again after close.
  const assertNoCanary = (when) => {
    const files = readdirSync(dir);
    assert.ok(files.includes('archive.db'), `${when}: database file exists`);
    for (const f of files) {
      const bytes = readFileSync(path.join(dir, f));
      assert.equal(bytes.includes(Buffer.from(CANARY)), false, `${when}: ${f} must not contain plaintext`);
    }
  };
  assertNoCanary('open');
  a.close();
  assertNoCanary('closed');
});

test('a wrong key fails at open and does not reveal stored data', () => {
  open().close();
  assert.throws(() => open(randomBytes(32)), /archive key does not match this database/);
});

test('getMessage returns in-scope content and round-trips Buffers', () => {
  const a = open();
  const mediaKey = Buffer.from([1, 2, 3, 250]);
  a.recordMessages([item(GROUP, 'R1', { message: { imageMessage: { mediaKey } } })]);
  const got = a.getMessage({ remoteJid: GROUP, id: 'R1', participant: '', fromMe: false });
  assert.ok(Buffer.isBuffer(got.imageMessage.mediaKey));
  assert.deepEqual(got.imageMessage.mediaKey, mediaKey);
  assert.equal(a.getMessage({ remoteJid: GROUP, id: 'NOPE' }), null);
  a.close();
});

test('getMessage is not a DM read path: DM and self-chat keys always return null', () => {
  const a = openArchive({ path: dbPath, getKey: () => key, selfIds: ['5550001111@s.whatsapp.net'] });
  a.recordMessages([item(GROUP, 'R2')]);
  assert.equal(a.getMessage({ remoteJid: DM, id: 'R2' }), null);
  assert.equal(a.getMessage({ remoteJid: '5550001111@s.whatsapp.net', id: 'R2' }), null);
  assert.equal(a.getMessage({ remoteJid: '5550002222@lid', id: 'R2' }), null);
  assert.equal(a.getMessage({ remoteJid: 'status@broadcast', id: 'R2' }), null);
  assert.equal(a.getMessage({ id: 'R2' }), null, 'a key without remoteJid is refused');
  a.close();
});

test('a sealed payload is bound to its row: swapping ciphertext between rows fails to decrypt', () => {
  const a = open();
  a.recordMessages([
    item(GROUP, 'SWAP-A', { message: { conversation: 'first' } }),
    item(GROUP, 'SWAP-B', { message: { conversation: 'second' } }),
  ]);
  a.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec(`UPDATE messages SET payload_enc = (SELECT payload_enc FROM messages WHERE msg_id = 'SWAP-B')
            WHERE msg_id = 'SWAP-A'`);
  raw.close();

  const b = open();
  assert.throws(() => b.getMessage({ remoteJid: GROUP, id: 'SWAP-A' }));
  assert.equal(b.getMessage({ remoteJid: GROUP, id: 'SWAP-B' }).conversation, 'second');
  b.close();
});

test('an event key is keyed: a plain SHA-256 of the payload is not in the database', () => {
  const a = open();
  a.recordMessages([item(GROUP, 'H1')]);
  const payload = { emoji: '👍' };
  a.recordEvent({ key: { remoteJid: GROUP, id: 'H1' }, kind: 'reaction', timestamp: 1_700_000_300, payload });
  a.close();
  // The unkeyed hash the store used before this fix, over the same tuple.
  const body = JSON.stringify(payload);
  const guess = createHash('sha256')
    .update(['reaction', GROUP, 'H1', '', 1_700_000_300, body].join('\u0001'))
    .digest('hex');
  const raw = readFileSync(dbPath);
  assert.equal(raw.includes(Buffer.from(guess)), false);
});

test('edits, deletes and reactions are events; re-recording the same event is a no-op', () => {
  const a = open();
  a.recordMessages([item(GROUP, 'E1')]);
  const event = {
    key: { remoteJid: GROUP, id: 'E1' },
    kind: 'edit',
    timestamp: 1_700_000_200,
    payload: { text: 'edited' },
  };
  assert.equal(a.recordEvent(event).stored, true);
  assert.equal(a.recordEvent(event).stored, true);
  assert.equal(rawCount('SELECT COUNT(*) AS n FROM events'), 1);
  assert.equal(a.recordEvent({ ...event, kind: 'bogus' }).stored, false);
  assert.equal(a.recordEvent({ ...event, key: { remoteJid: DM, id: 'E1' } }).reason, 'direct_message');
  // The message row itself is untouched by an event.
  assert.equal(a.getMessage({ remoteJid: GROUP, id: 'E1' }).conversation, 'body of E1');
  a.close();
});

test('checkpoints track per-chat bounds and count, and coverage carries a sealed error', () => {
  const a = open();
  a.recordMessages([
    item(GROUP, 'K1', { ts: 100 }),
    item(GROUP, 'K2', { ts: 300 }),
    item(GROUP, 'K3', { ts: 200 }),
  ]);
  const cp = a.getCheckpoint(GROUP);
  assert.equal(cp.earliestTs, 100);
  assert.equal(cp.latestTs, 300);
  assert.equal(cp.messageCount, 3);
  assert.equal(cp.coverage, 'partial');

  assert.equal(a.setCoverage(GROUP, 'failed', 'history fetch timed out').stored, true);
  const failed = a.getCheckpoint(GROUP);
  assert.equal(failed.coverage, 'failed');
  assert.equal(failed.lastError, 'history fetch timed out');
  assert.equal(failed.messageCount, 3, 'coverage changes keep the message count');

  assert.equal(a.setCoverage(GROUP, 'not_a_state').stored, false);
  assert.equal(a.setCoverage(DM, 'syncing').reason, 'direct_message');
  a.close();
});

test('chat kind follows the scope filter, and an unsupported marker is stored per chat', () => {
  const a = open();
  a.upsertChat({ chatId: CHANNEL, name: 'Updates' });
  assert.equal(a.upsertChat({ chatId: DM, name: 'nope' }).stored, false);
  assert.equal(a.markUnsupported(GROUP, 'poll_v9').stored, true);
  assert.equal(a.markUnsupported(GROUP, 'poll_v9').stored, true, 'a repeated marker is a no-op');
  assert.equal(rawCount("SELECT COUNT(*) AS n FROM chats WHERE chat_id = ? AND kind = 'channel'", CHANNEL), 1);
  assert.equal(rawCount('SELECT COUNT(*) AS n FROM unsupported_markers'), 1);
  a.close();
});
