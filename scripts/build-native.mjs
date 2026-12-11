import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const crateDir = path.join(rootDir, 'crates', 'livehub-core');
const nativeOutDir = path.join(rootDir, 'src', 'native');
const distNativeDir = path.join(rootDir, 'dist-electron', 'native');
const syncOnly = process.argv.includes('--sync-only');
const allowFallback = process.argv.includes('--allow-fallback');
const macArm64Package = process.argv.includes('--mac-arm64');

if (macArm64Package && (process.platform !== 'darwin' || process.arch !== 'arm64')) {
  console.error('[livehub-core] macOS DMG 需要在 Apple Silicon Mac 上使用 arm64 版 Node.js 构建。');
  process.exit(1);
}

function getHostCdylibName(platform) {
  if (platform === 'win32') return 'livehub_core.dll';
  if (platform === 'darwin') return 'liblivehub_core.dylib';
  return 'liblivehub_core.so';
}

/**
 * Every cdylib we may have cross-compiled, regardless of the host platform.
 *
 * `--sync-only` must pick these up too: building the Windows package on macOS
 * leaves a fresh x86_64-pc-windows-msvc output that a host-only filter
 * silently skips, shipping a stale .node with the new build.
 */
function getCrossAddonCandidates() {
  return [
    {
      built: path.join(crateDir, 'target', 'x86_64-pc-windows-msvc', 'release', 'livehub_core.dll'),
      nodeName: 'livehub-core.win32-x64-msvc.node',
    },
    {
      built: path.join(crateDir, 'target', 'x86_64-pc-windows-gnu', 'release', 'livehub_core.dll'),
      nodeName: 'livehub-core.win32-x64-gnu.node',
    },
    {
      built: path.join(crateDir, 'target', 'aarch64-pc-windows-msvc', 'release', 'livehub_core.dll'),
      nodeName: 'livehub-core.win32-arm64-msvc.node',
    },
  ];
}

function getAddonCandidates() {
  const platform = process.platform;
  const arch = process.arch;
  const hostLib = getHostCdylibName(platform);

  if (platform === 'win32' && arch === 'x64') {
    return [
      {
        built: path.join(crateDir, 'target', 'x86_64-pc-windows-msvc', 'release', 'livehub_core.dll'),
        nodeName: 'livehub-core.win32-x64-msvc.node',
      },
      {
        built: path.join(crateDir, 'target', 'x86_64-pc-windows-gnu', 'release', 'livehub_core.dll'),
        nodeName: 'livehub-core.win32-x64-gnu.node',
      },
      {
        built: path.join(crateDir, 'target', 'release', 'livehub_core.dll'),
        nodeName: `livehub-core.${platform}-${arch}.node`,
      },
    ];
  }

  if (platform === 'win32' && arch === 'arm64') {
    return [
      {
        built: path.join(crateDir, 'target', 'aarch64-pc-windows-msvc', 'release', 'livehub_core.dll'),
        nodeName: 'livehub-core.win32-arm64-msvc.node',
      },
      {
        built: path.join(crateDir, 'target', 'release', 'livehub_core.dll'),
        nodeName: `livehub-core.${platform}-${arch}.node`,
      },
    ];
  }

  return [
    {
      built: path.join(crateDir, 'target', 'release', hostLib),
      nodeName: `livehub-core.${platform}-${arch}.node`,
    },
  ];
}

function syncAddonFile(src, dest) {
  if (existsSync(dest)) {
    try {
      if (readFileSync(src).equals(readFileSync(dest))) {
        return;
      }
    } catch {
      // Proceed to copyFileSync
    }
  }
  if (process.platform !== 'darwin') {
    copyFileSync(src, dest);
    return;
  }

  // macOS 会缓存已加载文件的代码签名，需用新文件替换原生模块。
  const temp = `${dest}.${randomUUID()}.tmp`;
  try {
    copyFileSync(src, temp);
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { force: true });
  }
}

function copyBuiltAddons() {
  mkdirSync(nativeOutDir, { recursive: true });
  mkdirSync(distNativeDir, { recursive: true });

  // Host build first, then any cross-compiled outputs that happen to exist.
  const hostCandidates = getAddonCandidates();
  const seen = new Set(hostCandidates.map((c) => c.nodeName));
  const candidates = [
    ...hostCandidates,
    ...getCrossAddonCandidates().filter((c) => !seen.has(c.nodeName)),
  ];
  for (const c of candidates) {
    if (existsSync(c.built)) {
      syncAddonFile(c.built, path.join(nativeOutDir, c.nodeName));
    }
  }

  const syncNames = new Set(candidates.map((c) => c.nodeName));
  for (const name of syncNames) {
    const srcNode = path.join(nativeOutDir, name);
    if (existsSync(srcNode)) {
      syncAddonFile(srcNode, path.join(distNativeDir, name));
    }
  }
}

if (!syncOnly) {
  const cargoCheck = spawnSync('cargo', ['--version'], { stdio: 'ignore', shell: true });
  if (cargoCheck.status === 0 && existsSync(path.join(crateDir, 'Cargo.toml'))) {
    console.log('[livehub-core] Building Rust native N-API module (release)...');
    const res = spawnSync('cargo', ['build', '--release', '--locked'], {
      cwd: crateDir,
      stdio: 'inherit',
      shell: true,
    });
    if (res.status !== 0) {
      if (!allowFallback) {
        console.error('[livehub-core] Cargo build failed.');
        process.exit(res.status || 1);
      }
      console.warn('[livehub-core] Cargo build failed; keeping prebuilt .node / JS fallback.');
    }
  } else if (macArm64Package) {
    console.error('[livehub-core] 构建 macOS DMG 需要 Cargo 和 Rust 原生核心。');
    process.exit(1);
  } else if (!allowFallback) {
    console.warn('[livehub-core] Cargo toolchain not found in PATH; syncing prebuilt .node if present.');
  }
}

if (macArm64Package) {
  const [addon] = getAddonCandidates();
  const arch = spawnSync('lipo', ['-archs', addon.built], { encoding: 'utf8' });
  if (arch.status !== 0 || arch.stdout.trim() !== 'arm64') {
    console.error(`[livehub-core] 未找到 arm64 原生核心：${addon.built}`);
    process.exit(1);
  }
}

copyBuiltAddons();
