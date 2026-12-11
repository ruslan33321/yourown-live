#!/usr/bin/env node
/**
 * Removes temporary artifacts produced by the recorder tests and diagnostic
 * scripts. They live under the OS temp dir and are never part of the repo.
 *
 * Nothing in the repository is touched. Run this whenever the temp dir grows.
 *
 *   node scripts/clean-test-artifacts.mjs          # report only
 *   node scripts/clean-test-artifacts.mjs --apply  # actually remove
 */
import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PREFIXES = ['livehub-test-', 'livehub-', 'yol-rec-test-'];
const apply = process.argv.includes('--apply');

const root = tmpdir();
let entries;
try {
  entries = readdirSync(root);
} catch {
  console.error('cannot read temp dir:', root);
  process.exit(1);
}

let count = 0;
let bytes = 0;
for (const name of entries) {
  if (!PREFIXES.some((p) => name.startsWith(p))) continue;
  const full = join(root, name);
  let size = 0;
  try {
    const st = statSync(full);
    size = st.isDirectory() ? dirSize(full) : st.size;
  } catch {
    continue;
  }
  count += 1;
  bytes += size;
  if (apply) {
    rmSync(full, { recursive: true, force: true });
  }
}

console.log(
  `${apply ? 'removed' : 'would remove'} ${count} item(s), ${(bytes / 1024 / 1024).toFixed(1)} MB`
);
if (!apply && count > 0) console.log('re-run with --apply to delete');

function dirSize(dir) {
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    try {
      total += e.isDirectory() ? dirSize(p) : statSync(p).size;
    } catch {
      // ignore
    }
  }
  return total;
}
