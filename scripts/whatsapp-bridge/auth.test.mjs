// Auth middleware: scope separation, 401 vs 403, the send gate, and fail-closed config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuth, loadAuthConfig, parseBearer } from './auth.js';

const READ = 'r'.repeat(40);
const SEND = 's'.repeat(40);
const OPER = 'o'.repeat(40);

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set(name, value) { this.headers[name] = value; return this; },
  };
}

// Run a middleware chain. Reports whether the request reached the handler.
function run(chain, authorization) {
  const res = fakeRes();
  const req = { headers: authorization === undefined ? {} : { authorization } };
  for (const mw of chain) {
    let passed = false;
    mw(req, res, () => { passed = true; });
    if (!passed) return { res, reached: false };
  }
  return { res, reached: true };
}

function authOn({ sendEnabled = false } = {}) {
  return createAuth({
    enabled: true,
    sendEnabled,
    tokens: { read: READ, send: SEND, operator: OPER },
  });
}

test('auth off: every guard passes and the send gate does not apply', () => {
  const auth = createAuth({ enabled: false, sendEnabled: false, tokens: {} });
  assert.equal(run([auth.guard('read')], undefined).reached, true);
  assert.equal(run(auth.writeGuards, undefined).reached, true);
});

test('missing or malformed Authorization is 401 missing_token with a Bearer challenge', () => {
  const auth = authOn();
  for (const header of [undefined, '', 'Basic abc', 'Bearer', 'Bearer ', `Bearer ${READ} extra`]) {
    const { res, reached } = run([auth.guard('read')], header);
    assert.equal(reached, false, String(header));
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, 'missing_token');
    assert.equal(res.headers['WWW-Authenticate'], 'Bearer');
  }
});

test('an unknown token is 401 invalid_token and never echoes the token', () => {
  const auth = authOn();
  const { res, reached } = run([auth.guard('read')], `Bearer ${'x'.repeat(40)}`);
  assert.equal(reached, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error, 'invalid_token');
  assert.equal(JSON.stringify(res.body).includes('xxxx'), false);
});

test('a token that shares a long prefix with a configured token is rejected', () => {
  const auth = authOn();
  const { res, reached } = run([auth.guard('read')], `Bearer ${READ.slice(0, 39)}X`);
  assert.equal(reached, false);
  assert.equal(res.statusCode, 401);
});

test('the read token reaches read routes and is 403 on send routes', () => {
  const auth = authOn({ sendEnabled: true });
  assert.equal(run([auth.guard('read')], `Bearer ${READ}`).reached, true);
  const onWrite = run(auth.writeGuards, `Bearer ${READ}`);
  assert.equal(onWrite.reached, false);
  assert.equal(onWrite.res.statusCode, 403);
  assert.equal(onWrite.res.body.error, 'insufficient_scope');
});

test('the operator token is separate: it does not satisfy read or send', () => {
  const auth = authOn({ sendEnabled: true });
  assert.equal(run([auth.guard('read')], `Bearer ${OPER}`).res.body.error, 'insufficient_scope');
  assert.equal(run(auth.writeGuards, `Bearer ${OPER}`).res.body.error, 'insufficient_scope');
  assert.equal(run([auth.guard('operator')], `Bearer ${OPER}`).reached, true);
});

test('a write route with no token is 401, not the send gate 403', () => {
  const auth = authOn({ sendEnabled: false });
  const { res, reached } = run(auth.writeGuards, undefined);
  assert.equal(reached, false);
  assert.equal(res.statusCode, 401);
});

test('the send gate is disabled by default: a valid send token gets 403 send_disabled', () => {
  const auth = authOn({ sendEnabled: false });
  const { res, reached } = run(auth.writeGuards, `Bearer ${SEND}`);
  assert.equal(reached, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'send_disabled');
});

test('with the send gate open, a valid send token reaches the write handler', () => {
  const auth = authOn({ sendEnabled: true });
  assert.equal(run(auth.writeGuards, `Bearer ${SEND}`).reached, true);
});

test('loadAuthConfig: send gate defaults to off and tokens are read from their own env vars', () => {
  const cfg = loadAuthConfig({
    BRIDGE_AUTH_REQUIRED: 'true',
    BRIDGE_TOKEN_READ: READ,
    BRIDGE_TOKEN_SEND: SEND,
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.sendEnabled, false);
  assert.deepEqual(Object.keys(cfg.tokens).sort(), ['read', 'send']);
  assert.equal(loadAuthConfig({ BRIDGE_AUTH_REQUIRED: 'true', BRIDGE_TOKEN_READ: READ, BRIDGE_SEND_ENABLED: 'yes' }).sendEnabled, true);
});

test('loadAuthConfig fails closed: auth on with no token, a short token, or shared tokens', () => {
  assert.throws(() => loadAuthConfig({ BRIDGE_AUTH_REQUIRED: '1' }), /no BRIDGE_TOKEN_/);
  assert.throws(() => loadAuthConfig({ BRIDGE_AUTH_REQUIRED: '1', BRIDGE_TOKEN_READ: 'short' }), /at least 32/);
  assert.throws(
    () => loadAuthConfig({ BRIDGE_AUTH_REQUIRED: '1', BRIDGE_TOKEN_READ: READ, BRIDGE_TOKEN_SEND: READ }),
    /distinct per scope/,
  );
});

test('loadAuthConfig with auth off ignores tokens and never throws', () => {
  const cfg = loadAuthConfig({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.sendEnabled, false);
  assert.deepEqual(cfg.tokens, {});
});

test('parseBearer accepts only a single Bearer token', () => {
  assert.equal(parseBearer(`Bearer ${READ}`), READ);
  assert.equal(parseBearer(`  Bearer ${READ}  `), READ);
  assert.equal(parseBearer(`bearer ${READ}`), null, 'scheme is case-sensitive, as sent by the gateway');
  assert.equal(parseBearer(undefined), null);
});
