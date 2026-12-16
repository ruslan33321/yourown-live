/**
 * 真实 Electron + CDP 验证侧栏「本地收藏 / 斗鱼关注」切换与面板。
 *
 * 用法：
 *   node scripts/test-douyu-follow-ui.mjs [--auth | --attach] [--auth-profile <dir>]
 *
 * 默认用全新 profile 验证未登录态：
 *   1. 默认选中「本地收藏」，.channel-list 可见、.douyu-follow-panel 不存在
 *   2. 点「斗鱼关注」→ .douyu-follow-panel 出现，未登录占位文案、无错误行
 *   3. 点回「本地收藏」→ .channel-list 恢复
 *
 * --attach：直接附着到正在运行、已带 --remote-debugging-port=9334 的应用，
 * 不复制 profile、不另起进程（推荐：登录后直接验证）。注意会真实点开一条主播。
 *
 * --auth：把本机默认 profile（默认 ~/Library/Application Support/yourown-live）
 * 复制到临时目录下再启动，验证已登录态（副本含 Cookie，用完请自行清理）：
 *   - 点「斗鱼关注」后出现三段标题之一或登录提示
 *   - 若已登录且有主播：点第一条主播 → 出现 douyu 未收藏分屏（channelId 为空），
 *     本地收藏 channels 数量不变
 * 原 profile 只读复制，不会被改动。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON = path.join(
  repoRoot,
  'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
);
const PORT = 9334;
const args = process.argv.slice(2);
const useAuth = args.includes('--auth');
let authProfileSrc = path.join(os.homedir(), 'Library/Application Support/yourown-live');
const authIdx = args.indexOf('--auth-profile');
if (authIdx >= 0 && args[authIdx + 1]) authProfileSrc = args[authIdx + 1];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const msgId = ++id;
            pending.set(msgId, { res, rej });
            ws.send(JSON.stringify({ id: msgId, method, params }));
          });
        },
        close: () => ws.close(),
      });
    ws.onerror = reject;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      }
    };
  });
}

async function waitForHostTarget(timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const host = list.find((t) => t.type === 'page' && t.url.includes('dist/index.html'));
      if (host?.webSocketDebuggerUrl) return host.webSocketDebuggerUrl;
    } catch {
      /* not up yet */
    }
    await sleep(400);
  }
  throw new Error('等待 Electron CDP 宿主页超时');
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.text +
        ' ' +
        JSON.stringify(result.exceptionDetails.exception?.description || '')
    );
  }
  return result.result.value;
}

async function waitUntil(cdp, expression, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, expression)) return true;
    await sleep(150);
  }
  return false;
}

function clickMode(cdp, label) {
  return evaluate(
    cdp,
    `(() => {
      const btn = [...document.querySelectorAll('.sidebar-mode-btn')].find(
        (b) => b.textContent.trim() === ${JSON.stringify(label)}
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`
  );
}

function log(...a) {
  console.log('[douyu-follow]', ...a);
}

let failures = 0;
function check(name, ok, detail) {
  console.log(ok ? 'PASS' : 'FAIL', '-', name, detail === undefined ? '' : `(${detail})`);
  if (!ok) failures += 1;
}

async function withApp(profileDir, fn) {
  const child = spawn(
    ELECTRON,
    ['.', `--user-data-dir=${profileDir}`, `--remote-debugging-port=${PORT}`],
    { cwd: repoRoot, stdio: 'ignore', env: { ...process.env } }
  );
  let cdp = null;
  try {
    const wsUrl = await waitForHostTarget();
    cdp = await connect(wsUrl);
    await cdp.send('Runtime.enable');
    await waitUntil(cdp, `!!document.querySelector('.sidebar')`, 15_000);
    await sleep(600);
    await fn(cdp);
  } finally {
    try {
      cdp?.close();
    } catch {
      /* ignore */
    }
    child.kill('SIGTERM');
    await sleep(800);
    if (!child.killed) child.kill('SIGKILL');
  }
}

async function runLoggedOut() {
  log('== 未登录态（全新 profile）==');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yourown-live-douyu-follow-'));
  await withApp(profileDir, async (cdp) => {
    const initial = await evaluate(
      cdp,
      `JSON.stringify({
        hasChannelList: !!document.querySelector('.channel-list'),
        hasFollowPanel: !!document.querySelector('.douyu-follow-panel'),
        modeButtons: [...document.querySelectorAll('.sidebar-mode-btn')].map((b) => b.textContent.trim()),
        active: document.querySelector('.sidebar-mode-btn.active')?.textContent.trim() ?? null,
      })`
    ).then(JSON.parse);
    log('初始 DOM：', JSON.stringify(initial));
    check('默认显示本地收藏列表', initial.hasChannelList && !initial.hasFollowPanel);
    check(
      '切换条只有 本地收藏 / 斗鱼关注 两项',
      JSON.stringify(initial.modeButtons) === JSON.stringify(['本地收藏', '斗鱼关注']),
      initial.modeButtons.join('|')
    );
    check('默认选中本地收藏', initial.active === '本地收藏', initial.active);

    check('点击「斗鱼关注」', await clickMode(cdp, '斗鱼关注'));
    const panelUp = await waitUntil(cdp, `!!document.querySelector('.douyu-follow-panel')`);
    check('切到斗鱼关注后出现面板', panelUp);
    await sleep(400);
    const state = await evaluate(
      cdp,
      `JSON.stringify({
        channelList: !!document.querySelector('.channel-list'),
        placeholder: document.querySelector('.douyu-follow-placeholder')?.textContent ?? null,
        error: document.querySelector('.douyu-follow-error')?.textContent ?? null,
        header: document.querySelector('.douyu-follow-header')?.textContent ?? null,
      })`
    ).then(JSON.parse);
    log('斗鱼关注视图：', JSON.stringify(state));
    check('斗鱼关注视图不再渲染本地频道列表', state.channelList === false);
    check(
      '未登录时显示登录提示',
      typeof state.placeholder === 'string' && state.placeholder.includes('登录斗鱼后查看关注列表'),
      state.placeholder
    );
    check('未登录时没有加载失败提示', state.error === null, state.error);

    check('点击「本地收藏」', await clickMode(cdp, '本地收藏'));
    const back = await waitUntil(
      cdp,
      `!!document.querySelector('.channel-list') && !document.querySelector('.douyu-follow-panel')`
    );
    check('切回本地收藏后恢复本地列表', back);
  });
}

async function runAuthed() {
  log('== 已登录态（复制默认 profile）==', authProfileSrc);
  if (!fs.existsSync(authProfileSrc)) {
    log('SKIP - 找不到默认 profile：', authProfileSrc);
    return;
  }
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yourown-live-douyu-follow-auth-'));
  fs.cpSync(authProfileSrc, copyDir, { recursive: true });
  log('注意：复制的 profile 含登录 Cookie，路径：', copyDir, '—— 测试完请手动删除该临时目录');
  await withApp(copyDir, verifyAuthed);
}

async function verifyAuthed(cdp) {
  {
    const before = await evaluate(
      cdp,
      `window.livehub.loadState().then((s) => JSON.stringify({
        channels: (s?.channels ?? []).length,
        panes: (s?.settings?.panes ?? []).map((p) => ({ url: p.url, platform: p.platform, channelId: p.channelId ?? null })),
      }))`
    ).then(JSON.parse);
    log('打开前状态：', JSON.stringify(before));

    check('点击「斗鱼关注」', await clickMode(cdp, '斗鱼关注'));
    await waitUntil(
      cdp,
      `!!document.querySelector('.douyu-follow-panel') &&
       (!!document.querySelector('.douyu-follow-section-title') ||
        !!document.querySelector('.douyu-follow-placeholder') ||
        !!document.querySelector('.douyu-follow-error'))`,
      15_000
    );
    await sleep(500);
    const view = await evaluate(
      cdp,
      `JSON.stringify({
        placeholder: document.querySelector('.douyu-follow-placeholder')?.textContent ?? null,
        error: document.querySelector('.douyu-follow-error')?.textContent ?? null,
        titles: [...document.querySelectorAll('.douyu-follow-section-title')].map((e) => e.textContent.trim()),
        rows: document.querySelectorAll('.douyu-follow-row').length,
        groups: document.querySelectorAll('.douyu-follow-group-row').length,
        empty: document.querySelector('.douyu-follow-empty')?.textContent ?? null,
      })`
    ).then(JSON.parse);
    log('斗鱼关注内容：', JSON.stringify(view));

    if (view.placeholder) {
      log('SKIP - 该 profile 未登录斗鱼，无法验证已登录数据');
      return;
    }
    check('没有加载失败提示', view.error === null, view.error);
    check(
      '出现斗鱼关注内容（标题/分组/主播行至少其一）',
      view.titles.length > 0 || view.rows > 0 || view.groups > 0,
      JSON.stringify(view)
    );

    if (view.rows === 0) {
      log('SKIP - 当前已登录但列表无主播（特别关注/最近访问都为空），跳过点击打开验证');
      return;
    }

    await evaluate(cdp, `document.querySelector('.douyu-follow-row').click()`);
    await sleep(2500);
    const after = await evaluate(
      cdp,
      `window.livehub.loadState().then((s) => JSON.stringify({
        channels: (s?.channels ?? []).length,
        panes: (s?.settings?.panes ?? []).map((p) => ({ url: p.url, platform: p.platform, channelId: p.channelId ?? null })),
      }))`
    ).then(JSON.parse);
    log('点击主播后状态：', JSON.stringify(after));
    const douyuPane = after.panes.find(
      (p) => p.platform === 'douyu' && typeof p.url === 'string' && p.url.includes('douyu.com')
    );
    check('点主播打开了一个斗鱼分屏', Boolean(douyuPane), JSON.stringify(after.panes));
    check('该分屏未写入本地收藏（channelId 为空）', Boolean(douyuPane) && !douyuPane.channelId);
    check('本地收藏数量未变化', after.channels === before.channels, `${before.channels} -> ${after.channels}`);
  }
}

async function runAttached() {
  log('== 已登录态（附着到正在运行的应用）==');
  const wsUrl = await waitForHostTarget(10_000);
  const cdp = await connect(wsUrl);
  try {
    await cdp.send('Runtime.enable');
    await waitUntil(cdp, `!!document.querySelector('.sidebar')`, 5000);
    await sleep(300);
    await verifyAuthed(cdp);
  } finally {
    cdp.close();
  }
}

(async () => {
  try {
    if (args.includes('--attach')) {
      await runAttached();
    } else if (useAuth) {
      await runAuthed();
    } else {
      await runLoggedOut();
    }
  } catch (err) {
    console.error('ERROR', err);
    failures += 1;
  }
  if (failures > 0) process.exitCode = 1;
})();