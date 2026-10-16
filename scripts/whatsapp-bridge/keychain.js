import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function createFileKeychain(filePath) {
  const read = () => {
    if (!existsSync(filePath)) return {};
    try { return JSON.parse(readFileSync(filePath, 'utf8')); } catch { return {}; }
  };
  return {
    getSecret(name) { return read()[name] ?? null; },
    setSecret(name, value) {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      chmodSync(path.dirname(filePath), 0o700);
      writeFileSync(filePath, JSON.stringify({ ...read(), [name]: String(value) }), { mode: 0o600 });
      chmodSync(filePath, 0o600);
    },
  };
}

export function createMacOSKeychain({ service = 'hermes-whatsapp-bridge', account = process.env.USER || 'hermes' } = {}) {
  return {
    getSecret(name) {
      try {
        return execFileSync('security', ['find-generic-password', '-s', `${service}:${name}`, '-a', account, '-w'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
      } catch { return null; }
    },
    setSecret(name, value) {
      execFileSync('security', ['add-generic-password', '-U', '-s', `${service}:${name}`, '-a', account, '-w', String(value)],
        { stdio: 'ignore' });
    },
  };
}

export function createKeychain({ backend = process.platform === 'darwin' ? 'macos' : 'file', filePath } = {}) {
  if (backend === 'macos') return createMacOSKeychain();
  if (backend === 'file' || backend === 'mock') {
    if (!filePath) throw new Error('file keychain path is required');
    return createFileKeychain(filePath);
  }
  throw new Error(`unsupported keychain backend: ${backend}`);
}
