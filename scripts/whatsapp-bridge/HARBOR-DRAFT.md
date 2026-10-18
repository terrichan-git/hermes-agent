# Harbor supervision draft — bridge2 (DRAFT ONLY, not installed)

Design documentation for vault#658. Nothing here has been loaded, installed, enabled or
applied to the Mac. Changing Harbor (including autostart), restarting bridge2 or enabling any
flag needs Terri's separate GO after the final config review.

## What exists today (from the 2026-10-15 read-only pre-check)

- Harbor entry **"WhatsApp MY Bridge"** supervises bridge2 on `127.0.0.1:3001`, `autostart: false`.
  This draft does **not** change that entry or its autostart setting.
- bridge2 runs `bridge.js --port 3001 --session ~/.hermes/whatsapp/session-main --mode bot`
  from the live checkout `~/.hermes/hermes-agent`. bridge1 (`--port 3000`, session
  `~/.hermes/whatsapp/session`) is the inactive SG account and is out of scope.

## Proposed entry shape (for review)

- executable: the pinned Node 26 binary Hermes already uses (record the exact path and version)
- arguments: `bridge.js --port 3001 --session ~/.hermes/whatsapp/session-main --mode bot`
  — **keep the existing session path.** A different session dir has no credentials and would
  force a QR relink, which is not approved.
- working directory: `<hermes-agent checkout>/scripts/whatsapp-bridge`
- bind/port: `127.0.0.1:3001` only
- user: Terri's unprivileged user, never root
- stdout/stderr: owner-only (0600) files in the profile log dir, rotated with a hard cap;
  the bridge never logs tokens, keys or message bodies
- environment: minimal `PATH` plus profile paths. Every phase-1/2 flag explicitly off:

```text
BRIDGE_ARCHIVE_ENABLED=0
BRIDGE_AUTH_REQUIRED=0
BRIDGE_SEND_ENABLED=0
BRIDGE_DM_INGEST_ENABLED=0
BRIDGE_HISTORY_SYNC_ENABLED=0
BRIDGE_V1_API_ENABLED=0
BRIDGE_KILL_LATCH_ENABLED=0
BRIDGE_KEYCHAIN_ENABLED=0
BRIDGE_PERMISSIONS_HARDENING=0
```

- When the latch is later enabled, set an explicit per-bridge path, e.g.
  `BRIDGE_KILL_LATCH_PATH=~/.hermes/whatsapp/bridge2.kill.latch`. The default (`kill.latch`
  beside the session dir) resolves to `~/.hermes/whatsapp/kill.latch` for **both** bridges,
  because both session dirs share the parent `~/.hermes/whatsapp`. The same is true of the
  default `archive.db` (no path setting yet) and `keychain.json` locations (see ARCHIVE-PHASE2.md).
- Tokens and the archive key come from the macOS Keychain (`BRIDGE_KEYCHAIN_ENABLED=1`,
  backend `macos`), never from the plist or Harbor JSON.

## Supervisor and kill-latch interaction

- One supervisor path only: Harbor (or launchd under it) restarts the process; the bridge
  itself only reconnects the socket. No second restart loop.
- The supervisor must not fight the latch. While the latch file exists the bridge stays up
  but idle (no socket, no sync, writes refused), so a plain restart is harmless, but any
  `KeepAlive`-style restart should go through a latch-aware wrapper that exits 0 without
  starting Node while the latch exists. That keeps a latched bridge from flapping.
- Clearing the latch never restarts anything by itself; the operator restarts bridge2
  explicitly after a separate decision.

## Sample launchd shape (illustrative only, do not install)

```xml
<!-- com.hermes.whatsapp.bridge2.plist — DRAFT, not installed, RunAtLoad false -->
<key>ProgramArguments</key>
<array>
  <string>/path/to/latch-aware-wrapper</string> <!-- exits 0 if the latch file exists -->
  <string>/path/to/node</string>
  <string>bridge.js</string><string>--port</string><string>3001</string>
  <string>--session</string><string>/Users/USER/.hermes/whatsapp/session-main</string>
  <string>--mode</string><string>bot</string>
</array>
<key>RunAtLoad</key><false/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
```
