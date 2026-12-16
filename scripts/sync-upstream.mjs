#!/usr/bin/env node
/**
 * Syncs this fork with upstream and backs up local work.
 *
 * The workflow this automates:
 *   1. refuse to run on a dirty tree (nothing is lost, nothing is half-merged)
 *   2. fetch upstream, retrying on the network failures this fork hits often
 *   3. fast-forward `main` to upstream/main and push it to origin
 *      (`main` always equals upstream: never commit to it directly)
 *   4. merge `main` into the development branch, where conflicts are resolved
 *   5. run the test suites and push the development branch to origin
 *
 * Usage:
 *   node scripts/sync-upstream.mjs              # dry run: report only
 *   node scripts/sync-upstream.mjs --apply      # do it
 *   node scripts/sync-upstream.mjs --dev <name> # development branch (default: feat/pane-identity)
 *   node scripts/sync-upstream.mjs --apply --skip-tests
 */
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const skipTests = argv.includes('--skip-tests');
const devIndex = argv.indexOf('--dev');
const DEV_BRANCH = devIndex >= 0 ? argv[devIndex + 1] : 'feat/pane-identity';

const MAX_FETCH_ATTEMPTS = 3;

function git(args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    if (allowFail) return null;
    const detail = (error.stderr || error.message || '').toString().trim();
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

function say(step, message) {
  console.log(`\n[${step}] ${message}`);
}

function currentBranch() {
  return git(['rev-parse', '--abbrev-ref', 'HEAD']);
}

function counts(a, b) {
  const out = git(['rev-list', '--left-right', '--count', `${a}...${b}`]);
  const [ahead, behind] = out.split(/\s+/).map(Number);
  return { ahead, behind };
}

function fetchUpstream() {
  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt += 1) {
    try {
      git(['fetch', 'upstream', '--tags']);
      return;
    } catch (error) {
      if (attempt === MAX_FETCH_ATTEMPTS) throw error;
      console.warn(`  fetch failed (attempt ${attempt}/${MAX_FETCH_ATTEMPTS}): ${error.message.split('\n')[0]}`);
      console.warn('  retrying in 5s — GitHub connectivity from this machine is intermittent');
      execFileSync('sleep', ['5']);
    }
  }
}

// --- 1. preconditions ------------------------------------------------------
say('1/5', 'checking working tree');
const dirty = git(['status', '--porcelain']);
if (dirty) {
  console.error('Working tree is not clean. Commit or stash first:\n');
  console.error(dirty);
  process.exit(1);
}
const startBranch = currentBranch();
console.log(`  clean; on branch ${startBranch}`);

// --- 2. fetch --------------------------------------------------------------
say('2/5', `fetching upstream (currently on ${startBranch})`);
if (apply) {
  fetchUpstream();
} else {
  console.log('  (dry run: skipping fetch)');
}
const upstreamDelta = apply ? counts('main', 'upstream/main') : { behind: 0, ahead: 0 };
console.log(`  main is ${upstreamDelta.ahead} ahead / ${upstreamDelta.behind} behind upstream`);

if (!apply) {
  const devDelta = counts(DEV_BRANCH, 'main');
  console.log(`  ${DEV_BRANCH} is ${devDelta.ahead} ahead / ${devDelta.behind} behind main`);
  console.log('\nDry run complete. Re-run with --apply to make changes.');
  process.exit(0);
}

// --- 3. sync main ----------------------------------------------------------
say('3/5', 'syncing main with upstream');
try {
  git(['checkout', 'main']);
  const mainOnUpstream = git(['merge-base', '--is-ancestor', 'main', 'upstream/main'], {
    allowFail: true,
  });
  if (mainOnUpstream === null) {
    // main carries commits of its own. Rather than merging (which buries the
    // divergence in merge commits), stop and let a human decide: main is meant
    // to be a mirror of upstream so that conflict resolution happens once, in
    // the development branch.
    console.error('\nmain has commits that are not in upstream.');
    console.error('main is meant to mirror upstream. Move that work onto the dev branch, then:');
    console.error('  git checkout main && git reset --hard upstream/main');
    console.error('  git push origin main --force-with-lease');
    process.exit(3);
  }
  git(['merge', '--ff-only', 'upstream/main']);
  console.log('  main fast-forwarded to upstream');
  git(['push', 'origin', 'main']);
  console.log('  pushed origin/main');
} finally {
  git(['checkout', startBranch]);
}

// --- 4. merge into the development branch ----------------------------------
say('4/5', `merging main into ${DEV_BRANCH}`);
git(['checkout', DEV_BRANCH]);
const mergeOut = git(['merge', 'main', '--no-edit'], { allowFail: true });
if (mergeOut === null) {
  console.error(`
Merge conflict in ${DEV_BRANCH}. Resolve it, then re-run with --apply --skip-tests.`);
  console.error('Aborting nothing: your tree is left mid-merge for you to resolve.');
  process.exit(2);
}
const devDelta = counts(DEV_BRANCH, 'main');
console.log(`  ${DEV_BRANCH} is now ${devDelta.ahead} ahead of main`);
console.log('  (conflicts, if any, belong here — main stays a clean mirror of upstream)');

// --- 5. verify and publish -------------------------------------------------
if (!skipTests) {
  say('5/5', 'running tests');
  execFileSync('node', ['scripts/build-native.mjs', '--sync-only'], { stdio: 'inherit' });
  const testFiles = readdirSync('tests')
    .filter((name) => name.endsWith('.test.cjs'))
    .map((name) => `tests/${name}`);
  execFileSync('node', ['--test', ...testFiles], { stdio: 'inherit' });
  execFileSync('cargo', ['test'], { cwd: 'crates/livehub-core', stdio: 'inherit' });
} else {
  say('5/5', 'skipping tests (--skip-tests)');
}

say('done', `pushing ${DEV_BRANCH} to origin`);
git(['push', 'origin', DEV_BRANCH]);
console.log(`
Synced.
  main      = upstream mirror (${git(['log', '--oneline', '-1', 'main'])})
  ${DEV_BRANCH} = main + your work (push to origin).`);
