// vault#658 regression: evaluate bridge.js top-level setup (everything before "// Start")
// in a child process with a temp HOME and session, so a use-before-declaration
// (TDZ) error fails the suite. No socket is opened and no HTTP port is bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function evalSetup(extraEnv = {}) {
  const src = readFileSync(path.join(here, 'bridge.js'), 'utf8');
  const cut = src.indexOf('\n// Start\n');
  assert.ok(cut > 0, 'bridge.js must keep its "// Start" marker');
  const probe = path.join(here, `.startup-probe-${process.pid}-${Date.now()}.mjs`);
  const home = mkdtempSync(path.join(tmpdir(), 'hermes-wa-startup-'));
  writeFileSync(probe, src.slice(0, cut) + "\nconsole.log('STARTUP_OK');\nprocess.exit(0);\n");
  try {
    return spawnSync(process.execPath, [probe, '--port', '0', '--session', path.join(home, 'session')], {
      env: { PATH: process.env.PATH, HOME: home, ...extraEnv },
      encoding: 'utf8',
      timeout: 20000,
    });
  } finally {
    rmSync(probe, { force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

test('bridge.js top-level setup evaluates with all flags off', () => {
  const r = evalSetup();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /STARTUP_OK/);
});

test('bridge.js top-level setup evaluates with archive on and a valid key', () => {
  const r = evalSetup({ BRIDGE_ARCHIVE_ENABLED: '1', BRIDGE_ARCHIVE_KEY_HEX: 'a'.repeat(64) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /STARTUP_OK/);
});
