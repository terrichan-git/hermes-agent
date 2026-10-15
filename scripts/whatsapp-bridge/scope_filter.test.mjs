// Scope filter matrix. Every JID class the archive can meet, including LID and
// spoofed-looking ids. The archive must admit only what the matrix marks in scope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyChatJid, isInArchiveScope } from './scope_filter.js';

const SELF = ['5550001111@s.whatsapp.net', '99887766@lid'];

const IN_SCOPE = [
  ['120363012345678901@g.us', 'group'],
  ['1234567890-1234567890@g.us', 'group'],
  ['120363999999999999@newsletter', 'channel'],
];

const OUT_OF_SCOPE = [
  // Direct messages and LID-addressed chats.
  ['5550002222@s.whatsapp.net', 'direct_message'],
  ['123456789012345@lid', 'direct_message'],
  ['5550002222@c.us', 'direct_message'],
  ['5550002222@hosted', 'direct_message'],
  ['5550002222@hosted.lid', 'direct_message'],
  // Self-chat, using the bridge's own phone or LID identity.
  ['5550001111@s.whatsapp.net', 'self_chat'],
  ['5550001111:12@s.whatsapp.net', 'self_chat'],
  ['99887766@lid', 'self_chat'],
  // Status, broadcast lists.
  ['status@broadcast', 'status_broadcast'],
  ['5550002222@broadcast', 'broadcast_list'],
  // Spoofed-looking ids: an allowed server buried inside another one.
  ['120363012345678901@g.us.s.whatsapp.net', 'unknown_type'],
  ['120363012345678901@g.us@s.whatsapp.net', 'malformed'],
  ['5550002222@s.whatsapp.net@g.us', 'malformed'],
  ['5550002222@g.us.evil.example', 'unknown_type'],
  ['evil@newsletter.s.whatsapp.net', 'unknown_type'],
  // Case and separator games: strict, never normalised into scope.
  ['120363012345678901@G.US', 'unknown_type'],
  ['120363999999999999@NEWSLETTER', 'unknown_type'],
  ['120363012345678901@g.us:3', 'unknown_type'],
  ['abc@g.us', 'unknown_type'],
  ['120363@newsletter/', 'unknown_type'],
  // Whitespace, control characters, traversal-ish or oversized input.
  [' 120363012345678901@g.us', 'malformed'],
  ['120363012345678901@g.us\n', 'malformed'],
  ['120363\u0000012345678901@g.us', 'malformed'],
  ['', 'malformed'],
  ['no-at-sign', 'malformed'],
  ['120363012345678901@g.us@', 'malformed'],
  ['1'.repeat(200) + '@g.us', 'malformed'],
  // Non-string input must never reach a branch that trusts the value.
  [undefined, 'malformed'],
  [null, 'malformed'],
  [{ toString: () => '120363012345678901@g.us' }, 'malformed'],
  // Unknown server types.
  ['120363012345678901@unknown.server', 'unknown_type'],
];

test('in-scope JIDs are admitted with their kind', () => {
  for (const [jid, kind] of IN_SCOPE) {
    const r = classifyChatJid(jid, { selfIds: SELF });
    assert.equal(r.inScope, true, jid);
    assert.equal(r.kind, kind === 'group' ? 'group' : 'channel', jid);
    assert.equal(isInArchiveScope(jid, { selfIds: SELF }), true, jid);
  }
});

test('out-of-scope JIDs are refused with a reason and no kind', () => {
  for (const [jid, reason] of OUT_OF_SCOPE) {
    const r = classifyChatJid(jid, { selfIds: SELF });
    assert.equal(r.inScope, false, String(jid));
    assert.equal(r.kind, null, String(jid));
    assert.equal(r.reason, reason, String(jid));
    assert.equal(isInArchiveScope(jid, { selfIds: SELF }), false, String(jid));
  }
});

test('a self-chat LID with no selfIds configured is still refused as a DM', () => {
  assert.deepEqual(
    classifyChatJid('99887766@lid'),
    { inScope: false, kind: null, reason: 'direct_message' },
  );
});

test('known community and announcement groups keep their kind', () => {
  const knownKinds = new Map([
    ['120363012345678901@g.us', 'community'],
    ['120363022222222222@g.us', 'community_announce'],
    ['120363033333333333@g.us', 'direct_message'], // not a valid group kind, ignored
  ]);
  assert.deepEqual(
    classifyChatJid('120363012345678901@g.us', { knownKinds }),
    { inScope: true, kind: 'community', reason: 'group' },
  );
  assert.equal(classifyChatJid('120363022222222222@g.us', { knownKinds }).kind, 'community_announce');
  assert.equal(classifyChatJid('120363033333333333@g.us', { knownKinds }).kind, 'group');
});

test('a known kind never admits a JID the server rules refuse', () => {
  const knownKinds = new Map([['5550002222@s.whatsapp.net', 'community']]);
  assert.equal(classifyChatJid('5550002222@s.whatsapp.net', { knownKinds }).inScope, false);
});
