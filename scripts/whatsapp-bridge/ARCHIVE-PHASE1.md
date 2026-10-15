# WhatsApp archive: phase 1 (vault#658)

Phase 1 adds a durable, encrypted archive of in-scope WhatsApp chats, scope filtering,
bearer-token auth and a global send gate to the bridge. Every new behaviour sits behind a
flag that defaults OFF. With no new flag or env var set, `bridge.js` behaves as it did
before, and the bridge on :3000 is unaffected.

## What was added

| File | Purpose |
|---|---|
| `scope_filter.js` | Classifies a chat JID as in scope or not, before anything is persisted, logged or served. |
| `archive_store.js` | Encrypted SQLite archive: migrations, transactional batch writes, dedup, events, checkpoints. |
| `auth.js` | Bearer tokens with read / send / operator scopes, timing-safe comparison, send gate, fail-closed config. |
| `http_app.js` | The HTTP route table, moved out of `bridge.js` unchanged apart from injected dependencies and per-route auth guards. |
| `bridge.js` | Reads the flags, opens the archive, wires getMessage and the live-message archive pass-through. |
| `*.test.mjs` | Tests for each module, plus the HTTP parity tests (see Testing). |
| `package.json` | Direct dependencies pinned to the versions in `package-lock.json`. Adds `npm test`. |

## Flags and defaults

All flags are off by default. Secrets come from env only.

| Env var | Default | Effect |
|---|---|---|
| `BRIDGE_ARCHIVE_ENABLED` | off | Opens the archive at `archive.db` beside the session directory. Requires `BRIDGE_ARCHIVE_KEY_HEX`. If the key is missing or invalid the bridge exits and prints no key material. |
| `BRIDGE_ARCHIVE_KEY_HEX` | unset | 64 hex characters (32 bytes). Used for field encryption, the key check and event hashing. |
| `BRIDGE_AUTH_REQUIRED` | off | Every route requires a bearer token. The bridge refuses to start if no valid token is configured. |
| `BRIDGE_TOKEN_READ` / `BRIDGE_TOKEN_SEND` / `BRIDGE_TOKEN_OPERATOR` | unset | Tokens, at least 32 characters each, distinct per scope. |
| `BRIDGE_SEND_ENABLED` | off | Global send gate. Enforced only when `BRIDGE_AUTH_REQUIRED` is on. While closed, write routes return `403 send_disabled`. |
| `BRIDGE_DM_INGEST_ENABLED` | off | Read and logged as inert. Phase 1 does not ingest DMs, and the scope filter refuses them whatever this says. |

Auth-on behaviour: a missing or malformed `Authorization` header gets `401 missing_token`.
An unknown token gets `401 invalid_token`. A valid token with the wrong scope gets
`403 insufficient_scope`. A write route with a valid send token and the gate closed gets
`403 send_disabled`. The send gate is checked after the scope check, so an unauthenticated
write gets 401, not 403.

Routes: `GET /messages`, `GET /chat/:id` and `GET /health` need the read scope. `POST /send`,
`/edit`, `/send-media`, `/send-poll`, `/send-location`, `/typing` and `/read` need the send
scope and an open send gate. The operator scope is reserved. No phase-1 route requires it, and
it does not inherit read or send.

## Scope filter

Allowed: groups (`@g.us`, including community and announcement groups when the chats table
marks them so), and channels (`@newsletter`, numeric id only).

Refused, with a reason code: direct messages (`@s.whatsapp.net`, `@lid`, `@c.us`, `@hosted`,
`@hosted.lid`), self-chat (named when the bridge's own JID is known), `status@broadcast`,
broadcast lists (`@broadcast`), and anything else (`unknown_type`). Malformed input, including
whitespace, control characters, a second `@`, oversize input or a non-string, is refused as
`malformed`.

Matching is strict and case-sensitive. `120363…@G.US`, `…@g.us:3` and `…@g.us.s.whatsapp.net`
are refused, never normalised into scope. `scope_filter.test.mjs` covers the full matrix,
including LID and spoofed-looking ids.

The store applies the filter on every write and every read, so an unfiltered caller cannot
persist or serve a DM through it.

## getMessage contract

With the archive off, `getMessage` returns the same placeholder as before. With the archive
on, it returns the stored in-scope message, and returns the placeholder for anything missing,
out of scope, or undecryptable. It never returns DM content.

## Archive store

Tables (schema versions via `schema_version`; migrations are forward-only):

- `chats`: `chat_id`, `kind` (`group`, `channel`, `community`, `community_announce`, `unknown`), `parent_community_id`, `updated_at`, and `name_enc`.
- `messages`: dedup key `(remote_jid, msg_id, participant, from_me)`, with `ts` and `payload_enc`. A repeated batch leaves row counts unchanged.
- `sync_checkpoints`: per-chat `earliest_ts`, `latest_ts`, `message_count`, `coverage` (`syncing`, `caught_up`, `partial`, `unsupported`, `failed`), `updated_at`, and `last_error_enc`.
- `unsupported_markers`: `(chat_id, marker)` with `seen_at`.
- `events`: edits, deletes and reactions, recorded as events. Message rows are never rewritten. `event_key` is an HMAC, and the payload is in `payload_enc`.
- `meta`: a sealed key-check value. A wrong key fails at open.

Batch writes run in `BEGIN IMMEDIATE` transactions. node:sqlite is synchronous, so writes are serialised within the process.

Phase 1 wires live `messages.upsert` only. Edit, delete and reaction handling from `messages.update`
is not wired; the store method exists and is tested.

## Encryption: what is and is not protected

**Mode:** `node:sqlite` (built into Node, SQLite 3.53.4 on this Node) with AES-256-GCM on
individual fields. SQLCipher, via `better-sqlite3-multiple-ciphers`, was the preferred option,
but I could not fetch or vet it in this session, because npm registry access needs approval.
So no new dependency was added. Whole-file SQLCipher encryption would also hide the identifiers
listed below, and that is the main gap. Moving to SQLCipher is a follow-up.

**Sealed (AES-256-GCM, random 12-byte IV per field, 16-byte tag):**
- `messages.payload_enc`: the Baileys message content and timestamp, which hold text, media keys and captions.
- `chats.name_enc`, `sync_checkpoints.last_error_enc`, `events.payload_enc`, and `meta` key check.

Each sealed field's additional authenticated data names its row, so ciphertext copied from one
row fails to decrypt in another. A test checks this.

**Plaintext in the database file, WAL and the -shm file:**
- Chat and participant JIDs in `remote_jid`, `chat_id`, `participant` and `events.remote_jid`. These identify people, through phone numbers or LIDs, and groups.
- Message ids (`msg_id`) and `from_me`.
- Timestamps: `messages.ts`, `events.ts`, and checkpoint bounds and `updated_at`.
- Chat kind, parent community id, coverage state, unsupported-marker names, and message counts.
- `events.event_key`, an HMAC-SHA256 under the archive key. It is not brute-forceable without the key.

**WAL and temp.** WAL mode keeps recent writes in `archive.db-wal` until checkpoint. Those
writes hold the plaintext identifiers above, not message bodies. `secure_delete=ON` overwrites
freed pages. `temp_store=MEMORY` keeps temp tables out of temp files, but memory can still reach
swap.

**Files:** created owner-only (`0600`), including `-wal` and `-shm`.

**Not protected against:** another process running as the same user, which can read
`BRIDGE_ARCHIVE_KEY_HEX` from the environment; backups (Time Machine, copies of `~/.hermes`)
that capture the database together with wherever the key is stored; and swap.

**Other limits:** a single key is used for both AES-GCM and HMAC, with no derivation step.
There is no key rotation. Random IVs are fine at this scale, but GCM's per-key IV budget is
finite.

**Key:** from `BRIDGE_ARCHIVE_KEY_HEX` through an injected provider, and it must be 32 bytes.
Keychain storage is a later phase.

## Testing

- `scope_filter.test.mjs`: 5 tests, full JID-class matrix including LID and spoofed ids.
- `archive_store.test.mjs`: 15 tests: migrations, key validation, idempotent batch and dedup key,
  per-item refusal, scope refusal of DMs and self-chat, canary absent from the DB, WAL and -shm
  before and after close, wrong-key failure, Buffer round-trip, getMessage refusal of DM and
  self-chat, AAD row binding, keyed event hash, events, checkpoints and coverage, chat kind and
  unsupported markers.
- `auth.test.mjs`: 13 tests: auth off passthrough, 401 vs 403, scope separation, send gate
  default, fail-closed config, prefix rejection, Bearer parsing.
- `http_app.test.mjs`: 10 tests on an ephemeral loopback port with a fake socket and no WhatsApp
  connection. Flags-off parity for each route's response shape and the Host check. With auth on,
  every route refuses no-token requests before touching the socket. Read routes accept only the
  read token. Write routes refuse with `send_disabled` while the gate is closed, and no write
  reaches the socket.

Full run: `npm test` (`node --test *.test.mjs`), 65 tests, all passing. This includes the 22
existing tests.

## Not done (later phases)

- History sync and backfill. `syncFullHistory` is unchanged, and `messaging-history.set` is not handled.
- Channel ingestion beyond live `messages.upsert`. It is not verified that channel messages arrive there.
- Community parent linking from Baileys metadata. The `parent_community_id` column is written only by `upsertChat`.
- Edit, delete and reaction wiring from `messages.update`. The store method exists.
- The v1 read API.
- Approval receipts.
- Keychain key storage.
- A kill latch.
- Permissions tightening for the bridge process and launchd.
- Harbor.
- DM ingestion. The flag is inert and the scope filter refuses DMs.
- SQLCipher migration (see Encryption).
- Retry-path fidelity. `getMessage` returns the JSON round-tripped content. Baileys protobuf `Long`
  values are not restored as `Long` objects, so the retry path has not been checked against real
  Baileys.
- A live end-to-end run against a WhatsApp session. Nothing here was run against a real session.

## Library and side effects noticed

- `bridge.js` imports `@hapi/boom`, which is not declared in `package.json`. It is a transitive
  dependency and was already like that. Not changed here.
- Any edit to `bridge.js` changes `SCRIPT_HASH`. The gateway reports stale bridges by hash, so
  the next gateway-driven bridge restart will pick up this code. That is expected, and with the
  flags off the behaviour is the same, but it is a real restart.
- `node:sqlite` produced no warnings under Node 26.7.0 in these runs.
- The Host-header check and all route handlers moved into `http_app.js`. Any tooling that
  greps `bridge.js` for route strings will need updating.
- `archive.db` is created beside the session directory. Nothing in this phase reads or writes
  `~/.hermes/whatsapp`.
- Pinning `express` to 4.22.3 and `pino` to 9.14.0 is a no-op against the lockfile, since those
  are the versions already resolved.
