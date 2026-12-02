/**
 * Durable archive for in-scope WhatsApp chats (vault#658 phase 1).
 *
 * Storage: node:sqlite (built into Node, no native dependency). Each sensitive
 * value (message payload, chat name, checkpoint error) is sealed with
 * AES-256-GCM before it reaches SQLite. Identifiers and timestamps stay
 * plaintext so the archive can be indexed and deduplicated; see
 * ARCHIVE-PHASE1.md for the exact plaintext list and what it leaks through
 * the WAL and temp files.
 *
 * Writes: every batch runs inside one BEGIN IMMEDIATE transaction. node:sqlite
 * is synchronous, so writes are also serialised within the process.
 *
 * The store re-applies the scope filter on every write and read. Direct
 * chats are stored and served only when `allowDirect` is set (default
 * false). With the option off, a direct row already on disk is unreadable
 * again: lists, search and getMessage omit it.
 */

import { DatabaseSync } from 'node:sqlite';
import { closeSync, chmodSync, existsSync, mkdirSync, openSync } from 'fs';
import pathModule from 'node:path';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';
import { classifyChatJid } from './scope_filter.js';

const COVERAGE_STATES = ['syncing', 'caught_up', 'partial', 'unsupported', 'failed'];
const EVENT_KINDS = ['edit', 'delete', 'reaction'];
const COMMUNITY_KINDS = ['community', 'community_announce'];

// Sealed-field format: [version:1][iv:12][tag:16][ciphertext]. Version 1 is AES-256-GCM.
const SEAL_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_CHECK_PLAINTEXT = 'hermes-archive-key-check-v1';

// Forward-only migrations. Append new entries; never edit a shipped one.
const MIGRATIONS = [
  {
    version: 1,
    sql: `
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
    `,
  },
  {
    // SQLite cannot ALTER a CHECK. Rebuild chats so kind may also be 'direct'.
    // No other table references chats (foreign_keys is ON). Do not edit migration 1.
    version: 2,
    sql: `
      CREATE TABLE chats_new (
        chat_id             TEXT PRIMARY KEY,
        kind                TEXT NOT NULL CHECK (kind IN ('group','channel','community','community_announce','unknown','direct')),
        parent_community_id TEXT,
        name_enc            BLOB,
        updated_at          INTEGER NOT NULL
      );
      INSERT INTO chats_new (chat_id, kind, parent_community_id, name_enc, updated_at)
        SELECT chat_id, kind, parent_community_id, name_enc, updated_at FROM chats;
      DROP TABLE chats;
      ALTER TABLE chats_new RENAME TO chats;
    `,
  },
];

/** Parse a 32-byte key from 64 hex characters. Returns null when the input is not a valid key. */
export function parseArchiveKeyHex(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}

function seal(key, plaintext, aad) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([SEAL_VERSION]), iv, cipher.getAuthTag(), body]);
}

function open(key, blob, aad) {
  const buf = Buffer.from(blob);
  if (buf.length < 1 + IV_BYTES + TAG_BYTES || buf[0] !== SEAL_VERSION) {
    throw new Error('archive field has an unknown format');
  }
  const iv = buf.subarray(1, 1 + IV_BYTES);
  const tag = buf.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
  const body = buf.subarray(1 + IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

// Baileys payloads hold Buffers, which JSON would flatten into {type,data} arrays.
// Encode them explicitly so the retry path gets bytes back.
function encodeJson(value) {
  // `this[key]` is the raw value; the replacer's second argument has already been through toJSON().
  return JSON.stringify(value, function replacer(key, current) {
    const raw = this[key];
    if (raw instanceof Uint8Array) return { $bytes: Buffer.from(raw).toString('base64') };
    return current;
  });
}

function decodeJson(text) {
  return JSON.parse(text, (key, value) => (
    value && typeof value === 'object' && typeof value.$bytes === 'string'
      ? Buffer.from(value.$bytes, 'base64')
      : value
  ));
}

function toEpochSeconds(ts) {
  const n = typeof ts === 'object' && ts !== null && typeof ts.toNumber === 'function' ? ts.toNumber() : Number(ts);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function participantOf(key) {
  return typeof key.participant === 'string' ? key.participant : '';
}

function validKey(key) {
  return key && typeof key.remoteJid === 'string' && key.remoteJid
    && typeof key.id === 'string' && key.id;
}

/**
 * Open (or create) the archive.
 *
 * @param {object} opts
 * @param {string} opts.path            Database file path.
 * @param {() => Buffer|null} opts.getKey  Key provider. Must return a 32-byte Buffer.
 * @param {string[]} [opts.selfIds]     The bridge's own JIDs, for self-chat refusal reasons.
 * @param {boolean} [opts.allowDirect]  Archive and serve 1:1 chats. Default false.
 *                                    Has effect only while the archive is open with it set.
 */
export function openArchive({ path, getKey, selfIds = [], hardenPermissions = false, allowDirect = false }) {
  if (typeof getKey !== 'function') throw new Error('archive key provider is required');
  const key = getKey();
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error('archive key is missing or invalid; refusing to open the archive');
  }

  if (hardenPermissions) {
    mkdirSync(pathModule.dirname(path), { recursive: true, mode: 0o700 });
    chmodSync(pathModule.dirname(path), 0o700);
  }
  // Create the file owner-only before SQLite writes into it.
  if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
  const db = new DatabaseSync(path);
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
  }
  db.exec('PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON; PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = ON;');
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
  }

  const store = new ArchiveStore(db, key, selfIds, allowDirect);
  try {
    store.migrate();
    store.checkKey();
  } catch (err) {
    db.close();
    throw err;
  }
  return store;
}

class ArchiveStore {
  #db;
  #key;
  #selfIds;
  #allowDirect;

  constructor(db, key, selfIds, allowDirect) {
    this.#db = db;
    this.#key = key;
    this.#selfIds = selfIds;
    this.#allowDirect = !!allowDirect;
  }

  /** Apply pending migrations, each in its own transaction. */
  migrate() {
    this.#db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
    const current = this.#db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_version').get().v;
    for (const migration of MIGRATIONS) {
      if (migration.version <= current) continue;
      this.#tx(() => {
        this.#db.exec(migration.sql);
        this.#db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)')
          .run(migration.version, Date.now());
      });
    }
  }

  /** Write a key-check value on first open; fail on any later open with a different key. */
  checkKey() {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = 'key_check'").get();
    if (!row) {
      this.#tx(() => {
        this.#db.prepare("INSERT INTO meta (key, value) VALUES ('key_check', ?)")
          .run(seal(this.#key, KEY_CHECK_PLAINTEXT, 'meta|key_check'));
      });
      return;
    }
    let ok = false;
    try {
      ok = open(this.#key, row.value, 'meta|key_check') === KEY_CHECK_PLAINTEXT;
    } catch {
      ok = false;
    }
    if (!ok) throw new Error('archive key does not match this database');
  }

  #tx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (err) {
      // The transaction may already be rolled back by SQLite after a constraint error.
      try { this.#db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  #knownKindsFor(chatId) {
    const row = this.#db.prepare('SELECT kind FROM chats WHERE chat_id = ?').get(chatId);
    return row ? new Map([[chatId, row.kind]]) : null;
  }

  /** Own JIDs (phone and LID), known once the socket is open. Keeps self-chat out of scope. */
  setSelfIds(ids) {
    this.#selfIds = (Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string' && id);
  }

  #scope(chatId) {
    return classifyChatJid(chatId, {
      selfIds: this.#selfIds,
      knownKinds: this.#knownKindsFor(chatId),
      allowDirect: this.#allowDirect,
    });
  }

  #seal(plaintext, aad) {
    return seal(this.#key, plaintext, aad);
  }

  #open(blob, aad) {
    return open(this.#key, blob, aad);
  }

  #ensureChat(chatId, kind, now) {
    this.#db.prepare(`
      INSERT INTO chats (chat_id, kind, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (chat_id) DO NOTHING
    `).run(chatId, kind, now);
  }

  /**
   * Set or update a chat's kind, parent community and name. Refused for out-of-scope chats.
   * @returns {{stored: boolean, reason?: string}}
   */
  upsertChat({ chatId, parentCommunityId = null, name = null, kind = undefined }) {
    const scope = this.#scope(chatId);
    if (!scope.inScope) return { stored: false, reason: scope.reason };
    // Group metadata may name a group a community or its announcement chat. Only an
    // @g.us id the scope filter already admits as a group-type chat can take those kinds.
    const storedKind = kind && COMMUNITY_KINDS.includes(kind) && scope.reason === 'group' ? kind : scope.kind;
    const now = Date.now();
    const nameEnc = name == null ? null : this.#seal(String(name), `chats|name|${chatId}`);
    this.#tx(() => {
      this.#db.prepare(`
        INSERT INTO chats (chat_id, kind, parent_community_id, name_enc, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (chat_id) DO UPDATE SET
          kind = excluded.kind,
          parent_community_id = COALESCE(excluded.parent_community_id, chats.parent_community_id),
          name_enc = COALESCE(excluded.name_enc, chats.name_enc),
          updated_at = excluded.updated_at
      `).run(chatId, storedKind, parentCommunityId, nameEnc, now);
    });
    return { stored: true };
  }

  /**
   * Upsert a batch of messages in one transaction. Dedup key is the full Baileys key
   * (remoteJid, id, participant, fromMe), so a repeated batch leaves row counts unchanged.
   *
   * @param {Array<{key: object, message: object, timestamp?: number|object}>} batch
   * @returns {{written: number, refused: Object<string, number>}}
   */
  recordMessages(batch) {
    const refused = {};
    let written = 0;
    const now = Date.now();
    this.#tx(() => {
      for (const item of batch || []) {
        const key = item?.key;
        if (!validKey(key)) {
          refused.malformed_key = (refused.malformed_key || 0) + 1;
          continue;
        }
        const scope = this.#scope(key.remoteJid);
        if (!scope.inScope) {
          refused[scope.reason] = (refused[scope.reason] || 0) + 1;
          continue;
        }
        this.#ensureChat(key.remoteJid, scope.kind, now);
        const participant = participantOf(key);
        const fromMe = key.fromMe ? 1 : 0;
        const ts = toEpochSeconds(item.timestamp);
        const aad = `messages|${key.remoteJid}|${key.id}|${participant}|${fromMe}`;
        const payloadEnc = this.#seal(encodeJson({ message: item.message ?? null, timestamp: ts }), aad);
        this.#db.prepare(`
          INSERT INTO messages (remote_jid, msg_id, participant, from_me, ts, payload_enc)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (remote_jid, msg_id, participant, from_me) DO UPDATE SET
            ts = excluded.ts,
            payload_enc = excluded.payload_enc
        `).run(key.remoteJid, key.id, participant, fromMe, ts, payloadEnc);
        this.#touchCheckpoint(key.remoteJid, ts, now);
        written += 1;
      }
    });
    return { written, refused };
  }

  #touchCheckpoint(chatId, ts, now) {
    this.#db.prepare(`
      INSERT INTO sync_checkpoints (chat_id, earliest_ts, latest_ts, message_count, coverage, updated_at)
      VALUES (?, ?, ?, 1, 'partial', ?)
      ON CONFLICT (chat_id) DO UPDATE SET
        earliest_ts = MIN(COALESCE(sync_checkpoints.earliest_ts, ?), ?),
        latest_ts = MAX(COALESCE(sync_checkpoints.latest_ts, ?), ?),
        message_count = (SELECT COUNT(*) FROM messages WHERE remote_jid = ?),
        updated_at = ?
    `).run(chatId, ts, ts, now, ts, ts, ts, ts, chatId, now);
  }

  /**
   * Record an edit, delete or reaction as an event. Events are never rewrites of the
   * message row. Re-recording the same event is a no-op.
   * @returns {{stored: boolean, reason?: string}}
   */
  recordEvent({ key, kind, timestamp, payload = null }) {
    if (!validKey(key)) return { stored: false, reason: 'malformed_key' };
    if (!EVENT_KINDS.includes(kind)) return { stored: false, reason: 'unknown_event_kind' };
    const scope = this.#scope(key.remoteJid);
    if (!scope.inScope) return { stored: false, reason: scope.reason };
    const participant = participantOf(key);
    const ts = toEpochSeconds(timestamp);
    const body = encodeJson(payload);
    // Keyed, so a low-entropy payload (say, a reaction emoji) cannot be confirmed
    // by hashing candidates against the stored event_key column.
    const eventKey = createHmac('sha256', this.#key)
      .update([kind, key.remoteJid, key.id, participant, ts, body].join('\u0001'))
      .digest('hex');
    const aad = `events|${eventKey}`;
    this.#tx(() => {
      this.#db.prepare(`
        INSERT OR IGNORE INTO events (event_key, remote_jid, msg_id, kind, ts, payload_enc)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(eventKey, key.remoteJid, key.id, kind, ts, this.#seal(body, aad));
    });
    return { stored: true };
  }

  /**
   * Set a chat's coverage state. A failure message is sealed before it is stored.
   * @returns {{stored: boolean, reason?: string}}
   */
  setCoverage(chatId, state, lastError = null) {
    if (!COVERAGE_STATES.includes(state)) return { stored: false, reason: 'unknown_coverage_state' };
    const scope = this.#scope(chatId);
    if (!scope.inScope) return { stored: false, reason: scope.reason };
    const now = Date.now();
    const errorEnc = lastError == null ? null : this.#seal(String(lastError), `sync_checkpoints|error|${chatId}`);
    this.#tx(() => {
      this.#db.prepare(`
        INSERT INTO sync_checkpoints (chat_id, message_count, coverage, last_error_enc, updated_at)
        VALUES (?, 0, ?, ?, ?)
        ON CONFLICT (chat_id) DO UPDATE SET
          coverage = excluded.coverage,
          last_error_enc = excluded.last_error_enc,
          updated_at = excluded.updated_at
      `).run(chatId, state, errorEnc, now);
    });
    return { stored: true };
  }

  /** Record that a chat contained a message type the archive does not store. */
  markUnsupported(chatId, marker) {
    const scope = this.#scope(chatId);
    if (!scope.inScope) return { stored: false, reason: scope.reason };
    this.#tx(() => {
      this.#db.prepare('INSERT OR IGNORE INTO unsupported_markers (chat_id, marker, seen_at) VALUES (?, ?, ?)')
        .run(chatId, String(marker), Date.now());
    });
    return { stored: true };
  }

  /**
   * Message content for Baileys' getMessage retry path. Returns null when the message is
   * absent or out of scope. With allowDirect off, a direct chat is out of scope here too.
   */
  getMessage(key) {
    if (!validKey(key)) return null;
    if (!this.#scope(key.remoteJid).inScope) return null;
    const participant = participantOf(key);
    const fromMe = key.fromMe ? 1 : 0;
    const row = this.#db.prepare(`
      SELECT payload_enc FROM messages
      WHERE remote_jid = ? AND msg_id = ? AND participant = ? AND from_me = ?
    `).get(key.remoteJid, key.id, participant, fromMe);
    if (!row) return null;
    const aad = `messages|${key.remoteJid}|${key.id}|${participant}|${fromMe}`;
    return decodeJson(this.#open(row.payload_enc, aad)).message;
  }

  countMessages(chatId) {
    if (!this.#scope(chatId).inScope) return 0;
    return this.#db.prepare('SELECT COUNT(*) AS n FROM messages WHERE remote_jid = ?').get(chatId).n;
  }

  /** The oldest archived message key and timestamp (seconds), the anchor for on-demand backfill. */
  oldestMessage(chatId) {
    if (!this.#scope(chatId).inScope) return null;
    const row = this.#db.prepare(`
      SELECT remote_jid, msg_id, participant, from_me, ts FROM messages
      WHERE remote_jid = ? AND ts > 0 ORDER BY ts ASC, msg_id ASC LIMIT 1
    `).get(chatId);
    if (!row) return null;
    const key = { remoteJid: row.remote_jid, id: row.msg_id, fromMe: !!row.from_me };
    if (row.participant) key.participant = row.participant;
    return { key, timestamp: row.ts };
  }

  isInScope(chatId) {
    return this.#scope(chatId).inScope;
  }

  getCheckpoint(chatId) {
    if (!this.#scope(chatId).inScope) return null;
    const row = this.#db.prepare('SELECT * FROM sync_checkpoints WHERE chat_id = ?').get(chatId);
    if (!row) return null;
    return {
      chatId,
      earliestTs: row.earliest_ts,
      latestTs: row.latest_ts,
      messageCount: row.message_count,
      coverage: row.coverage,
      lastError: row.last_error_enc
        ? this.#open(row.last_error_enc, `sync_checkpoints|error|${chatId}`)
        : null,
    };
  }

  listChats({ type } = {}) {
    const allowed = new Set(['group', 'channel', 'community', 'direct']);
    if (type != null && !allowed.has(type)) return [];
    const rows = this.#db.prepare(`
      SELECT c.chat_id, c.kind, c.parent_community_id, c.name_enc,
             s.earliest_ts, s.latest_ts, COALESCE(s.message_count, 0) AS message_count,
             COALESCE(s.coverage, 'partial') AS coverage
      FROM chats c LEFT JOIN sync_checkpoints s ON s.chat_id = c.chat_id
      ORDER BY c.chat_id
    `).all();
    return rows.filter(row => {
      if (!this.#scope(row.chat_id).inScope) return false;
      if (!type) return true;
      if (type === 'community') return row.kind === 'community' || row.kind === 'community_announce';
      return row.kind === type;
    }).map(row => ({
      chatId: row.chat_id,
      kind: row.kind,
      parentCommunityId: row.parent_community_id,
      name: row.name_enc ? this.#open(row.name_enc, `chats|name|${row.chat_id}`) : null,
      coverage: row.coverage,
      earliestTs: row.earliest_ts,
      latestTs: row.latest_ts,
      messageCount: row.message_count,
    }));
  }

  #decodeCursor(cursor) {
    if (!cursor) return null;
    try {
      const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      return Number.isInteger(value.ts) && typeof value.id === 'string' ? value : null;
    } catch { return null; }
  }

  #pageRows(rows, limit) {
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      page,
      nextCursor: hasMore && last
        ? Buffer.from(JSON.stringify({ ts: last.ts, id: last.msg_id }), 'utf8').toString('base64url')
        : null,
    };
  }

  listMessages(chatId, { before, after, cursor, limit = 100 } = {}) {
    if (!this.#scope(chatId).inScope) return null;
    const size = Math.max(1, Math.min(200, Number(limit) || 100));
    const decoded = this.#decodeCursor(cursor);
    if (cursor && !decoded) return { error: 'invalid_cursor' };
    const bound = value => value == null || value === '' ? null : Number(value);
    const beforeTs = bound(before);
    const afterTs = bound(after);
    if ((beforeTs !== null && !Number.isFinite(beforeTs)) || (afterTs !== null && !Number.isFinite(afterTs))) {
      return { error: 'invalid_range' };
    }
    const clauses = ['remote_jid = ?'];
    const params = [chatId];
    if (beforeTs !== null) { clauses.push('ts < ?'); params.push(beforeTs); }
    if (afterTs !== null) { clauses.push('ts > ?'); params.push(afterTs); }
    if (decoded) {
      clauses.push('(ts > ? OR (ts = ? AND msg_id > ?))');
      params.push(decoded.ts, decoded.ts, decoded.id);
    }
    const rows = this.#db.prepare(`
      SELECT remote_jid, msg_id, participant, from_me, ts, payload_enc FROM messages
      WHERE ${clauses.join(' AND ')} ORDER BY ts ASC, msg_id ASC LIMIT ?
    `).all(...params, size + 1);
    const { page, nextCursor } = this.#pageRows(rows, size);
    return { messages: page.map(row => {
      const aad = `messages|${row.remote_jid}|${row.msg_id}|${row.participant}|${row.from_me}`;
      const payload = decodeJson(this.#open(row.payload_enc, aad));
      return { chatId: row.remote_jid, messageId: row.msg_id, participant: row.participant || null,
        fromMe: !!row.from_me, timestamp: row.ts, message: payload.message };
    }), nextCursor };
  }

  searchMessages(query, { chatId, cursor, limit = 100 } = {}) {
    if (chatId && !this.#scope(chatId).inScope) return null;
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { messages: [], nextCursor: null };
    const chats = chatId ? [chatId] : this.listChats().map(chat => chat.chatId);
    const matches = [];
    for (const id of chats) {
      let pageCursor = null;
      do {
        const page = this.listMessages(id, { cursor: pageCursor, limit: 200 });
        if (!page || page.error) break;
        for (const message of page.messages) {
          if (JSON.stringify(message.message).toLowerCase().includes(q)) matches.push(message);
        }
        pageCursor = page.nextCursor;
      } while (pageCursor);
    }
    matches.sort((a, b) => a.timestamp - b.timestamp || a.messageId.localeCompare(b.messageId));
    const decoded = this.#decodeCursor(cursor);
    if (cursor && !decoded) return { error: 'invalid_cursor' };
    const remaining = decoded ? matches.filter(message => message.timestamp > decoded.ts
      || (message.timestamp === decoded.ts && message.messageId > decoded.id)) : matches;
    const size = Math.max(1, Math.min(200, Number(limit) || 100));
    const messages = remaining.slice(0, size);
    const last = messages.at(-1);
    return { messages, nextCursor: remaining.length > size && last
      ? Buffer.from(JSON.stringify({ ts: last.timestamp, id: last.messageId }), 'utf8').toString('base64url')
      : null };
  }

  syncStatus() {
    return this.listChats().map(({ chatId, coverage, earliestTs, latestTs, messageCount }) => ({
      chatId, coverage, earliestTs, latestTs, messageCount,
      gaps: coverage === 'caught_up' ? [] : ['history_not_complete'],
    }));
  }

  schemaVersion() {
    return this.#db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_version').get().v;
  }

  close() {
    this.#db.close();
  }
}
