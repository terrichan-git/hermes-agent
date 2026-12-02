// Read-only 1:1 archive ingest. Synthetic fixtures only: no session files, no network,
// no real WhatsApp content. Default (allowDirect off) behaviour stays in the other suites.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { classifyChatJid, isInArchiveScope } from './scope_filter.js';
import { openArchive } from './archive_store.js';
import { archiveLiveMessage } from './live_ingest.js';
import { createHistorySync } from './history_sync.js';
import { createBridgeApp } from './http_app.js';
import { createAuth } from './auth.js';
import { createKillLatch } from './kill_latch.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const PHONE = '15550001111@s.whatsapp.net';
const LID = '15550002222@lid';
const SELF_PHONE = '15550009999@s.whatsapp.net';
const SELF_LID = '15550008888@lid';
const SELF = [`${'15550009999'}:1@s.whatsapp.net`, SELF_LID];
const GROUP = '120363012345678901@g.us';
const PARENT = '120363099999999999@g.us';
const CHANNEL = '120363999999999999@newsletter';
const READ = 'r'.repeat(40);
const OPER = 'o'.repeat(40);

const REFUSED = (reason) => ({ inScope: false, kind: null, reason });
const DIRECT = { inScope: true, kind: 'direct', reason: 'direct' };

// Same classification with allowDirect false or true.
const UNCHANGED = [
  [GROUP, { inScope: true, kind: 'group', reason: 'group' }],
  ['1234567890-1234567890@g.us', { inScope: true, kind: 'group', reason: 'group' }],
  [CHANNEL, { inScope: true, kind: 'channel', reason: 'channel' }],
  ['status@broadcast', REFUSED('status_broadcast')],
  ['15550001111@broadcast', REFUSED('broadcast_list')],
  ['15550001111@c.us', REFUSED('direct_message')],
  ['15550001111@hosted', REFUSED('direct_message')],
  ['15550001111@hosted.lid', REFUSED('direct_message')],
  [SELF_PHONE, REFUSED('self_chat')],
  ['15550009999:1@s.whatsapp.net', REFUSED('self_chat')],
  ['15550009999:2@s.whatsapp.net', REFUSED('self_chat')],
  [SELF_LID, REFUSED('self_chat')],
  ['15550008888:4@lid', REFUSED('self_chat')],
  ['15550001111:12@s.whatsapp.net', REFUSED('direct_message')],
  ['15550002222:7@lid', REFUSED('direct_message')],
  ['15550001111@s.whatsapp.net:3', REFUSED('unknown_type')],
  ['15550001111@S.WHATSAPP.NET', REFUSED('unknown_type')],
  ['15550001111@S.whatsapp.net', REFUSED('unknown_type')],
  ['15550002222@LID', REFUSED('unknown_type')],
  ['15550002222@Lid', REFUSED('unknown_type')],
  ['abc@s.whatsapp.net', REFUSED('direct_message')],
  ['+15550001111@s.whatsapp.net', REFUSED('direct_message')],
  ['abc@lid', REFUSED('direct_message')],
  ['15550001111@s.whatsapp.net ', REFUSED('malformed')],
  ['', REFUSED('malformed')],
  ['no-at-sign', REFUSED('malformed')],
  ['15550001111@s.whatsapp.net@lid', REFUSED('malformed')],
  [undefined, REFUSED('malformed')],
  [null, REFUSED('malformed')],
];

// Admitted only when allowDirect is on. Flag off keeps the phase-2 refusal.
const ONLY_WHEN_ON = [
  [PHONE, DIRECT],
  [LID, DIRECT],
  ['15550003333@s.whatsapp.net', DIRECT],
  ['15550004444@lid', DIRECT],
];

function source(name) {
  return readFileSync(path.join(here, name), 'utf8');
}

function rawCount(dbPath, sql, ...params) {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return raw.prepare(sql).get(...params).n;
  } finally {
    raw.close();
  }
}

function tempArchive(allowDirect, selfIds = SELF) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-dm-'));
  const dbPath = path.join(dir, 'archive.db');
  const key = randomBytes(32);
  const open = (direct = allowDirect) => openArchive({
    path: dbPath, getKey: () => key, allowDirect: direct, selfIds,
  });
  return { dir, dbPath, key, open };
}

const V1_SQL = `
  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value BLOB NOT NULL
  );
  CREATE TABLE chats (
    chat_id             TEXT PRIMARY KEY,
    kind                TEXT NOT NULL CHECK (kind IN ('group','channel','community','community_announce','unknown')),
    parent_community_id TEXT,
    name_enc            BLOB,
    updated_at          INTEGER NOT NULL
  );
  CREATE TABLE messages (
    remote_jid  TEXT NOT NULL,
    msg_id      TEXT NOT NULL,
    participant TEXT NOT NULL DEFAULT '',
    from_me     INTEGER NOT NULL CHECK (from_me IN (0,1)),
    ts          INTEGER NOT NULL,
    payload_enc BLOB NOT NULL,
    PRIMARY KEY (remote_jid, msg_id, participant, from_me)
  );
  CREATE INDEX messages_chat_ts ON messages (remote_jid, ts);
  CREATE TABLE sync_checkpoints (
    chat_id        TEXT PRIMARY KEY,
    earliest_ts    INTEGER,
    latest_ts      INTEGER,
    message_count  INTEGER NOT NULL DEFAULT 0,
    coverage       TEXT NOT NULL DEFAULT 'partial'
                   CHECK (coverage IN ('syncing','caught_up','partial','unsupported','failed')),
    last_error_enc BLOB,
    updated_at     INTEGER NOT NULL
  );
  CREATE TABLE unsupported_markers (
    chat_id TEXT NOT NULL,
    marker  TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, marker)
  );
  CREATE TABLE events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key   TEXT NOT NULL UNIQUE,
    remote_jid  TEXT NOT NULL,
    msg_id      TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('edit','delete','reaction')),
    ts          INTEGER NOT NULL,
    payload_enc BLOB NOT NULL
  );
  CREATE INDEX events_message ON events (remote_jid, msg_id);
  CREATE TABLE schema_version (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  );
`;

test('scope_filter: allowDirect admits digit phone and LID JIDs and nothing else', () => {
  const check = (jid, expected, allowDirect) => {
    const got = classifyChatJid(jid, { selfIds: SELF, allowDirect });
    assert.deepEqual(got, expected, `${String(jid)} allowDirect=${allowDirect}`);
    assert.equal(isInArchiveScope(jid, { selfIds: SELF, allowDirect }), expected.inScope, String(jid));
  };
  for (const [jid, expected] of UNCHANGED) {
    check(jid, expected, false);
    check(jid, expected, true);
  }
  for (const [jid, expected] of ONLY_WHEN_ON) {
    check(jid, REFUSED('direct_message'), false);
    check(jid, expected, true);
  }
  // Phone JID and LID are never merged into one classification.
  assert.notEqual(PHONE, LID);
  assert.equal(classifyChatJid(PHONE, { allowDirect: true }).kind, 'direct');
  assert.equal(classifyChatJid(LID, { allowDirect: true }).kind, 'direct');
  const knownKinds = new Map([[GROUP, 'community'], [PHONE, 'community']]);
  assert.equal(classifyChatJid(GROUP, { allowDirect: true, knownKinds }).kind, 'community');
  assert.equal(classifyChatJid(PHONE, { allowDirect: true, knownKinds }).kind, 'direct');
  assert.equal(classifyChatJid(PHONE, { allowDirect: true, selfIds: SELF, knownKinds }).inScope, true);
  assert.equal(classifyChatJid(SELF_PHONE, { allowDirect: true, selfIds: SELF, knownKinds }).reason, 'self_chat');
});

test('archive_store allowDirect ingests 1:1 chats and migration 2 keeps version-1 groups', () => {
  const { dir, dbPath, open } = tempArchive(true);
  try {
    const seeded = new DatabaseSync(dbPath);
    seeded.exec(V1_SQL);
    seeded.prepare('INSERT INTO schema_version (version, applied_at) VALUES (1, 1)').run();
    seeded.prepare(`INSERT INTO chats (chat_id, kind, parent_community_id, name_enc, updated_at)
      VALUES (?, 'group', ?, NULL, 4242)`).run(GROUP, PARENT);
    seeded.prepare(`INSERT INTO sync_checkpoints
      (chat_id, earliest_ts, latest_ts, message_count, coverage, updated_at)
      VALUES (?, 10, 20, 0, 'partial', 4242)`).run(GROUP);
    seeded.close();

    const archive = open(true);
    assert.equal(archive.schemaVersion(), 2);
    assert.deepEqual(
      rawCount(dbPath, 'SELECT COUNT(*) AS n FROM schema_version WHERE version IN (1, 2)'),
      2,
    );
    const kept = archive.listChats({ type: 'group' });
    assert.equal(kept.length, 1);
    assert.equal(kept[0].chatId, GROUP);
    assert.equal(kept[0].kind, 'group');
    assert.equal(kept[0].parentCommunityId, PARENT);
    assert.equal(archive.getCheckpoint(GROUP).earliestTs, 10);

    const phone = { key: { remoteJid: PHONE, id: 'D1' }, message: { conversation: 'synthetic-needle-1' }, timestamp: 100 };
    const lid = { key: { remoteJid: LID, id: 'L1' }, message: { conversation: 'synthetic-needle-2' }, timestamp: 110 };
    const group = { key: { remoteJid: GROUP, id: 'G1' }, message: { conversation: 'synthetic-group-1' }, timestamp: 120 };
    assert.equal(archive.recordMessages([phone, lid, group]).written, 3);
    assert.equal(archive.recordMessages([phone, lid]).written, 2, 're-ingest is accepted');
    assert.equal(archive.countMessages(PHONE), 1, 're-ingest does not duplicate a direct row');
    assert.equal(archive.countMessages(LID), 1);
    assert.equal(archive.listMessages(PHONE).messages[0].message.conversation, 'synthetic-needle-1');
    assert.equal(archive.listMessages(LID).messages[0].message.conversation, 'synthetic-needle-2');
    assert.equal(archive.searchMessages('synthetic-needle-1').messages[0].chatId, PHONE);
    assert.equal(archive.searchMessages('synthetic-needle-2', { chatId: LID }).messages.length, 1);

    assert.equal(archive.upsertChat({ chatId: PHONE, name: 'synthetic-name-phone', kind: 'community' }).stored, true);
    assert.equal(archive.upsertChat({ chatId: LID, name: 'synthetic-name-lid', kind: 'community_announce' }).stored, true);
    const direct = archive.listChats({ type: 'direct' });
    assert.deepEqual(direct.map(c => c.chatId), [PHONE, LID]);
    assert.deepEqual(direct.map(c => c.kind), ['direct', 'direct']);
    assert.equal(direct.find(c => c.chatId === PHONE).name, 'synthetic-name-phone');
    assert.equal(archive.listChats({ type: 'group' }).some(c => c.chatId === GROUP), true);
    assert.equal(archive.recordMessages([
      { key: { remoteJid: '15550001111@c.us', id: 'C' }, message: { conversation: 'no' }, timestamp: 1 },
      { key: { remoteJid: 'status@broadcast', id: 'S' }, message: { conversation: 'no' }, timestamp: 1 },
      { key: { remoteJid: SELF_PHONE, id: 'ME' }, message: { conversation: 'no' }, timestamp: 1 },
      { key: { remoteJid: '15550001111:12@s.whatsapp.net', id: 'DEV' }, message: { conversation: 'no' }, timestamp: 1 },
    ]).written, 0);
    archive.close();

    const off = open(false);
    assert.equal(off.schemaVersion(), 2);
    assert.equal(off.isInScope(PHONE), false);
    assert.equal(off.isInScope(LID), false);
    assert.equal(off.isInScope(GROUP), true);
    assert.equal(off.listMessages(PHONE), null);
    assert.equal(off.listMessages(LID), null);
    assert.equal(off.searchMessages('synthetic-needle-1', { chatId: PHONE }), null);
    assert.equal(off.searchMessages('synthetic-needle-2', { chatId: LID }), null);
    assert.equal(off.searchMessages('synthetic-needle-1').messages.length, 0);
    assert.equal(off.getMessage({ remoteJid: PHONE, id: 'D1' }), null);
    assert.equal(off.getMessage({ remoteJid: LID, id: 'L1' }), null);
    assert.equal(off.countMessages(PHONE), 0);
    assert.equal(off.getCheckpoint(PHONE), null);
    assert.deepEqual(off.listChats().map(c => c.chatId), [GROUP]);
    assert.deepEqual(off.listChats({ type: 'direct' }), []);
    assert.deepEqual(off.syncStatus().map(c => c.chatId), [GROUP]);
    assert.equal(off.recordMessages([phone]).refused.direct_message, 1);
    assert.equal(off.upsertChat({ chatId: PHONE, name: 'again' }).reason, 'direct_message');
    assert.equal(off.listMessages(GROUP).messages[0].message.conversation, 'synthetic-group-1');
    assert.equal(off.getMessage({ remoteJid: GROUP, id: 'G1' }).conversation, 'synthetic-group-1');
    assert.equal(off.listChats({ type: 'group' })[0].parentCommunityId, PARENT);
    assert.equal(rawCount(dbPath, 'SELECT COUNT(*) AS n FROM chats WHERE chat_id = ?', PHONE), 1);
    assert.equal(rawCount(dbPath, 'SELECT COUNT(*) AS n FROM messages WHERE remote_jid = ?', LID), 1);
    off.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function appDeps(archive, extras = {}) {
  const auth = createAuth({ enabled: true, sendEnabled: false, tokens: { read: READ, operator: OPER } });
  return {
    auth,
    deps: {
      getSock: () => null,
      getConnectionState: () => 'connected',
      messageQueue: [],
      messageStore: { remember() {}, get() {} },
      sendWithTimeout() {},
      trackSentMessageId() {},
      rememberSentMessage() {},
      formatOutgoingMessage: x => x,
      splitLongMessage: x => [x],
      sleep: async () => {},
      chunkDelayMs: 0,
      sendReadReceipts: false,
      scriptHash: 'x',
      auth,
      archive,
      v1Enabled: true,
      ...extras,
    },
  };
}

async function serve(archive, extras) {
  const { deps } = appDeps(archive, extras);
  const app = createBridgeApp(deps);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function request(base, url, token, options = {}) {
  const res = await fetch(base + url, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...options.headers },
  });
  const text = await res.text();
  let body = text;
  try { body = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, body, text };
}

test('/v1 serves direct chats only while allowDirect is on', async () => {
  const { dir, open } = tempArchive(true);
  const archive = open(true);
  archive.recordMessages([
    { key: { remoteJid: PHONE, id: 'D1' }, message: { conversation: 'synthetic-needle-1' }, timestamp: 100 },
    { key: { remoteJid: LID, id: 'L1' }, message: { conversation: 'synthetic-needle-2' }, timestamp: 110 },
    { key: { remoteJid: GROUP, id: 'G1' }, message: { conversation: 'synthetic-group-1' }, timestamp: 120 },
  ]);
  const on = await serve(archive);
  try {
    const listed = await request(on.base, '/v1/chats?type=direct', READ);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.chats.map(c => c.chatId), [PHONE, LID]);
    assert.deepEqual((await request(on.base, '/v1/chats?type=group', READ)).body.chats.map(c => c.chatId), [GROUP]);
    const messages = await request(on.base, `/v1/messages?chat_id=${encodeURIComponent(PHONE)}`, READ);
    assert.equal(messages.status, 200);
    assert.equal(messages.body.messages[0].message.conversation, 'synthetic-needle-1');
    assert.equal((await request(on.base, `/v1/messages?chat_id=${encodeURIComponent(LID)}`, READ)).status, 200);
    const search = await request(on.base, '/v1/search?q=synthetic-needle-1', READ);
    assert.equal(search.body.messages.length, 1);
    assert.equal(search.body.messages[0].chatId, PHONE);
    const status = await request(on.base, '/v1/sync/status', READ);
    assert.ok(status.body.chats.some(c => c.chatId === PHONE));
    assert.ok(status.body.chats.some(c => c.chatId === GROUP));
  } finally {
    await on.close();
  }

  archive.close();
  const offArchive = open(false);
  const off = await serve(offArchive);
  try {
    for (const id of [PHONE, LID]) {
      const messages = await request(off.base, `/v1/messages?chat_id=${encodeURIComponent(id)}`, READ);
      assert.equal(messages.status, 403, id);
      assert.equal(messages.body.error, 'out_of_scope', id);
      const search = await request(off.base, `/v1/search?q=synthetic-needle-1&chat_id=${encodeURIComponent(id)}`, READ);
      assert.equal(search.status, 403, id);
      assert.equal(search.body.error, 'out_of_scope', id);
      const backfill = await request(off.base, '/v1/sync/backfill', OPER, {
        method: 'POST', body: JSON.stringify({ chat_id: id }),
      });
      assert.equal(backfill.status, 403, id);
      assert.equal(backfill.body.error, 'out_of_scope', id);
    }
    assert.deepEqual((await request(off.base, '/v1/chats', READ)).body.chats.map(c => c.chatId), [GROUP]);
    assert.deepEqual((await request(off.base, '/v1/chats?type=direct', READ)).body.chats, []);
    assert.equal((await request(off.base, '/v1/search?q=synthetic-needle-1', READ)).body.messages.length, 0);
    assert.equal((await request(off.base, '/v1/search?q=synthetic-needle-2', READ)).body.messages.length, 0);
    const status = await request(off.base, '/v1/sync/status', READ);
    assert.deepEqual(status.body.chats.map(c => c.chatId), [GROUP]);
    const group = await request(off.base, `/v1/messages?chat_id=${encodeURIComponent(GROUP)}`, READ);
    assert.equal(group.status, 200);
    assert.equal(group.body.messages[0].message.conversation, 'synthetic-group-1');
    assert.deepEqual((await request(off.base, '/v1/chats?type=group', READ)).body.chats.map(c => c.chatId), [GROUP]);
  } finally {
    await off.close();
    offArchive.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const SOCKET_REFUSED = [
  'readMessages', 'sendReceipt', 'sendReceipts', 'sendReadReceipt', 'sendMessage',
  'sendPresenceUpdate', 'presenceSubscribe', 'chatModify', 'updateMediaMessage', 'relayMessage',
];

function recordingSocket() {
  const calls = [];
  const sock = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return (...args) => {
        calls.push(prop);
        if (SOCKET_REFUSED.includes(prop)) throw new Error(`refused socket call ${prop}`);
        if (prop === 'fetchMessageHistory') return 'REQ-1';
        throw new Error(`unexpected socket call ${prop}`);
      };
    },
  });
  return { sock, calls };
}

test('live and history paths archive DM JIDs and call only fetchMessageHistory', async () => {
  const { dir, dbPath, open } = tempArchive(true);
  const { sock, calls } = recordingSocket();
  const archive = open(true);
  try {
    const sync = createHistorySync({
      store: archive, getSock: () => sock, paceMs: 0, responseTimeoutMs: 30, retries: 0, sleep: async () => {},
    });
    const phoneMsg = {
      key: { remoteJid: PHONE, id: 'D1', fromMe: false },
      message: { conversation: 'synthetic-needle-1' },
      messageTimestamp: 100,
    };
    const first = sync.ingestHistory({
      chats: [
        { id: PHONE, name: 'synthetic-name-phone' },
        { id: LID, name: 'synthetic-name-lid' },
        { id: SELF_PHONE, name: 'synthetic-self' },
      ],
      messages: [
        phoneMsg,
        { key: { remoteJid: LID, id: 'L1', fromMe: false }, message: { conversation: 'synthetic-needle-2' }, messageTimestamp: 110 },
        { key: { remoteJid: SELF_PHONE, id: 'ME', fromMe: false }, message: { conversation: 'synthetic-self' }, messageTimestamp: 120 },
      ],
    });
    assert.equal(first.written, 2);
    assert.equal(first.refused.self_chat, 1);
    sync.ingestHistory({ messages: [phoneMsg] });
    assert.equal(archive.countMessages(PHONE), 1);
    const named = archive.listChats({ type: 'direct' });
    assert.equal(named.find(c => c.chatId === PHONE).name, 'synthetic-name-phone');
    assert.equal(named.find(c => c.chatId === LID).name, 'synthetic-name-lid');
    assert.equal(named.length, 2, 'phone JID and LID stay separate chats');

    sync.ingestReactions([
      { key: { remoteJid: PHONE, id: 'D1' }, reaction: { text: 'ok', senderTimestampMs: 5_000 } },
      { key: { remoteJid: SELF_PHONE, id: 'ME' }, reaction: { text: 'no', senderTimestampMs: 5_000 } },
    ]);
    assert.equal(rawCount(dbPath, 'SELECT COUNT(*) AS n FROM events WHERE remote_jid = ?', PHONE), 1);
    assert.equal(rawCount(dbPath, 'SELECT COUNT(*) AS n FROM events WHERE remote_jid = ?', SELF_PHONE), 0);

    const logged = [];
    const live = archiveLiveMessage(archive, {
      key: { remoteJid: PHONE, id: 'D2', fromMe: false },
      message: { conversation: 'synthetic-needle-3' },
      messageTimestamp: 130,
    }, (code) => logged.push(code));
    assert.equal(live.written, 1);
    assert.deepEqual(logged, []);
    const boom = { recordMessages() { const err = new Error('synthetic-needle-1'); err.code = 'ERR_ARCHIVE'; throw err; } };
    assert.equal(archiveLiveMessage(boom, phoneMsg, (code) => logged.push(code)), undefined);
    assert.deepEqual(logged, ['ERR_ARCHIVE']);
    assert.deepEqual(calls, [], 'live ingest and history ingest do not touch the socket');

    const backfill = await sync.backfill(PHONE, { pages: 1 });
    assert.equal(backfill.timedOut, true);
    assert.deepEqual(calls, ['fetchMessageHistory']);

    calls.length = 0;
    const { sock: getSockTarget, calls: getCalls } = recordingSocket();
    const on = await serve(archive, { getSock: () => getSockTarget });
    try {
      for (const url of [
        '/v1/chats',
        '/v1/chats?type=direct',
        `/v1/messages?chat_id=${encodeURIComponent(PHONE)}`,
        `/v1/messages?chat_id=${encodeURIComponent(LID)}`,
        '/v1/search?q=synthetic-needle-1',
        '/v1/sync/status',
      ]) {
        assert.equal((await request(on.base, url, READ)).status, 200, url);
      }
      assert.deepEqual(getCalls, [], '/v1 GETs make no socket calls');
      assert.deepEqual(calls, [], 'the backfill socket stays idle during /v1 GETs');
    } finally {
      await on.close();
    }
  } finally {
    archive.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const denied = tempArchive(false);
  const deniedSock = recordingSocket();
  const store = denied.open(false);
  try {
    const sync = createHistorySync({
      store, getSock: () => deniedSock.sock, paceMs: 0, responseTimeoutMs: 30, retries: 0, sleep: async () => {},
    });
    const result = sync.ingestHistory({
      chats: [{ id: PHONE, name: 'synthetic-name-phone' }],
      messages: [{ key: { remoteJid: PHONE, id: 'D1' }, message: { conversation: 'synthetic-needle-1' }, messageTimestamp: 100 }],
    });
    assert.equal(result.written, 0);
    assert.equal(result.refused.direct_message, 1);
    sync.ingestReactions([{ key: { remoteJid: LID, id: 'L1' }, reaction: { text: 'x', senderTimestampMs: 5_000 } }]);
    assert.equal((await sync.backfill(PHONE)).reason, 'out_of_scope');
    assert.equal((await sync.backfill(LID)).reason, 'out_of_scope');
    assert.deepEqual(deniedSock.calls, []);
    assert.equal(store.countMessages(PHONE), 0);
    const live = archiveLiveMessage(store, {
      key: { remoteJid: PHONE, id: 'D9' }, message: { conversation: 'synthetic-needle-1' }, messageTimestamp: 1,
    });
    assert.equal(live.written, 0);
    assert.equal(live.refused.direct_message, 1);
  } finally {
    store.close();
    rmSync(denied.dir, { recursive: true, force: true });
  }
});

test('no read or send helpers in the archive path, and POST /read is a no-op when receipts are off', async () => {
  const forbidden = /readMessages|sendReceipt|sendReadReceipt|sendMessage|sendPresenceUpdate|chatModify/;
  for (const name of ['live_ingest.js', 'scope_filter.js', 'archive_store.js', 'history_sync.js']) {
    assert.doesNotMatch(source(name), forbidden, name);
  }
  const http = source('http_app.js');
  const start = http.indexOf('if (v1Enabled && !auth.enabled)');
  const end = http.indexOf('\n  return app;');
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(http.slice(start, end), forbidden, 'v1 section');

  const calls = [];
  const sock = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return () => {
        calls.push(prop);
        if (prop === 'readMessages') throw new Error('readMessages was called');
      };
    },
  });
  const auth = createAuth({ enabled: false, sendEnabled: false, tokens: {} });
  const app = createBridgeApp({
    getSock: () => sock,
    getConnectionState: () => 'connected',
    messageQueue: [],
    messageStore: { remember() {}, get() {} },
    sendWithTimeout() {},
    trackSentMessageId() {},
    rememberSentMessage() {},
    formatOutgoingMessage: x => x,
    splitLongMessage: x => [x],
    sleep: async () => {},
    chunkDelayMs: 0,
    sendReadReceipts: false,
    scriptHash: 'x',
    auth,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: { remoteJid: PHONE, id: 'D1', fromMe: false } }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { success: true, marked: false });
    assert.deepEqual(calls, []);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('/v1 does not expose session or auth files', async () => {
  const sessionRef = /useMultiFileAuthState|creds\.json|SESSION_DIR/;
  for (const name of ['archive_store.js', 'history_sync.js', 'live_ingest.js']) {
    assert.doesNotMatch(source(name), sessionRef, name);
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'wa-dm-session-'));
  const sessionDir = path.join(dir, 'session');
  mkdirSync(sessionDir);
  const canaries = {
    'creds.json': 'synthetic-canary-creds-9f3e1a',
    'app-state-sync-key-1.json': 'synthetic-canary-appstate-9f3e1a',
    'lid-mapping-1.json': 'synthetic-canary-lidmap-9f3e1a',
  };
  for (const [name, text] of Object.entries(canaries)) writeFileSync(path.join(sessionDir, name), text + '\n');
  const forbiddenBits = [...Object.values(canaries), sessionDir, 'creds.json', 'app-state-sync-key', 'lid-mapping'];

  const dbPath = path.join(dir, 'archive.db');
  const key = randomBytes(32);
  const archive = openArchive({ path: dbPath, getKey: () => key, allowDirect: true, selfIds: SELF });
  archive.recordMessages([
    { key: { remoteJid: PHONE, id: 'D1' }, message: { conversation: 'synthetic-needle-1' }, timestamp: 100 },
    { key: { remoteJid: GROUP, id: 'G1' }, message: { conversation: 'synthetic-group-1' }, timestamp: 120 },
  ]);
  const latch = createKillLatch(path.join(dir, 'kill.latch'), { enabled: true });
  const backfilled = [];
  const { sock, calls } = recordingSocket();
  const on = await serve(archive, {
    getSock: () => sock,
    killLatch: latch,
    historySync: {
      isRunning: () => false,
      stop() {},
      async backfill(chatId) { backfilled.push(chatId); return { started: false, reason: 'no_anchor' }; },
    },
  });

  const nasty = [
    '../session/creds.json',
    '..\\session\\creds.json',
    'session/creds.json',
    '/session/creds.json',
    '....//session/creds.json',
    '..%2Fsession%2Fcreds.json',
    '%2e%2e%2fsession%2fcreds.json',
    '%252e%252e%252fsession%252fcreds.json',
    path.join(sessionDir, 'creds.json'),
    path.join(sessionDir, 'app-state-sync-key-1.json'),
    path.join(sessionDir, 'lid-mapping-1.json'),
    `${PHONE}/../../session/creds.json`,
  ];

  function assertClean(text, label) {
    for (const bit of forbiddenBits) {
      assert.equal(text.includes(bit), false, `${label} contains ${bit}`);
    }
  }

  try {
    const urls = [
      '/v1/chats',
      '/v1/chats?type=direct',
      '/v1/chats?type=group',
      '/v1/chats?type=channel',
      '/v1/chats?type=community',
      `/v1/messages?chat_id=${encodeURIComponent(PHONE)}`,
      `/v1/messages?chat_id=${encodeURIComponent(GROUP)}`,
      '/v1/search?q=synthetic-needle-1',
      '/v1/search?q=synthetic-canary-creds-9f3e1a',
      '/v1/sync/status',
      '/v1/messages?chat_id=..%2Fsession%2Fcreds.json',
      '/v1/messages?chat_id=%2e%2e%2fsession%2fcreds.json',
      '/v1/messages?chat_id=%252e%252e%252fsession%252fcreds.json',
      '/v1/search?q=synthetic-needle-1&chat_id=..%2Fsession%2Fcreds.json',
      '/v1/search?q=%2e%2e%2fsession%2fcreds.json&chat_id=%2e%2e%2fsession%2flid-mapping-1.json',
      '/v1/chats?type=..%2Fsession%2Fcreds.json',
    ];
    for (const id of nasty) {
      urls.push(`/v1/messages?chat_id=${encodeURIComponent(id)}`);
      urls.push(`/v1/search?q=synthetic-needle-1&chat_id=${encodeURIComponent(id)}`);
      urls.push(`/v1/chats?type=${encodeURIComponent(id)}`);
    }
    for (const url of urls) {
      const res = await request(on.base, url, READ);
      assertClean(res.text, url);
    }
    for (const id of [GROUP, PHONE, ...nasty]) {
      const res = await request(on.base, '/v1/sync/backfill', OPER, {
        method: 'POST', body: JSON.stringify({ chat_id: id }),
      });
      assertClean(res.text, `backfill ${id}`);
    }
    for (const url of ['/v1/operator/kill', '/v1/operator/unlatch']) {
      const res = await request(on.base, url, OPER, { method: 'POST', body: '{}' });
      assertClean(res.text, url);
    }
    assert.deepEqual(backfilled, [GROUP, PHONE], 'traversal chat ids never reach backfill');
    // Operator kill closes the socket. Nothing else on the socket is called.
    assert.deepEqual(calls, ['end']);
    for (const canary of Object.values(canaries)) {
      assert.equal(archive.searchMessages(canary).messages.length, 0, canary);
    }
  } finally {
    await on.close();
    archive.close();
  }

  for (const name of readdirSync(dir)) {
    if (!name.startsWith('archive.db')) continue;
    const bytes = readFileSync(path.join(dir, name));
    for (const bit of forbiddenBits) {
      assert.equal(bytes.includes(Buffer.from(bit)), false, `${name} stores ${bit}`);
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test('setSelfIds keeps self-chat out of scope once the own JIDs are known (allowDirect on)', () => {
  const { dir, open } = tempArchive(true, []);
  const archive = open(true);
  try {
    // Before the socket is open the own JIDs are unknown, so name them as the bridge does at connect.
    archive.setSelfIds([SELF_PHONE.replace('@', ':3@'), SELF_LID, undefined, null]);
    const result = archive.recordMessages([
      { key: { remoteJid: SELF_PHONE, id: 'S1' }, message: { conversation: 'synthetic-self' }, timestamp: 1 },
      { key: { remoteJid: SELF_LID, id: 'S2' }, message: { conversation: 'synthetic-self' }, timestamp: 2 },
      { key: { remoteJid: PHONE, id: 'D1' }, message: { conversation: 'synthetic-needle-1' }, timestamp: 3 },
    ]);
    assert.equal(result.written, 1);
    assert.equal(result.refused.self_chat, 2);
    assert.deepEqual(archive.listChats({ type: 'direct' }).map(c => c.chatId), [PHONE]);
  } finally {
    archive.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a read-only token cannot reach any send, edit, typing or read-receipt route, and the socket stays idle', async () => {
  const { dir, open } = tempArchive(true);
  const archive = open(true);
  archive.recordMessages([{ key: { remoteJid: PHONE, id: 'D1' }, message: { conversation: 'synthetic-needle-1' }, timestamp: 1 }]);
  const { sock, calls } = recordingSocket();
  const write = ['/send', '/edit', '/send-media', '/send-poll', '/send-location', '/typing', '/read'];
  const probe = async (base, token) => {
    for (const route of write) {
      const res = await request(base, route, token, { method: 'POST', body: JSON.stringify({
        chatId: PHONE, message: 'x', key: { remoteJid: PHONE, id: 'D1', fromMe: false } }) });
      assert.ok([401, 403].includes(res.status), `${route} -> ${res.status}`);
    }
  };
  try {
    // Only a read token configured: nobody holds a send token, and the send gate is closed.
    const readOnly = createAuth({ enabled: true, sendEnabled: false, tokens: { read: READ } });
    const a = await serve(archive, { auth: readOnly, getSock: () => sock, v1Enabled: true, sendReadReceipts: false });
    try {
      await probe(a.base, READ);
      assert.equal((await request(a.base, '/v1/chats?type=direct', READ)).body.chats.length, 1);
      assert.equal((await request(a.base, '/v1/operator/kill', READ, { method: 'POST', body: '{}' })).status, 403);
    } finally { await a.close(); }
    // Read + operator tokens (no send token): operator still cannot send.
    const both = createAuth({ enabled: true, sendEnabled: false, tokens: { read: READ, operator: OPER } });
    const b = await serve(archive, { auth: both, getSock: () => sock, v1Enabled: true, sendReadReceipts: false });
    try { await probe(b.base, OPER); } finally { await b.close(); }
    assert.deepEqual(calls, [], 'no socket call from any denied write attempt');
  } finally {
    archive.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
