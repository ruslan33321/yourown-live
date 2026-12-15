/**
 * 换位时的身份护栏。
 *
 * 背景：这条链路上有几个不会被类型检查发现、也不会被现有测试发现的隐式依赖：
 *   1. SplitGrid 用 pane.uid 作 React key **并且**按 uid 排序渲染、位置只靠 CSS
 *      order —— 只要 DOM 顺序跟着槽位变，React 就会把 <webview> 节点搬走，Chromium
 *      会销毁重建访客进程（实测 guestId 2→3、页面重新加载），正在播的画面直接重开；
 *   2. 录制会话在主进程按 pane.uid 记账 —— 换位时若重新生成 uid，录制会变成"孤儿"，停止按钮再也停不掉它。
 * 这两个依赖只有跨文件连线时才成立，所以这里既测行为，也对连线做静态断言。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const repoRoot = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(repoRoot, relative), 'utf8');

const { ensurePaneUids, swapPaneSlots } = require('../dist-electron/shared/pane-identity.js');
const {
  resolveMiniPaneState,
  resolveMiniTargetSlot,
} = require('../dist-electron/shared/mini-window.js');

function makePanes() {
  return ensurePaneUids([
    { slotIndex: 0, url: 'https://live.douyin.com/1', title: 'A', platform: 'douyin' },
    { slotIndex: 1, url: 'https://live.bilibili.com/2', title: 'B', platform: 'bilibili' },
  ]);
}

test('swap 把内容和 uid 一起搬到另一个槽位，并按新下标对齐 slotIndex', () => {
  const panes = makePanes();
  const [a, b] = panes;
  const next = swapPaneSlots(panes, 0, 1);

  assert.equal(next.length, 2);
  // 内容身份跟着内容走
  assert.equal(next[1].uid, a.uid);
  assert.equal(next[0].uid, b.uid);
  assert.equal(next[1].url, a.url);
  assert.equal(next[0].url, b.url);
  // 位置就是槽位
  assert.equal(next[0].slotIndex, 0);
  assert.equal(next[1].slotIndex, 1);
});

test('swap 不重新生成 uid —— 这是录制会话能续上的前提', () => {
  const panes = makePanes();
  const uidsBefore = panes.map((pane) => pane.uid);
  const next = swapPaneSlots(panes, 0, 1);

  assert.deepEqual([...next.map((pane) => pane.uid)].sort(), [...uidsBefore].sort());
  // 主进程按 uid 记账：uid 必须仍能反查到同一条内容
  for (const uid of uidsBefore) {
    const before = panes.find((pane) => pane.uid === uid);
    const after = next.find((pane) => pane.uid === uid);
    assert.equal(after.url, before.url);
  }
});

test('swap 后同一内容的 React key 不变，而用 slotIndex 作 key 会变', () => {
  const panes = makePanes();
  const next = swapPaneSlots(panes, 0, 1);
  const uid = panes[1].uid; // 从槽位 1 搬到槽位 0 的那块屏

  const keyOf = (list, targetUid) => {
    const pane = list.find((item) => item.uid === targetUid);
    return { uidKey: pane.uid, slotKey: pane.slotIndex };
  };

  // uid 作 key：稳定 → <webview> 不重建 → 录制不中断
  assert.equal(keyOf(next, uid).uidKey, keyOf(panes, uid).uidKey);
  // slotIndex 作 key：改变 → 会重建。这条断言把"为什么不能用 slot"钉在测试里。
  assert.notEqual(keyOf(next, uid).slotKey, keyOf(panes, uid).slotKey);
});

test('swap 对相同槽位、越界、空槽都原样返回（引用相等，调用方据此跳过重渲染）', () => {
  const panes = makePanes();
  assert.equal(swapPaneSlots(panes, 0, 0), panes);
  assert.equal(swapPaneSlots(panes, 0, 9), panes);
  assert.equal(swapPaneSlots(panes, -1, 0), panes);
  assert.equal(swapPaneSlots(panes, 0, 1.5), panes);
  assert.equal(swapPaneSlots([], 0, 1).length, 0);
});

test('swap 不修改入参（Redux 式不可变更新）', () => {
  const panes = makePanes();
  const snapshot = JSON.parse(JSON.stringify(panes));
  swapPaneSlots(panes, 0, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(panes)), snapshot);
});

test('换位后 mini 窗口仍然只有一个目标，且目标槽位始终有效', () => {
  const panes = makePanes();
  const settings = { layout: '1+1', panes };
  const miniSlotIndex = 0;
  const base = {
    isMaximized: false,
    isHiddenByMaximize: false,
    isPlayerFullscreen: false,
    isHiddenByFullscreen: false,
    bossHidden: false,
  };

  const targetsBefore = panes.filter(
    (pane) => resolveMiniPaneState(pane.slotIndex, miniSlotIndex, base).isMiniTarget
  );
  const swapped = { ...settings, panes: swapPaneSlots(panes, 0, 1) };
  const targetsAfter = swapped.panes.filter(
    (pane) => resolveMiniPaneState(pane.slotIndex, miniSlotIndex, base).isMiniTarget
  );

  assert.equal(targetsBefore.length, 1);
  assert.equal(targetsAfter.length, 1, '换位不能把 mini 目标弄成 0 个或 2 个');
  // mini 目标是槽位维度：换位后槽位 0 里是另一块屏，但该槽位依然可解析
  assert.deepEqual(resolveMiniTargetSlot(swapped, { requestedSlotIndex: 0 }), { slotIndex: 0 });
  assert.equal(resolveMiniPaneState(0, miniSlotIndex, base).isMiniTarget, true);
  assert.equal(resolveMiniPaneState(1, miniSlotIndex, base).isHiddenByMini, true);
});

test('连线护栏：SplitGrid 用 uid 作 key，并把录制设置一路传到 LivePane', () => {
  const splitGrid = read('src/renderer/components/SplitGrid.tsx');
  assert.match(splitGrid, /key=\{pane\.uid\}/, '分屏必须以 uid 作 React key');
  assert.ok(
    !/key=\{pane\.slotIndex\}/.test(splitGrid),
    '不要退回 slotIndex 作 key：换位会重建 <webview> 并中断录制'
  );
  assert.match(splitGrid, /recordSettings=\{recordSettings\}/, 'recordSettings 必须传给 LivePane');
});

test('换位不改 DOM 顺序：面板按 uid 排序渲染，视觉位置只靠 CSS order', () => {
  // 只把 key 设成 uid 还不够：换位后数组顺序变了，React 仍会把面板节点在父节点里
  // 搬家，<webview> 一搬家访客进程就重建。所以渲染顺序要稳定，位置交给 order。
  const splitGrid = read('src/renderer/components/SplitGrid.tsx');
  assert.match(splitGrid, /const renderedPanes = useMemo\(/, '要有一个稳定顺序的渲染列表');
  assert.match(splitGrid, /\.sort\(\(a, b\) => \(a\.uid < b\.uid/, '按 uid 排序，与槽位无关');
  assert.match(splitGrid, /\{renderedPanes\.map\(/, '渲染必须走稳定列表');
  assert.ok(!/\{visiblePanes\.map\(/.test(splitGrid), '不要再按槽位顺序渲染');
  assert.match(splitGrid, /gridOrder=\{pane\.slotIndex\}/, '视觉位置由 order 决定');

  const livePane = read('src/renderer/components/LivePane.tsx');
  assert.match(livePane, /order: gridOrder/, 'LivePane 要把 order 落到样式上');

  const stageCss = read('src/renderer/styles/stage.css');
  assert.ok(
    !/\.pane-wrapper:(first|last|nth)-child/.test(stageCss),
    'DOM 顺序已与槽位解耦，依赖 :first-child 的选择器会选错面板'
  );
  assert.match(stageCss, /\.pane-wrapper\[data-pane-slot='0'\]/, '1+2 的大格要按槽位选');
});

test('换位落点遮罩：拖拽面板时盖在 webview 之上，按命中槽位换位', () => {
  // 抖音这类网页播放的面板，指针在 <webview> 上方时拖拽事件归访客进程，
  // 宿主收不到 dragover/drop —— 只有盖一层宿主自己的遮罩才能换位。
  const splitGrid = read('src/renderer/components/SplitGrid.tsx');
  assert.match(splitGrid, /className="pane-drag-shield"/, '要有落点遮罩');
  assert.match(splitGrid, /closest\?\.\('\.pane-drag-handle'\)/, '只有拖拽把手才进入换位模式');
  assert.match(splitGrid, /slotAtPoint\(event\.clientX, event\.clientY\)/, '用命中判定选目标槽位');
  assert.match(splitGrid, /onSwapPanes\(from, slot\)/, '落点要触发换位');
  assert.match(splitGrid, /isDropTarget=\{paneDrag\?\.over === pane\.slotIndex/, '要能高亮目标面板');

  const stageCss = read('src/renderer/styles/stage.css');
  assert.match(stageCss, /\.pane-drag-shield\s*\{[^}]*z-index:\s*55/, '遮罩要盖在 webview 之上');
  assert.match(stageCss, /\.pane-wrapper\.is-drop-target::after/, '目标面板要有可见提示');
});

test('连线护栏：录制会话以 pane.uid 为键，且 recordSettings 是必填 prop', () => {
  const livePane = read('src/renderer/components/LivePane.tsx');
  assert.match(livePane, /const recordingPaneUid = pane\.uid;/, '录制必须绑定 pane.uid 而不是槽位');
  assert.match(livePane, /paneUid: recordingPaneUid/, '开始录制时上报的必须是 pane.uid');
  // 必填才能让"上游重写组件时把这根线弄丢"在 tsc 阶段就失败，而不是运行时静默降级
  assert.match(livePane, /^\s{2}recordSettings: PaneRecordSettings;$/m);
  assert.ok(
    !/recordSettings\?:/.test(livePane),
    'recordSettings 不能是可选 prop：历史上它就是这样被静默丢掉的'
  );

  const recorderManager = read('src/main/recorder-manager.ts');
  assert.match(recorderManager, /new Map<string \/\* paneUid \*\/, PaneRecording>\(\)/);
  assert.match(recorderManager, /recordings\.set\(input\.paneUid,/);
});

test('连线护栏：App 的换位走 swapPaneSlots，避免与已测试的语义漂移', () => {
  const app = read('src/renderer/App.tsx');
  assert.match(app, /swapPaneSlots\(prev\.panes, fromSlot, toSlot\)/);
});