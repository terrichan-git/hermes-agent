#!/usr/bin/env node
// Local kill latch for the WhatsApp bridge (vault#658). Works without the HTTP API.
//
//   node kill-latch.mjs set|clear|status [--session <session dir>]
//
// The latch path resolves exactly as bridge.js does: BRIDGE_KILL_LATCH_PATH if set,
// otherwise kill.latch beside the session directory (default ~/.hermes/whatsapp/session).
// Pass the same --session the bridge runs with. Setting the latch only writes a file;
// it never starts, stops or restarts any process.
import path from 'node:path';
import { createKillLatch } from './kill_latch.js';

const args = process.argv.slice(2);
const command = args[0];
const sessionIdx = args.indexOf('--session');
const sessionDir = sessionIdx !== -1 && args[sessionIdx + 1]
  ? args[sessionIdx + 1]
  : path.join(process.env.HOME || '~', '.hermes', 'whatsapp', 'session');
const filePath = process.env.BRIDGE_KILL_LATCH_PATH || path.join(path.dirname(sessionDir), 'kill.latch');
const latch = createKillLatch(filePath, { enabled: true });

if (command === 'set') { latch.latch('local-cli'); console.log(`latched: ${filePath}`); }
else if (command === 'clear') { latch.unlatch(); console.log(`cleared: ${filePath}`); }
else if (command === 'status') { console.log(JSON.stringify({ path: filePath, ...latch.status() })); }
else { console.error('usage: node kill-latch.mjs set|clear|status [--session <dir>]'); process.exitCode = 2; }
