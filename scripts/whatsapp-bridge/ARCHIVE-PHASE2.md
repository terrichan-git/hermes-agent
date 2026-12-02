# WhatsApp archive: phase 2 (vault#658)

Phase 2 adds history sync and on-demand backfill, edit/delete/reaction events, a scoped
read API, a durable kill latch, keychain-backed archive keys and permissions hardening.
Every flag below defaults **off**. With all flags unset the bridge behaves exactly as phase 1
(and phase 1 as base `4097709b0c`): no new handlers, routes, files, network calls or modes.
Tested off-Mac with mocks only; nothing has run against a live WhatsApp session.

| Flag | Default | Effect |
|---|---:|---|
| `BRIDGE_HISTORY_SYNC_ENABLED` | off | Needs the archive. Sets `syncFullHistory: true`, archives `messaging-history.set` batches, `messages.update` edits/deletes, `messages.reaction`, and `groups.upsert/update` metadata (community kind and parent), and enables operator backfill. |
| `BRIDGE_V1_API_ENABLED` | off | Registers `/v1/*`. **Requires `BRIDGE_AUTH_REQUIRED`**; with auth off the bridge refuses to start. With the flag off, `/v1/*` is 404. |
| `BRIDGE_KILL_LATCH_ENABLED` | off | Enables the durable latch at `BRIDGE_KILL_LATCH_PATH` (default `kill.latch` beside the session dir). With the flag off a latch file is ignored. |
| `BRIDGE_KEYCHAIN_ENABLED` | off | Archive key from the keychain item `BRIDGE_ARCHIVE_KEY_NAME` (default `BRIDGE_ARCHIVE_KEY`), falling back to `BRIDGE_ARCHIVE_KEY_HEX`. |
| `BRIDGE_PERMISSIONS_HARDENING` | off | Session parent dir and session tree to 0700 dirs / 0600 files (symlinks skipped), again after each creds save; archive parent dir 0700. Archive db/-wal/-shm are 0600 whenever the archive is on. |

Other settings: `BRIDGE_KEYCHAIN_BACKEND` = `macos` (default on darwin) | `file` (default
elsewhere) | `mock`; `BRIDGE_KEYCHAIN_FILE` (file backend path, default `keychain.json` beside
the session dir).

## History sync and backfill (Baileys 7.0.0-rc13)

- `fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestampMs)` returns a request id; it
  sends a peer-data-operation request **to the account's own primary phone**, and the phone
  answers later with a `messaging-history.set` batch (`syncType` ON_DEMAND = 6) carrying
  `peerDataRequestSessionId`. All history batches share one scoped, idempotent write path.
- One worker; anchors on the oldest archived message for the chat (no anchor → `partial`,
  reason recorded); 50 messages/page, max 20 pages per request, paced, timeouts retried
  with capped exponential backoff. A timeout is `partial`, never exhaustion. An empty
  answer is `caught_up` for groups, but `partial` plus a `channel_history_empty` marker for
  channels. Errors are `failed` with a fixed message (no content).
- Correlation: by `peerDataRequestSessionId === requestId`; an untagged ON_DEMAND batch is
  matched to the single outstanding request. Whether the phone echoes the request id is
  **unverified until the empirical live test** (not approved yet).
- Live `messages.upsert` keeps archiving while a backfill waits. Self-chat, status and
  broadcast stay refused on every path. 1:1 chats are archived only when
  `BRIDGE_DM_INGEST_ENABLED` is on; see "1:1 chats (read-only)" below.
- With the flag on the socket also gets `shouldSyncHistoryMessage: () => true`, because the
  rc13 default silently drops `FULL` history batches. With the flag off the key is absent.
- rc13 sends `requireFullSync` only in the **pairing registration** node, and the desktop
  `webSubPlatform` only when `browser` is `['Mac OS', 'Desktop']` (the bridge uses
  `['Hermes Agent', 'Chrome', '120.0']`). So on the already-paired session, turning on
  `syncFullHistory` probably does not trigger a fresh full replay; on-demand backfill is the
  realistic path. Changing the browser identity or re-pairing is not approved.
- Not proven: whether this already-paired session replays old history with
  `syncFullHistory` on, how far back on-demand history reaches, and channel history
  behaviour. All need the empirical gate in vault#658 §2.

## /v1 read API

`GET /v1/chats?type=` (`group`, `channel`, `community`, or `direct`),
`GET /v1/messages?chat_id=&before=&after=&cursor=&limit=`,
`GET /v1/search?q=&chat_id=&cursor=&limit=`, `GET /v1/sync/status` (read token);
`POST /v1/sync/backfill`, `POST /v1/operator/kill`, `POST /v1/operator/unlatch` (operator
token). 200 rows/page max, opaque cursors, out-of-scope ids 403 on every route. `/v1` never
calls the socket: no read receipts, presence, reactions or view counts. Search decrypts
in-scope rows in memory (no plaintext index), so it is O(archive) per query.

## Kill latch

`node kill-latch.mjs set|clear|status [--session <dir>]` resolves the same path as
bridge.js. Operator routes do the same over HTTP. While latched: all write routes 503,
history work stops, the socket closes (within ~2 s for a CLI-set latch), and startup and
reconnect do not open a socket. Survives restarts. Cleared only explicitly; clearing does
not reconnect.

## Keychain

macOS provisioning (interactive prompt, so the value is not in argv or shell history):
`security add-generic-password -U -s hermes-whatsapp-bridge:BRIDGE_ARCHIVE_KEY -a "$USER" -w`.
The bridge only reads. Linux CI uses the `mock`/`file` backend and never calls `security`.
The file backend is plaintext at rest (0600) and is not intended for the Mac deployment.

## Known limits / still out of scope

Approval receipts and `POST /v1/send`; SQLCipher / whole-file encryption; live E2E and the
empirical backfill gate; merging a phone JID with its LID; complete channel history claims;
Harbor installation; Meta-warning auto-latch and alerting; disk-pressure pause; encrypted
backups; `chats.*` / `contacts.*` handling beyond group metadata. Default `archive.db`,
`kill.latch` and `keychain.json` paths sit beside the session dir, which bridge1 and bridge2
share (`~/.hermes/whatsapp`). Set `BRIDGE_KILL_LATCH_PATH` and `BRIDGE_KEYCHAIN_FILE` per
bridge before enabling; `archive.db` has no path setting yet (phase-1 design call #4), so
only one bridge sharing that parent may enable the archive.

## 1:1 chats (read-only)

`BRIDGE_DM_INGEST_ENABLED` defaults **off**. It takes effect only when
`BRIDGE_ARCHIVE_ENABLED` is also on. With both on, the archive stores 1:1 chats and `/v1`
serves them read-only. With the flag unset, behaviour stays phase 2: those chats are refused.

In scope: `<digits>@s.whatsapp.net` and `<digits>@lid` (local part is digits only, no device
suffix, case-sensitive). Still out of scope: self-chat, `status@broadcast`, broadcast lists,
`@c.us`, `hosted`, `hosted.lid`, and anything malformed or unknown. Groups and channels are
unchanged.

Self-chat is recognised from the bridge's own JIDs, which the archive learns when the socket
opens (`setSelfIds`), so notes-to-self are never archived.

A person may appear under both a phone JID and a LID JID. Those are two separate chats. The
archive does not merge them. Chat names are whatever history sync already passes to
`upsertChat`.

No new code sends messages, read receipts, presence, or reactions. While DM ingest is on,
`WHATSAPP_SEND_READ_RECEIPTS` is ignored so the bridge does not send read receipts. If both
are set, startup prints a one-line warning.

Recommended read-only deployment:

- `WHATSAPP_MODE=self-chat` (the default)
- no `BRIDGE_TOKEN_SEND`
- `BRIDGE_SEND_ENABLED` unset
- `BRIDGE_AUTH_REQUIRED=1` with `BRIDGE_TOKEN_READ` only
- `BRIDGE_V1_API_ENABLED=1`
- `BRIDGE_ARCHIVE_ENABLED=1`
- `BRIDGE_DM_INGEST_ENABLED=1`
- `WHATSAPP_SEND_READ_RECEIPTS` unset
