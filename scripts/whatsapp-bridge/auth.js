/**
 * Bearer-token auth for the bridge HTTP API (vault#658 phase 1).
 *
 * Three scopes, each granting only its own routes:
 *   read      GET routes (/messages, /chat/:id, /health)
 *   send      write routes (/send, /edit, /send-media, /send-poll, /send-location, /typing, /read)
 *   operator  reserved for later operator routes; no phase-1 route requires it
 *
 * Tokens are compared as SHA-256 digests with crypto.timingSafeEqual, so the
 * comparison time does not depend on how much of a token matches. Every
 * configured scope is checked on every request, with no early exit.
 *
 * When auth is off (the default), every guard passes through and the send gate
 * is not applied, so existing deployments see no change.
 */

import { createHash, timingSafeEqual } from 'crypto';

export const SCOPES = ['read', 'send', 'operator'];
const TOKEN_ENV = { read: 'BRIDGE_TOKEN_READ', send: 'BRIDGE_TOKEN_SEND', operator: 'BRIDGE_TOKEN_OPERATOR' };
const MIN_TOKEN_LENGTH = 32;

export function parseBool(value) {
  return typeof value === 'string' && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function digest(value) {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Extract the token from "Authorization: Bearer <token>". Returns null when absent or malformed. */
export function parseBearer(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer ([^\s]+)$/.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Read auth configuration from the environment and fail closed.
 * With auth on, at least one token must be configured, every token must be at least
 * 32 characters, and no two scopes may share a token.
 */
export function loadAuthConfig(env) {
  const enabled = parseBool(env.BRIDGE_AUTH_REQUIRED);
  const sendEnabled = parseBool(env.BRIDGE_SEND_ENABLED);
  const tokens = {};
  for (const scope of SCOPES) {
    const value = (env[TOKEN_ENV[scope]] || '').trim();
    if (value) tokens[scope] = value;
  }
  if (enabled) {
    if (Object.keys(tokens).length === 0) {
      throw new Error('BRIDGE_AUTH_REQUIRED is set but no BRIDGE_TOKEN_* is configured');
    }
    for (const scope of Object.keys(tokens)) {
      if (tokens[scope].length < MIN_TOKEN_LENGTH) {
        throw new Error(`${TOKEN_ENV[scope]} must be at least ${MIN_TOKEN_LENGTH} characters`);
      }
    }
    const distinct = new Set(Object.values(tokens));
    if (distinct.size !== Object.keys(tokens).length) {
      throw new Error('BRIDGE_TOKEN_* values must be distinct per scope');
    }
  }
  return { enabled, sendEnabled, tokens };
}

/**
 * Build the auth guards. Pass the result of loadAuthConfig.
 *
 * @returns {{
 *   enabled: boolean,
 *   guard: (scope: string) => Function,
 *   writeGuards: Function[],
 * }}
 *   guard(scope)      Express middleware requiring a token with that scope.
 *   writeGuards       Middleware array for write routes: send scope, then the send gate.
 */
export function createAuth({ enabled, sendEnabled, tokens }) {
  const digests = Object.entries(tokens || {}).map(([scope, value]) => [scope, digest(value)]);

  // Returns the set of scopes whose token matches. Compares against every configured
  // scope so timing does not reveal which one matched.
  function matchedScopes(presented) {
    const presentedDigest = digest(presented);
    const matched = new Set();
    for (const [scope, expected] of digests) {
      if (timingSafeEqual(presentedDigest, expected)) matched.add(scope);
    }
    return matched;
  }

  function guard(scope) {
    if (!SCOPES.includes(scope)) throw new Error(`unknown scope: ${scope}`);
    return function requireScope(req, res, next) {
      if (!enabled) return next();
      const presented = parseBearer(req.headers?.authorization);
      if (presented === null) {
        res.set('WWW-Authenticate', 'Bearer');
        return res.status(401).json({ error: 'missing_token' });
      }
      const matched = matchedScopes(presented);
      if (matched.size === 0) {
        res.set('WWW-Authenticate', 'Bearer');
        return res.status(401).json({ error: 'invalid_token' });
      }
      if (!matched.has(scope)) return res.status(403).json({ error: 'insufficient_scope' });
      return next();
    };
  }

  function sendGate(req, res, next) {
    if (!enabled) return next();
    if (!sendEnabled) return res.status(403).json({ error: 'send_disabled' });
    return next();
  }

  return {
    enabled,
    guard,
    writeGuards: [guard('send'), sendGate],
  };
}
