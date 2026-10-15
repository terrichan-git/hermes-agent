// HTTP surface parity and auth enforcement.
// The app is built with a fake socket on an ephemeral loopback port. Nothing connects to WhatsApp.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createBridgeApp } from './http_app.js';
import { createAuth } from './auth.js';

const READ = 'r'.repeat(40);
const SEND = 's'.repeat(40);
const OPER = 'o'.repeat(40);
const GROUP = '120363012345678901@g.us';

let server;
let base;
let sock;
let connectionState;
let queue;
let auth;

function fakeSock() {
  const calls = [];
  return {
    calls,
    user: { id: '5550001111:1@s.whatsapp.net', lid: '99887766@lid' },
    async sendMessage(chatId, payload, options) {
      calls.push(['sendMessage', chatId, payload, options]);
      return { key: { id: `SENT${calls.length}`, remoteJid: chatId, fromMe: true } };
    },
    async sendPresenceUpdate(state, chatId) { calls.push(['sendPresenceUpdate', state, chatId]); },
    async readMessages(keys) { calls.push(['readMessages', keys]); },
    async groupMetadata(chatId) {
      calls.push(['groupMetadata', chatId]);
      return { subject: 'Team', participants: [{ id: '5550003333@s.whatsapp.net' }] };
    },
  };
}

function buildServer({ enabled = false, sendEnabled = false, tokens = {} } = {}) {
  auth = createAuth({ enabled, sendEnabled, tokens });
  const app = createBridgeApp({
    getSock: () => sock,
    getConnectionState: () => connectionState,
    messageQueue: queue,
    messageStore: { remember() {}, get() { return undefined; } },
    sendWithTimeout: (chatId, payload, options) => sock.sendMessage(chatId, payload, options),
    trackSentMessageId() {},
    rememberSentMessage() {},
    formatOutgoingMessage: m => m,
    splitLongMessage: m => [m],
    sleep: async () => {},
    chunkDelayMs: 0,
    sendReadReceipts: false,
    scriptHash: 'test-hash',
    auth,
  });
  return new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

beforeEach(() => {
  sock = fakeSock();
  connectionState = 'connected';
  queue = [];
});

afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
});

async function call(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

// Every route the bridge exposes, with a body that would succeed if it were allowed through.
const ROUTES = [
  ['GET', '/messages', undefined, 'read'],
  ['GET', '/health', undefined, 'read'],
  ['GET', `/chat/${encodeURIComponent(GROUP)}`, undefined, 'read'],
  ['POST', '/send', { chatId: GROUP, message: 'hi' }, 'send'],
  ['POST', '/edit', { chatId: GROUP, messageId: 'M1', message: 'hi' }, 'send'],
  ['POST', '/send-media', { chatId: GROUP, filePath: '/nonexistent/file.png' }, 'send'],
  ['POST', '/send-poll', { chatId: GROUP, question: 'q', options: ['a', 'b'] }, 'send'],
  ['POST', '/send-location', { chatId: GROUP, latitude: 1, longitude: 2 }, 'send'],
  ['POST', '/typing', { chatId: GROUP }, 'send'],
  ['POST', '/read', { key: { remoteJid: GROUP, id: 'M1', fromMe: false } }, 'send'],
];

test('flags off: /health reports the fields the gateway relies on, with no token', async () => {
  await buildServer();
  const r = await call('GET', '/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'connected');
  assert.equal(r.body.scriptHash, 'test-hash');
  assert.equal(typeof r.body.uptime, 'number');
  assert.equal(typeof r.body.queueLength, 'number');
  assert.equal(r.body.capabilities.outboundMentions, true);
});

test('flags off: /messages drains the queue exactly once', async () => {
  await buildServer();
  queue.push({ messageId: 'in1', chatId: GROUP, body: 'hello' });
  const first = await call('GET', '/messages');
  assert.deepEqual(first.body.map(m => m.messageId), ['in1']);
  const second = await call('GET', '/messages');
  assert.deepEqual(second.body, []);
});

test('flags off: /send returns the same success shape and sends through the socket', async () => {
  await buildServer();
  const r = await call('POST', '/send', { body: { chatId: GROUP, message: 'hello' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.equal(r.body.messageId, 'SENT1');
  assert.deepEqual(r.body.messageIds, ['SENT1']);
  assert.equal(sock.calls[0][0], 'sendMessage');
  assert.equal(sock.calls[0][1], GROUP);
});

test('flags off: input validation and disconnected states still answer as before', async () => {
  await buildServer();
  assert.equal((await call('POST', '/send', { body: { chatId: GROUP } })).status, 400);
  assert.equal((await call('POST', '/edit', { body: { chatId: GROUP, messageId: 'x' } })).status, 400);
  assert.equal((await call('POST', '/send-poll', { body: { chatId: GROUP, question: 'q' } })).status, 400);
  connectionState = 'disconnected';
  const r = await call('POST', '/send', { body: { chatId: GROUP, message: 'hi' } });
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'Not connected to WhatsApp');
  assert.equal(sock.calls.length, 0);
});

test('flags off: typing, read receipt opt-out and chat metadata behave as before', async () => {
  await buildServer();
  assert.equal((await call('POST', '/typing', { body: { chatId: GROUP } })).body.success, true);
  assert.deepEqual(sock.calls[0], ['sendPresenceUpdate', 'composing', GROUP]);
  const read = await call('POST', '/read', { body: { key: { remoteJid: GROUP, id: 'M1' } } });
  assert.deepEqual(read.body, { success: true, marked: false }, 'receipts are off by default');
  const chat = await call('GET', `/chat/${encodeURIComponent(GROUP)}`);
  assert.equal(chat.body.name, 'Team');
  assert.equal(chat.body.isGroup, true);
});

test('flags off: a non-loopback Host header is still refused', async () => {
  await buildServer();
  const port = server.address().port;
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/health', headers: { Host: 'attacker.example' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 400);
});

test('auth on: every route refuses a request with no token before touching the socket', async () => {
  await buildServer({ enabled: true, tokens: { read: READ, send: SEND } });
  for (const [method, path, body] of ROUTES) {
    const r = await call(method, path, { body });
    assert.equal(r.status, 401, `${method} ${path}`);
    assert.equal(r.body.error, 'missing_token', `${method} ${path}`);
  }
  assert.equal(sock.calls.length, 0);
  assert.equal(queue.length, 0);
});

test('auth on: read routes accept the read token, and refuse the send and operator tokens', async () => {
  await buildServer({ enabled: true, tokens: { read: READ, send: SEND, operator: OPER } });
  for (const [method, path, body, scope] of ROUTES.filter(r => r[3] === 'read')) {
    assert.equal((await call(method, path, { token: READ, body })).status, 200, `${method} ${path} with read token`);
    const wrong = await call(method, path, { token: SEND, body });
    assert.equal(wrong.status, 403, `${method} ${path} with send token`);
    assert.equal(wrong.body.error, 'insufficient_scope');
    assert.equal((await call(method, path, { token: OPER, body })).status, 403, `${method} ${path} with operator token`);
  }
});

test('auth on, send gate closed by default: every write route answers 403 send_disabled to a send token', async () => {
  await buildServer({ enabled: true, sendEnabled: false, tokens: { read: READ, send: SEND } });
  for (const [method, path, body] of ROUTES.filter(r => r[3] === 'send')) {
    const r = await call(method, path, { token: SEND, body });
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.equal(r.body.error, 'send_disabled', `${method} ${path}`);
    const withRead = await call(method, path, { token: READ, body });
    assert.equal(withRead.status, 403, `${method} ${path} with read token`);
    assert.equal(withRead.body.error, 'insufficient_scope');
  }
  assert.equal(sock.calls.length, 0, 'no write reaches the socket while the gate is closed');
});

test('auth on, send gate open: a send token reaches the write handler', async () => {
  await buildServer({ enabled: true, sendEnabled: true, tokens: { read: READ, send: SEND } });
  const r = await call('POST', '/send', { token: SEND, body: { chatId: GROUP, message: 'hi' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.equal(sock.calls.length, 1);
});
