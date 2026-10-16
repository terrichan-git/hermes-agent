# WhatsApp archive: phase 2 (vault#658)

Phase 2 adds mock-tested history ingestion, a scoped read API, a durable kill latch,
keychain-backed archive keys, and permissions hardening. Every feature flag below defaults
off. With all flags unset the phase-1 bridge behavior and route table are unchanged.

| Flag | Default | Effect |
|---|---:|---|
| `BRIDGE_HISTORY_SYNC_ENABLED` | off | With the archive enabled, requests full history, handles `messaging-history.set` and `messages.update`, and enables bounded operator backfill. |
| `BRIDGE_V1_API_ENABLED` | off | Registers `/v1/chats`, `/v1/messages`, `/v1/search`, `/v1/sync/status`, and operator control routes. |
| `BRIDGE_KILL_LATCH_ENABLED` | off | Enables the durable latch at `BRIDGE_KILL_LATCH_PATH` (default `kill.latch` beside the session directory). |
| `BRIDGE_KEYCHAIN_ENABLED` | off | Reads the archive key named by `BRIDGE_ARCHIVE_KEY_NAME` (default `BRIDGE_ARCHIVE_KEY`) from Keychain, falling back to `BRIDGE_ARCHIVE_KEY_HEX`. |
| `BRIDGE_PERMISSIONS_HARDENING` | off | Enforces owner-only archive/session-adjacent directories (`0700`) and files (`0600`). Archive SQLite files are always created `0600`. |

`BRIDGE_KEYCHAIN_BACKEND` may be `macos`, `file`, or `mock`; macOS defaults to the
`security` CLI provider, while Linux defaults to the file provider at
`BRIDGE_KEYCHAIN_FILE` (beside the session by default). Linux CI uses `mock` and never
invokes the macOS CLI. The provider never logs secret values.

History backfill is single-worker, page-bounded and paced. Checkpoint coverage moves through
`syncing` to `caught_up`, `partial`, `unsupported`, or `failed`. An empty channel result is
recorded as evidence and remains `partial`; it is never presented as complete. Live upserts
remain active while a backfill awaits. Scope filtering is applied by the store on every
history, update, and API path, so direct-message IDs are rejected regardless of
`BRIDGE_DM_INGEST_ENABLED`.

The latch may be set or cleared locally with `node kill-latch.mjs set|clear`, or through
operator-only `/v1/operator/kill` and `/v1/operator/unlatch`. While set, it survives restart,
blocks sends and history work, closes the current socket, and prevents reconnect scheduling.
Unlatching does not automatically reconnect; the operator or supervisor must restart the
bridge explicitly.

Still out of scope: approval receipts, SQLCipher/whole-file encryption, live WhatsApp E2E,
DM ingestion, claims of complete channel history, and Harbor installation.
