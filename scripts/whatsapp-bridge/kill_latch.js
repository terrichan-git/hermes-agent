import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function createKillLatch(filePath, { enabled = false } = {}) {
  const active = () => enabled && existsSync(filePath);
  return {
    enabled,
    path: filePath,
    isLatched: active,
    latch(reason = 'operator') {
      if (!enabled) return false;
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      chmodSync(path.dirname(filePath), 0o700);
      writeFileSync(filePath, JSON.stringify({ latchedAt: Date.now(), reason }) + '\n', { mode: 0o600 });
      chmodSync(filePath, 0o600);
      return true;
    },
    unlatch() {
      if (!enabled) return false;
      rmSync(filePath, { force: true });
      return true;
    },
    status() {
      if (!active()) return { latched: false };
      try { return { latched: true, ...JSON.parse(readFileSync(filePath, 'utf8')) }; }
      catch { return { latched: true }; }
    },
  };
}
