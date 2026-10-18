# vault#658 phase 2 brief (build only; flags OFF)

Work only under `scripts/whatsapp-bridge/`. Base is phase 1 (HEAD de69af5349). Do not touch public upstream. Do not push, open a PR, merge, or enable any flag. No live WhatsApp connection — mocks only.

## Must implement (behind new flags, all default OFF)

### 1. History sync and backfill
- Flag: `BRIDGE_HISTORY_SYNC_ENABLED` (default off).
- When on (and archive on): set Baileys `syncFullHistory: true`, handle `messaging-history.set` batches into the existing archive store with scope filter before persist; idempotent.
- Controlled `fetchMessageHistory` backfill worker: one worker, bounded pages, pacing/backoff, checkpoints in `sync_checkpoints`, coverage states already defined (`syncing`/`caught_up`/`partial`/`unsupported`/`failed`).
- Live `messages.upsert` must keep ingesting during backfill.
- Wire `messages.update` for edit/delete/reaction into existing store event methods (still scope-filtered).
- Community parent linking from metadata into `parent_community_id` when available.
- Channel path: mark partial/unsupported with evidence in coverage if mock shows empty; do not claim full channel history.
- DM ingest remains refused by scope filter; `BRIDGE_DM_INGEST_ENABLED` stays inert.
- All of the above must be testable with fake sock / synthetic history events — no real session.

### 2. /v1 read API
- Flag: `BRIDGE_V1_API_ENABLED` (default off). When off, no /v1 routes registered (or they 404).
- When on + auth rules as phase 1:
  - `GET /v1/chats?type=group|channel|community` — stable IDs, hierarchy, coverage; no private previews.
  - `GET /v1/messages?chat_id=&before=&after=&cursor=&limit=` — chrono, opaque cursor, max 200/page.
  - `GET /v1/search?q=&chat_id=&cursor=&limit=` — in-scope text search, max 200/page.
  - `GET /v1/sync/status` — per-chat coverage/watermarks, connection state, gaps.
  - Operator-only backfill/resume control (e.g. `POST /v1/sync/backfill`) requiring operator scope; not available to read token.
- Reject private/out-of-scope chat IDs server-side on every endpoint.
- Do not reuse destructive `GET /messages` dequeue as history API.
- Keep existing routes working; auth scopes unchanged (read for GET v1, operator for sync control).

### 3. Kill latch
- Flag: `BRIDGE_KILL_LATCH_ENABLED` (default off) for the feature wiring; latch file path configurable via `BRIDGE_KILL_LATCH_PATH` (default beside session dir, e.g. `kill.latch`).
- Authenticated operator kill route (e.g. `POST /v1/operator/kill`) plus a documented local CLI/script entry that sets a durable latch file.
- When latched: block sends, stop sync/network activity, disable automatic reconnect/restart loops in-process.
- Latch must survive process restart (file on disk). Clear only via explicit operator unlatch (separate route/command), never automatically.
- Tests with mocks: latch blocks send + stops sync worker; restart sees latch.

### 4. Keychain
- Flag: `BRIDGE_KEYCHAIN_ENABLED` (default off).
- Abstraction `keychain.js` with interface: `getSecret(name)`, `setSecret(name, value)` (set optional for tests).
- macOS Keychain provider (security CLI) behind the flag; **mock/file provider for tests and Linux** so `npm test` passes on this Linux box.
- When Keychain on, archive key may come from Keychain item `BRIDGE_ARCHIVE_KEY` (or named via env) instead of/in addition to `BRIDGE_ARCHIVE_KEY_HEX`; never log key material.
- Document that Linux CI uses the mock backend.

### 5. Permissions
- Flag: `BRIDGE_PERMISSIONS_HARDENING` (default off) or apply safe defaults that are no-ops when archive off.
- Ensure archive.db, -wal, -shm, latch file, and session-adjacent secrets are `0600` / owner-only dirs `0700` where created by this code.
- Avoid world-readable logs of tokens/bodies (redact already expected).
- Unit-test chmod on created files (mock fs where needed).

### 6. Harbor draft
- Add `HARBOR-DRAFT.md` (and optionally a sample plist/launchd snippet) describing how bridge2 on 127.0.0.1:3001 should be supervised: executable, cwd, env (flags OFF in the draft), port, label, alongside bridge1 :3000 — **draft only, do not install or enable**.
- No competing restart loops; note kill-latch interaction (supervisor must not fight the latch).

## Rules
- Match phase 1 style: ESM, node:test `*.test.mjs`, no new heavy deps unless unavoidable (prefer node builtins).
- Every new flag defaults OFF; with all unset, behaviour = phase 1.
- `npm test` must pass (fix any baseline failures you encounter if they are environmental/real bugs in tree).
- Update `ARCHIVE-PHASE1.md` with a short `ARCHIVE-PHASE2.md` documenting flags, defaults, and what is still out of scope (approval receipts, SQLCipher, live E2E, DM ingest).
- Do not invent live WhatsApp traffic. Mock Baileys sock events.

## Done criteria
1. New modules + tests for history sync/backfill, v1 API, kill latch, keychain, permissions.
2. Harbor draft markdown committed.
3. `npm test` all pass.
4. Stop. Do not git commit yourself unless asked — the orchestrator will commit.
