/**
 * Secret storage for the bridge (vault#658 phase 2). Used only when
 * BRIDGE_KEYCHAIN_ENABLED is on.
 *
 * Backends:
 *   macos  macOS Keychain via /usr/bin/security (default on darwin). Read-only from
 *          the bridge: secrets are provisioned by hand so they never appear in argv.
 *   file   owner-only JSON file (0600 in a 0700 dir). Default on Linux. Plaintext at
 *          rest; meant for CI/tests and non-Mac hosts, not the Mac deployment.
 *   mock   same as file; the name the test suite uses. Linux CI never calls `security`.
 *
 * No backend logs secret values, and errors never include them.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const KEYCHAIN_SERVICE = 'hermes-whatsapp-bridge';

export function createFileKeychain(filePath) {
  const read = () => {
    if (!existsSync(filePath)) return {};
    try { return JSON.parse(readFileSync(filePath, 'utf8')); } catch { return {}; }
  };
  return {
    backend: 'file',
    getSecret(name) { return read()[name] ?? null; },
    setSecret(name, value) {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      chmodSync(path.dirname(filePath), 0o700);
      writeFileSync(filePath, JSON.stringify({ ...read(), [name]: String(value) }), { mode: 0o600 });
      chmodSync(filePath, 0o600);
    },
  };
}

/**
 * Provision once on the Mac (prompts for the value, so it is not in shell history or argv):
 *   security add-generic-password -U -s hermes-whatsapp-bridge:BRIDGE_ARCHIVE_KEY -a "$USER" -w
 */
export function createMacOSKeychain({ service = KEYCHAIN_SERVICE, account = process.env.USER || 'hermes',
  exec = execFileSync } = {}) {
  return {
    backend: 'macos',
    getSecret(name) {
      try {
        const out = exec('/usr/bin/security', ['find-generic-password', '-s', `${service}:${name}`, '-a', account, '-w'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 });
        return String(out).trim() || null;
      } catch { return null; }
    },
    setSecret(name) {
      throw new Error(`refusing to pass a secret on the command line; provision it with: `
        + `security add-generic-password -U -s ${service}:${name} -a ${account} -w`);
    },
  };
}

export function createKeychain({ backend, filePath, exec } = {}) {
  const chosen = backend || (process.platform === 'darwin' ? 'macos' : 'file');
  if (chosen === 'macos') return createMacOSKeychain({ exec });
  if (chosen === 'file' || chosen === 'mock') {
    if (!filePath) throw new Error('file keychain path is required');
    return createFileKeychain(filePath);
  }
  throw new Error(`unsupported keychain backend: ${chosen}`);
}
