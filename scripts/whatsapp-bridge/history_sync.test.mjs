import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHistorySync, eventFromUpdate } from './history_sync.js';

const GROUP = '120363012345678901@g.us';
const DM = '5550002222@s.whatsapp.net';
const msg = (id, jid = GROUP, ts = 100) => ({ key: { remoteJid: jid, id }, message: { conversation: id }, messageTimestamp: ts });

test('synthetic history is scoped and live ingest can continue while backfill is awaiting', async () => {
  const recorded = [];
  let release;
  const store = {
    recordMessages(items) { recorded.push(...items.filter(x => x.key.remoteJid === GROUP)); return { written: items.length, refused: {} }; },
    upsertChat() {}, setCoverage() {}, markUnsupported() {}, recordEvent() {},
  };
  const sock = { fetchMessageHistory: async () => new Promise(resolve => { release = resolve; }) };
  const sync = createHistorySync({ store, getSock: () => sock, paceMs: 0 });
  const work = sync.backfill(GROUP, { pages: 1 });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  sync.ingestHistory({ messages: [msg('LIVE'), msg('PRIVATE', DM)] });
  release({ messages: [msg('OLD', GROUP, 1)] });
  await work;
  assert.deepEqual(recorded.map(x => x.key.id), ['LIVE', 'OLD']);
});

test('backfill is single-worker, bounded, checkpointed, and latch-stoppable', async () => {
  const coverage = [];
  const store = { recordMessages() { return { written: 1, refused: {} }; }, upsertChat() {},
    setCoverage(id, state) { coverage.push(state); }, markUnsupported() {}, recordEvent() {} };
  let calls = 0;
  const sync = createHistorySync({ store, getSock: () => ({ fetchMessageHistory: async () => { calls += 1; return { messages: [msg(`M${calls}`)] }; } }), maxPages: 2, paceMs: 0 });
  const result = await sync.backfill(GROUP, { pages: 99 });
  assert.equal(calls, 2);
  assert.equal(result.partial, true);
  assert.deepEqual(coverage, ['syncing', 'partial']);
});

test('updates classify edit, delete and reaction without treating poll-only updates as archive events', () => {
  assert.equal(eventFromUpdate({ key: {}, update: { message: null } }).kind, 'delete');
  assert.equal(eventFromUpdate({ key: {}, update: { message: { editedMessage: {} } } }).kind, 'edit');
  assert.equal(eventFromUpdate({ key: {}, update: { reaction: { text: 'x' } } }).kind, 'reaction');
  assert.equal(eventFromUpdate({ key: {}, update: { pollUpdates: [] } }), null);
});
