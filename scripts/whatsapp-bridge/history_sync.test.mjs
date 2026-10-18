// vault#658 phase 2: history sync and backfill against a real temp archive and a fake
// Baileys socket. fetchMessageHistory follows the rc13 contract: it returns a request id
// and the messages arrive later as a 'messaging-history.set' batch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { openArchive } from './archive_store.js';
import {
  createHistorySync, eventFromUpdate, eventFromReaction, chatFromGroupMetadata, HISTORY_SYNC_TYPE_ON_DEMAND,
} from './history_sync.js';

const GROUP = '120363012345678901@g.us';
const COMMUNITY = '120363099999999999@g.us';
const CHANNEL = '120363055555555555@newsletter';
const DM = '5550002222@s.whatsapp.net';
const msg = (id, jid = GROUP, ts = 100) => ({ key: { remoteJid: jid, id, fromMe: false }, message: { conversation: id }, messageTimestamp: ts });

function withArchive(fn) {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wa-hist-'));
    const archive = openArchive({ path: path.join(dir, 'archive.db'), getKey: () => randomBytes(32) });
    try { await fn(archive); } finally { archive.close(); rmSync(dir, { recursive: true, force: true }); }
  };
}

// A fake socket whose phone answers each on-demand request with the next scripted page.
function fakeSock(pages, { tagged = true } = {}) {
  const requests = [];
  const sock = {
    requests,
    sync: null,
    async fetchMessageHistory(count, key, tsMs) {
      const requestId = `REQ${requests.length + 1}`;
      requests.push({ count, key, tsMs, requestId });
      const page = pages.shift();
      if (page !== undefined && page !== 'timeout') {
        setImmediate(() => sock.sync.ingestHistory({
          syncType: HISTORY_SYNC_TYPE_ON_DEMAND,
          peerDataRequestSessionId: tagged ? requestId : undefined,
          messages: page,
        }));
      }
      return requestId;
    },
  };
  return sock;
}

function makeSync(archive, sock, opts = {}) {
  const sync = createHistorySync({ store: archive, getSock: () => sock, paceMs: 0, responseTimeoutMs: 50,
    retries: 0, sleep: async () => {}, ...opts });
  sock.sync = sync;
  return sync;
}

test('history batches are scoped before persist and idempotent', withArchive(async (archive) => {
  const sync = makeSync(archive, fakeSock([]));
  const batch = { chats: [{ id: GROUP, name: 'Team' }, { id: DM, name: 'Private' }],
    messages: [msg('A'), msg('B'), msg('P', DM)] };
  const first = sync.ingestHistory(batch);
  assert.equal(first.written, 2);
  assert.equal(first.refused.direct_message, 1);
  sync.ingestHistory(batch);
  assert.equal(archive.countMessages(GROUP), 2);
  assert.equal(archive.countMessages(DM), 0);
  assert.deepEqual(archive.listChats().map(c => c.chatId), [GROUP]);
}));

test('backfill uses the rc13 contract: (count, oldest key, oldest ts in ms), anchored on the oldest archived message', withArchive(async (archive) => {
  archive.recordMessages([{ key: msg('NEW').key, message: {}, timestamp: 500 }, { key: msg('MID').key, message: {}, timestamp: 300 }]);
  const sock = fakeSock([[msg('OLD1', GROUP, 200), msg('OLD2', GROUP, 150)], []]);
  const sync = makeSync(archive, sock);
  const result = await sync.backfill(GROUP, { pages: 5 });
  assert.equal(result.exhausted, true);
  assert.equal(sock.requests[0].count, 50);
  assert.deepEqual(sock.requests[0].key, { remoteJid: GROUP, id: 'MID', fromMe: false });
  assert.equal(sock.requests[0].tsMs, 300_000);
  assert.equal(sock.requests[1].key.id, 'OLD2', 'next page anchors on the new oldest message');
  assert.equal(archive.countMessages(GROUP), 4);
  assert.equal(archive.getCheckpoint(GROUP).coverage, 'caught_up');
  assert.equal(archive.getCheckpoint(GROUP).earliestTs, 150);
}));

test('backfill is bounded by maxPages and leaves coverage partial for resume', withArchive(async (archive) => {
  archive.recordMessages([{ key: msg('START').key, message: {}, timestamp: 1000 }]);
  const sock = fakeSock([[msg('P1', GROUP, 900)], [msg('P2', GROUP, 800)], [msg('P3', GROUP, 700)]]);
  const sync = makeSync(archive, sock, { maxPages: 2 });
  const result = await sync.backfill(GROUP, { pages: 99 });
  assert.equal(result.partial, true);
  assert.equal(sock.requests.length, 2);
  assert.equal(archive.getCheckpoint(GROUP).coverage, 'partial');
  // A later resume continues from the oldest archived message rather than starting over.
  const again = await sync.backfill(GROUP, { pages: 1 });
  assert.equal(again.partial, true);
  assert.equal(sock.requests[2].key.id, 'P2');
}));

test('a timeout is recorded as partial, never as exhaustion', withArchive(async (archive) => {
  archive.recordMessages([{ key: msg('START').key, message: {}, timestamp: 1000 }]);
  const sock = fakeSock(['timeout', 'timeout']);
  const sync = makeSync(archive, sock, { retries: 1 });
  const result = await sync.backfill(GROUP);
  assert.equal(result.timedOut, true);
  assert.equal(sock.requests.length, 2, 'one retry with backoff');
  const cp = archive.getCheckpoint(GROUP);
  assert.equal(cp.coverage, 'partial');
  assert.match(cp.lastError, /timed out/);
}));

test('an untagged ON_DEMAND batch still settles the single outstanding request', withArchive(async (archive) => {
  archive.recordMessages([{ key: msg('START').key, message: {}, timestamp: 1000 }]);
  const sock = fakeSock([[]], { tagged: false });
  const sync = makeSync(archive, sock);
  assert.equal((await sync.backfill(GROUP)).exhausted, true);
}));

test('empty channel history is partial with an unsupported marker, never caught_up', withArchive(async (archive) => {
  archive.recordMessages([{ key: msg('C1', CHANNEL).key, message: {}, timestamp: 1000 }]);
  const sync = makeSync(archive, fakeSock([[]]));
  await sync.backfill(CHANNEL);
  assert.equal(archive.getCheckpoint(CHANNEL).coverage, 'partial');
}));

test('backfill refuses DMs, needs an anchor, reports unsupported sockets and is single-worker', withArchive(async (archive) => {
  const sock = fakeSock([]);
  const sync = makeSync(archive, sock);
  assert.equal((await sync.backfill(DM)).reason, 'out_of_scope');
  assert.equal((await sync.backfill(GROUP)).reason, 'no_anchor');
  assert.equal(sock.requests.length, 0);
  const bare = createHistorySync({ store: archive, getSock: () => ({}) });
  archive.recordMessages([{ key: msg('X').key, message: {}, timestamp: 10 }]);
  assert.equal((await bare.backfill(GROUP)).reason, 'unsupported');
  assert.equal(archive.getCheckpoint(GROUP).coverage, 'unsupported');

  const slow = fakeSock(['timeout']);
  const one = makeSync(archive, slow, { responseTimeoutMs: 200 });
  const first = one.backfill(GROUP);
  assert.equal((await one.backfill(GROUP)).reason, 'already_running');
  one.stop();
  assert.equal((await first).stopped, true);
}));

test('live ingest continues while a backfill is waiting for the phone', withArchive(async (archive) => {
  archive.recordMessages([{ key: msg('START').key, message: {}, timestamp: 1000 }]);
  const sock = fakeSock(['timeout']);
  const sync = makeSync(archive, sock, { responseTimeoutMs: 100 });
  const work = sync.backfill(GROUP);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sync.isRunning(), true);
  archive.recordMessages([{ key: msg('LIVE', GROUP, 2000).key, message: {}, timestamp: 2000 }]);
  assert.equal(archive.countMessages(GROUP), 2);
  await work;
}));

test('kill latch stops a running backfill and blocks all history writes', withArchive(async (archive) => {
  archive.recordMessages([{ key: msg('START').key, message: {}, timestamp: 1000 }]);
  let latched = false;
  const sock = fakeSock(['timeout', 'timeout']);
  const sync = makeSync(archive, sock, { isBlocked: () => latched, responseTimeoutMs: 1000, retries: 1 });
  const work = sync.backfill(GROUP);
  await new Promise(resolve => setImmediate(resolve));
  latched = true;
  sync.stop();
  const result = await work;
  assert.equal(result.stopped, true);
  assert.equal(sock.requests.length, 1, 'no further network requests after latch');
  assert.equal(archive.getCheckpoint(GROUP).coverage, 'partial');
  assert.equal((await sync.backfill(GROUP)).reason, 'latched');
  assert.equal(sync.ingestHistory({ messages: [msg('AFTER')] }).written, 0);
  sync.ingestReactions([{ key: msg('START').key, reaction: { text: 'x', senderTimestampMs: 5000 } }]);
  assert.equal(archive.countMessages(GROUP), 1);
}));

test('edits, deletes and reactions are classified to the rc13 event shapes', () => {
  assert.equal(eventFromUpdate({ key: {}, update: { message: null, messageStubType: 1 } }).kind, 'delete');
  assert.equal(eventFromUpdate({ key: {}, update: { message: { editedMessage: { message: {} } }, messageTimestamp: 5 } }).kind, 'edit');
  assert.equal(eventFromUpdate({ key: {}, update: { pollUpdates: [] } }), null);
  assert.equal(eventFromUpdate({ key: {}, update: { status: 3 } }), null, 'delivery status is not an archive event');
  const reaction = eventFromReaction({ key: msg('T').key, reaction: { text: '👍', senderTimestampMs: 7_000 } });
  assert.equal(reaction.kind, 'reaction');
  assert.equal(reaction.timestamp, 7);
});

test('update, reaction and group events reach the store scope-filtered', withArchive(async (archive) => {
  const sync = makeSync(archive, fakeSock([]));
  sync.ingestUpdates([
    { key: msg('E').key, update: { message: { editedMessage: { message: { conversation: 'new' } } } } },
    { key: msg('D', DM).key, update: { message: null, messageStubType: 1 } },
  ]);
  sync.ingestReactions([{ key: msg('E').key, reaction: { text: 'x', senderTimestampMs: 1000 } }]);
  sync.ingestGroups([
    { id: COMMUNITY, subject: 'Parent', isCommunity: true },
    { id: GROUP, subject: 'Child', linkedParent: COMMUNITY },
    { id: DM, subject: 'nope' },
  ]);
  const chats = archive.listChats();
  assert.deepEqual(chats.map(c => [c.chatId, c.kind, c.parentCommunityId]),
    [[GROUP, 'group', COMMUNITY], [COMMUNITY, 'community', null]]);
  assert.deepEqual(archive.listChats({ type: 'community' }).map(c => c.chatId), [COMMUNITY]);
  // A partial groups.update (no subject, no community flag) keeps the stored name and kind.
  sync.ingestGroups([{ id: COMMUNITY, announce: true }]);
  const parent = archive.listChats({ type: 'community' })[0];
  assert.equal(parent.name, 'Parent');
  assert.deepEqual(chatFromGroupMetadata({ id: COMMUNITY, isCommunityAnnounce: true }).kind, 'community_announce');
}));
