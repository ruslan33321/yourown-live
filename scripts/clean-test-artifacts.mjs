#!/usr/bin/env node
/**
 * Reports temporary artifacts left behind by the recorder tests and diagnostic
 * scripts, so you can decide what to remove.
 *
 * This script deliberately does NOT delete anything: the workspace rules forbid
 * programmatic file removal (rm / unlink / rmSync), and that includes the
 * scripts in this repo. It prints the exact command for you to run instead.
 *
 *   node scripts/clean-test-artifacts.mjs
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Only names this project's tests and diagnostics actually create. A broad
// prefix would sweep up unrelated files that happen to share it.
const PREFIXES = ['livehub-test-', 'livehub-sess-', 'livehub-napi-', 'yol-rec-test-'];

const root = tmpdir();
let entries;
try {
  entries = readdirSync(root);
} catch {
  console.error('cannot read temp dir:', root);
  process.exit(1);
}

const matches = [];
let bytes = 0;
for (const name of entries) {
  if (!PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
  const full = join(root, name);
  let size = 0;
  try {
    const info = statSync(full);
    size = info.isDirectory() ? dirSize(full) : info.size;
  } catch {
    continue;
  }
  matches.push(name);
  bytes += size;
}

if (matches.length === 0) {
  console.log('Nothing to clean: no test artifacts in ' + root);
  process.exit(0);
}

console.log(`Found ${matches.length} item(s), ${(bytes / 1024 / 1024).toFixed(1)} MB in ${root}:`);
for (const name of matches) console.log('  ' + name);

// Print a ready-to-run command rather than running it: removal is the user's
// call, not this script's.
console.log('\nTo remove them, run:');
console.log(`  rm -rf ${matches.map((n) => JSON.stringify(join(root, n))).join(' ')}`);

function dirSize(dir) {
  let total = 0;
  if (!existsSync(dir)) return 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name);
    try {
      total += entry.isDirectory() ? dirSize(child) : statSync(child).size;
    } catch {
      // Unreadable entries are skipped; the total is a lower bound.
    }
  }
  return total;
}
