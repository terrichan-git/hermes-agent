# Harbor supervision draft — bridge2 (not installed)

This is design documentation only. Do not load, install, or enable it as part of phase 2.

Run a second bridge as `com.nous.hermes.whatsapp.bridge2`, alongside bridge1 on `127.0.0.1:3000`:

- executable: the Node 26 binary used by Hermes
- arguments: `bridge.js --port 3001 --session <profile>/whatsapp-bridge2/session`
- working directory: `scripts/whatsapp-bridge`
- bind/port: `127.0.0.1:3001`
- stdout/stderr: owner-only files in the profile log directory; do not log tokens or bodies
- environment: minimal `PATH` and profile paths; all Phase 2 flags explicitly `0`

Draft environment:

```text
BRIDGE_ARCHIVE_ENABLED=0
BRIDGE_HISTORY_SYNC_ENABLED=0
BRIDGE_V1_API_ENABLED=0
BRIDGE_KILL_LATCH_ENABLED=0
BRIDGE_KEYCHAIN_ENABLED=0
BRIDGE_PERMISSIONS_HARDENING=0
```

A future launchd plist should use `KeepAlive` only with a latch-aware wrapper. The wrapper
must exit successfully without launching Node while `kill.latch` exists, otherwise launchd
would fight the operator kill latch. Keep reconnection inside the bridge and process restart
inside Harbor/launchd; do not add a second process-restart loop. Use distinct session,
archive, latch, and keychain-file paths for bridge1 and bridge2.
