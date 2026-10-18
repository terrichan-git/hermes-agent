/**
 * Owner-only permissions for bridge state (vault#658 phase 2). Used only when
 * BRIDGE_PERMISSIONS_HARDENING is on; nothing here runs with the flag off.
 *
 * Directories become 0700 and regular files 0600. Symlinks are skipped, never
 * followed, so hardening a session tree cannot chmod anything outside it.
 * Errors are swallowed per entry: hardening must not stop the bridge, and a
 * failure never logs file contents.
 */
import { chmodSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

/** Create (if needed) and chmod a directory to 0700. Does not recurse. */
export function ensurePrivateDir(dir, fs = { chmodSync, mkdirSync }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/** Recursively apply 0700 to directories and 0600 to files under dir (dir included). */
export function hardenTree(dir, fs = { chmodSync, lstatSync, readdirSync }) {
  let stat;
  try { stat = fs.lstatSync(dir); } catch { return; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return;
  try { fs.chmodSync(dir, 0o700); } catch {}
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) hardenTree(target, fs);
    else if (entry.isFile()) { try { fs.chmodSync(target, 0o600); } catch {} }
  }
}
