/**
 * 全局快捷键的注册纪律。
 *
 * 背景：`registerBossShortcut()` 原来第一行就 `globalShortcut.unregisterAll()`，
 * 而它在运行期会被 `livehub:set-boss-key` 再次调用 —— 于是用户只要改一次老板键，
 * 侧栏的 Alt+S 就被一起注销，且没有任何地方会重新注册它，必须重启才恢复。
 * Electron 的 globalShortcut 是进程级单例，这类「顺手清空」的写法不会被类型检查发现，
 * 所以这里把纪律钉在测试里：每个热键只摘自己那一个。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const mainSrc = fs.readFileSync(
  path.join(__dirname, '..', 'src/main/main.ts'),
  'utf8'
);

/**
 * 去掉块注释与整行注释，避免"注释里提到 unregisterAll"污染断言。
 * 按行判断而不是全局正则：这个文件里有 `'*://*.google-analytics.com/*'`
 * 这类广告过滤 glob 字符串，里面有 `/*`，全局匹配会把后面整段代码吃掉。
 */
function stripComments(source) {
  const kept = [];
  let inBlock = false;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (inBlock) {
      if (trimmed.includes('*/')) inBlock = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlock = true;
      continue;
    }
    if (trimmed.startsWith('*') || trimmed.startsWith('//')) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

/** 取出 `function name(...) { ... }` 的函数体（按行首 `}` 收尾，够用且不引入解析器）。 */
function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `找不到 ${name}()`);
  const bodyStart = source.indexOf('{', start);
  const end = source.indexOf('\n}\n', bodyStart);
  assert.notEqual(end, -1, `${name}() 的函数体没有闭合`);
  return stripComments(source.slice(bodyStart, end + 2));
}

test('注册老板键时不能顺手清空别人的快捷键', () => {
  const body = extractFunction(mainSrc, 'registerBossShortcut');
  assert.ok(
    !body.includes('unregisterAll'),
    'registerBossShortcut 里出现 unregisterAll()：运行期改老板键会把侧栏 Alt+S 一起注销'
  );
  assert.ok(
    /globalShortcut\.unregister\(previous\)/.test(body),
    '应只注销自己上一次注册的老板键'
  );
});

test('注册侧栏快捷键时同样只摘自己那一个', () => {
  const body = extractFunction(mainSrc, 'registerSidebarShortcut');
  assert.ok(!body.includes('unregisterAll'));
  assert.ok(/globalShortcut\.unregister\(currentSidebarShortcut\)/.test(body));
});

test('unregisterAll 只允许出现在退出路径上', () => {
  const code = stripComments(mainSrc);
  const hits = [...code.matchAll(/globalShortcut\.unregisterAll\(\)/g)].map(
    (m) => m.index
  );
  assert.equal(hits.length, 2, 'unregisterAll 只该在 shutdown 与 will-quit 各出现一次');
  for (const index of hits) {
    const context = code.slice(Math.max(0, index - 400), index);
    assert.match(
      context,
      /will-quit|tray\.destroy|cleanupStreamExtractor\(\)/,
      'unregisterAll 跑在了非退出路径上，会误伤其他热键'
    );
  }
});

test('先注册新键、再释放旧键，失败时旧键保持可用', () => {
  const body = extractFunction(mainSrc, 'registerBossShortcut');
  const registerAt = body.indexOf('globalShortcut.register(trimmed');
  assert.notEqual(registerAt, -1, '应注册新键');
  const afterRegister = body.slice(registerAt);
  assert.ok(
    afterRegister.includes('globalShortcut.unregister(previous)'),
    '注册成功后要释放旧键，否则两个老板键同时生效'
  );
  // 失败分支必须原样返回：旧键没被 unregister，用户不会落到「一个键都没有」的状态
  const failureBranch = afterRegister.slice(
    afterRegister.indexOf('if (!success)'),
    afterRegister.indexOf('if (previous) globalShortcut.unregister(previous)')
  );
  assert.ok(
    !failureBranch.includes('unregister('),
    '注册失败时不能去动旧键'
  );
  assert.ok(
    /if \(trimmed === previous\)[\s\S]*?return \{ ok: true \}/.test(body),
    '重复设置同一个键应当幂等返回，避免重复注册被 Electron 判为失败'
  );
});