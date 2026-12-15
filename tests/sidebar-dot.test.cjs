/**
 * 侧栏开关浮钮的几何与边界。
 *
 * 背景：这块原来是一个 132×96 的透明热区，靠 hover 才亮按钮，但它整块都在吃
 * 点击事件 —— 网页版抖音的进度条正好在左下角，于是"点不到、拖不动进度条"。
 * 换成可拖动的圆点后，位置必须①默认让开底部控件条、②任何尺寸/缩放后都不越界。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const {
  SIDEBAR_DOT_SIZE,
  defaultSidebarDotPosition,
  layoutSidebarDot,
  moveSidebarDot,
  parseSidebarDotPosition,
  serializeSidebarDotPosition,
} = require('../dist-electron/shared/sidebar-dot.js');

/** 圆点必须整个落在区域内。 */
function assertInside(layout, width, height) {
  assert.ok(layout.left >= 0, `left ${layout.left} < 0`);
  assert.ok(layout.top >= 0, `top ${layout.top} < 0`);
  assert.ok(layout.left + layout.size <= width + 0.001, 'right edge overflows');
  assert.ok(layout.top + layout.size <= height + 0.001, 'bottom edge overflows');
}

test('默认位置在左下角，并让出播放器底部控件条', () => {
  const width = 1280;
  const height = 720;
  const position = defaultSidebarDotPosition({ width, height });
  const layout = layoutSidebarDot(position, { width: width, height: height });

  assertInside(layout, width, height);
  assert.ok(layout.left <= 20, `默认应贴左边，实际 left=${layout.left}`);
  // 底部至少让出 70px：抖音/ B 站的进度条与底部导航就在这一条
  const gapToBottom = height - (layout.top + layout.size);
  assert.ok(gapToBottom >= 70, `距底只有 ${gapToBottom}px，会压住进度条`);
  assert.ok(layout.size <= SIDEBAR_DOT_SIZE, '默认不应超过设计尺寸');
});

test('拖到右下角也完整落在画面内', () => {
  const width = 1280;
  const height = 720;
  const layout = layoutSidebarDot({ x: 1, y: 1 }, { width: width, height: height });
  assertInside(layout, width, height);
  assert.ok(layout.left > width / 2, 'x=1 应该贴右');
});

test('窄分屏里仍然可点，不会被压成一条线', () => {
  const width = 320;
  const height = 180;
  const layout = layoutSidebarDot({ x: 0.5, y: 0.5 }, { width: width, height: height });
  assertInside(layout, width, height);
  assert.ok(layout.size >= 18, `size ${layout.size} 太小`);
});

test('像素极小的分屏不会算出负数或越界', () => {
  const layout = layoutSidebarDot({ x: 1, y: 0 }, { width: 40, height: 30 });
  assert.ok(layout.size >= 18);
  assert.ok(layout.left >= 0 && layout.top >= 0);
});

test('坏数据与越界值不返回垃圾位置', () => {
  assert.equal(parseSidebarDotPosition(null), null);
  assert.equal(parseSidebarDotPosition('not json'), null);
  assert.equal(parseSidebarDotPosition('{"x":2,"y":0}'), null);
  assert.equal(parseSidebarDotPosition('{"x":0.5}'), null);
  assert.equal(parseSidebarDotPosition('{"x":"0.5","y":0.5}'), null);
  assert.deepEqual(parseSidebarDotPosition('{"x":0.25,"y":0.75}'), { x: 0.25, y: 0.75 });
});

test('拖拽位移会被夹在边界内，不会拖出画面', () => {
  const bounds = layoutSidebarDot({ x: 0.5, y: 0.5 }, { width: 1280, height: 720 });
  const far = moveSidebarDot({ x: 0.5, y: 0.5 }, bounds, 99999, -99999);
  assert.deepEqual(far, { x: 1, y: 0 });
  const back = moveSidebarDot({ x: 0.5, y: 0.5 }, bounds, -99999, 99999);
  assert.deepEqual(back, { x: 0, y: 1 });
  // 行程为 0 的轴（极扁分屏）不能除出 NaN
  const flat = moveSidebarDot({ x: 0.3, y: 0.3 }, { travelX: 0, travelY: 0 }, 50, 50);
  assert.deepEqual(flat, { x: 0, y: 0 });
});

test('位置序列化后可原样读回，且窗口缩放不会跑到界外', () => {
  const saved = serializeSidebarDotPosition({ x: 0.25, y: 0.75 });
  assert.deepEqual(parseSidebarDotPosition(saved), { x: 0.25, y: 0.75 });

  // 同一分数位置在大窗与小窗里都必须完整落在画面内
  for (const [w, h] of [[1280, 720], [720, 400], [1920, 1080]]) {
    assertInside(layoutSidebarDot({ x: 0.25, y: 0.75 }, { width: w, height: h }), w, h);
  }
});

test('可以拖到视频区最边角，默认值只是默认值', () => {
  const width = 1480;
  const height = 920;
  // x=1,y=1 就是右下角贴边（不再被默认的 10/72 内缩挡住）
  const corner = layoutSidebarDot({ x: 1, y: 1 }, { width: width, height: height });
  assert.ok(Math.abs(corner.left + corner.size - width) < 0.001, '应贴着右沿');
  assert.ok(Math.abs(corner.top + corner.size - height) < 0.001, '应贴着下沿');
});

test('只剩圆点本体接收指针事件，旧的透明热区已删除', () => {
  const css = fs.readFileSync(
    path.join(__dirname, '..', 'src/renderer/styles/shell.css'),
    'utf8'
  );
  assert.ok(!css.includes('.sidebar-hotzone-region'), '旧的 132×96 热区样式应已删除');
  assert.ok(!css.includes('.sidebar-hotzone'), '旧按钮样式应已删除');
  assert.ok(/\.sidebar-dot\s*\{[^}]*position:\s*absolute/.test(css), '圆点需要绝对定位');
  assert.ok(/\.sidebar-dot\s*\{[^}]*pointer-events:\s*none/.test(css) === false, '圆点必须可点');

  // 组件只在迷你窗 / 播放器全屏 / 老板模式下隐藏，不随侧栏折叠状态消失
  const splitGrid = fs.readFileSync(
    path.join(__dirname, '..', 'src/renderer/components/SplitGrid.tsx'),
    'utf8'
  );
  assert.match(splitGrid, /<SidebarToggleDot/);
  assert.match(
    splitGrid,
    /hidden=\{bossHidden \|\| miniSlotIndex !== null \|\| fullscreenSlotIndex !== null\}/,
    '隐藏条件必须只覆盖迷你窗/全屏/老板模式'
  );
  // 圆点必须渲染在 .split-grid 里（它就是定位容器）；放到 .stage 里会和量到的尺寸错位
  assert.ok(
    splitGrid.indexOf('<SidebarToggleDot') < splitGrid.indexOf('{showColHandle'),
    '浮钮应作为 .split-grid 的子节点'
  );
});

test('容器的 ref 还没挂上时要继续等，不能量到 0×0 就作废', () => {
  // 圆点是容器的子节点，React 先跑子组件的 layout effect、后挂父节点的 ref，
  // 所以首次读 gridRef.current 往往是 null。若此时直接 return，依赖不变就再也
  // 不会重跑，圆点会永远停在 0×0（实测表现为左上角一个 18px 的小点）。
  const hook = fs.readFileSync(
    path.join(__dirname, '..', 'src/renderer/player/useSidebarDot.ts'),
    'utf8'
  );
  assert.ok(
    !/if \(!enabled \|\| !grid\) return;/.test(hook),
    'ref 为 null 时不许直接返回，应排队重试'
  );
  assert.match(hook, /requestAnimationFrame\(attach\)/, '需要等到容器挂上');
  assert.match(hook, /ready:/, '要暴露"是否已量到尺寸"，供组件决定是否渲染');

  const component = fs.readFileSync(
    path.join(__dirname, '..', 'src/renderer/components/SidebarToggleDot.tsx'),
    'utf8'
  );
  assert.match(component, /if \(hidden \|\| !dot\.ready\) return null;/, '未量到尺寸前不要渲染');
});

test('点一下收起侧栏，钮不会跟着视频区横移', () => {
  // 分数参照的是窗口，不是视频区。否则侧栏一收，视频区宽了 296px，钮会横移
  // 一两百像素 —— 用户会觉得"我明明放这儿，它自己跑了"，双击复位也会打空。
  const viewport = { width: 1480, height: 920 };
  const expanded = { left: 304, top: 48, width: 1168, height: 864 };
  const collapsed = { left: 8, top: 48, width: 1464, height: 864 };
  const position = { x: 0.5, y: 0.6 };

  const a = layoutSidebarDot(position, { width: viewport.width, height: viewport.height, bounds: expanded });
  const b = layoutSidebarDot(position, { width: viewport.width, height: viewport.height, bounds: collapsed });

  // 换算回窗口坐标后必须一致（误差只允许来自子像素取整前的浮点）
  assert.ok(Math.abs(a.left + expanded.left - (b.left + collapsed.left)) < 0.001, '横向不该漂');
  assert.ok(Math.abs(a.top + expanded.top - (b.top + collapsed.top)) < 0.001, '纵向不该漂');
  // 且都完整落在各自的视频区里
  assert.ok(a.left >= 0 && a.left + a.size <= expanded.width + 0.001);
  assert.ok(b.left >= 0 && b.left + b.size <= collapsed.width + 0.001);
});

test('视频区有偏移时拖动仍是 1:1，且贴边后不累计漂移', () => {
  const viewport = { width: 1480, height: 920 };
  const grid = { left: 304, top: 48, width: 1168, height: 864 };
  const start = { x: 0.35, y: 0.5 };
  const layout = layoutSidebarDot(start, { width: viewport.width, height: viewport.height, bounds: grid });

  const moved = moveSidebarDot(start, layout, 240, -120);
  const after = layoutSidebarDot(moved, { width: viewport.width, height: viewport.height, bounds: grid });
  assert.ok(Math.abs(after.left - (layout.left + 240)) < 0.001, '横向应严格跟手');
  assert.ok(Math.abs(after.top - (layout.top - 120)) < 0.001, '纵向应严格跟手');

  // 撞到底再往回拖 100px，必须立刻响应 100px（分数被夹住，不会攒下"欠账"）
  const far = moveSidebarDot(start, layout, 99999, 99999);
  const farLayout = layoutSidebarDot(far, { width: viewport.width, height: viewport.height, bounds: grid });
  assert.ok(Math.abs(farLayout.left + farLayout.size - grid.width) < 0.001, '应贴在视频区右沿');
  const back = moveSidebarDot(far, farLayout, -100, -100);
  const backLayout = layoutSidebarDot(back, { width: viewport.width, height: viewport.height, bounds: grid });
  assert.ok(Math.abs(backLayout.left - (farLayout.left - 100)) < 0.001, '回拖应立即生效');
});

test('拖拽时把指针事件留在宿主页面，否则 webview 会把事件吃掉', () => {
  // 实测：指针移到有内容的 <webview> 上方后，宿主页面收不到任何 pointermove，
  // 连 setPointerCapture 也没用 —— 浮钮会卡在原地不跟手。所以拖拽期间要铺一层
  // 全尺寸透明遮罩（只在拖拽期间存在），并把监听挂到 window 的捕获阶段。
  const hook = fs.readFileSync(
    path.join(__dirname, '..', 'src/renderer/player/useSidebarDot.ts'),
    'utf8'
  );
  assert.match(hook, /window\.addEventListener\('pointermove', onMove, true\)/, '监听要挂在 window 捕获阶段');
  assert.match(hook, /window\.addEventListener\('pointerup', onUp, true\)/);
  assert.ok(!/onPointerMove/.test(hook), '不要只靠按钮自己的 pointermove');
  assert.match(hook, /dragging,/, '要暴露拖拽状态给遮罩用');

  const component = fs.readFileSync(
    path.join(__dirname, '..', 'src/renderer/components/SidebarToggleDot.tsx'),
    'utf8'
  );
  assert.match(component, /\{dot\.dragging && <div className="sidebar-drag-shield"/, '只有拖拽时才铺遮罩');

  const css = fs.readFileSync(
    path.join(__dirname, '..', 'src/renderer/styles/shell.css'),
    'utf8'
  );
  assert.match(css, /\.sidebar-drag-shield\s*\{[^}]*position:\s*absolute/, '遮罩要覆盖视频区');
  assert.match(css, /\.sidebar-drag-shield\s*\{[^}]*inset:\s*0/, '遮罩要铺满视频区');
  // 遮罩必须在圆点之下，否则松手前就点不到圆点自己
  const shieldZ = Number(/:59/.test(css.match(/\.sidebar-drag-shield\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? NaN));
  const dotZ = Number(css.match(/\.sidebar-dot\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? NaN);
  assert.ok(dotZ > shieldZ, `圆点层级 ${dotZ} 应高于遮罩 ${shieldZ}`);
});
test('双击复位自己算，不依赖 DOM 的 dblclick', () => {
  // 实测：在 Electron 里两次 click 的 detail 已经到 2，但 dblclick 根本不派发
  // （远程调试合成事件是这样，真实双击也容易被第一次点击引起的重排打断）。
  const component = fs.readFileSync(
    path.join(__dirname, '..', 'src/renderer/components/SidebarToggleDot.tsx'),
    'utf8'
  );
  assert.match(component, /DOUBLE_CLICK_MS/, '要有自己的双击判定窗口');
  assert.match(component, /dot\.reset\(\)/, '第二次点击要复位位置');
  assert.ok(!/onDoubleClick/.test(component), '不要再挂 onDoubleClick');
});

test('拖到窗口外松手不会把遮罩留在画面上', () => {
  // 鼠标在窗口外松开时，pointerup 送不到这个窗口。没有兜底的话 dragging 会一直为真，
  // 遮罩常驻 —— 视频区的点击全被吃掉，正好退回这次要修掉的那个毛病。
  const hook = fs.readFileSync(
    path.join(__dirname, '..', 'src/renderer/player/useSidebarDot.ts'),
    'utf8'
  );
  assert.match(hook, /window\.addEventListener\('blur', onBlur\)/, '窗口失焦要收手');
  assert.match(hook, /window\.removeEventListener\('blur', onBlur\)/, '监听要跟着卸载');
  // 收手必须回到起点且不写存储：半路的位置不是用户想要的位置。
  const abandon = hook.match(/const abandon = \(\) => \{[\s\S]*?\n    \};/)?.[0] ?? '';
  assert.match(abandon, /setPosition\(current\.start\)/, '收手要回滚到按下时的位置');
  assert.ok(!/save\(/.test(abandon), '收手不能把半路位置存下来');
  assert.match(abandon, /setDragging\(false\)/, '收手要撤掉遮罩');

  // 拖拽中切到迷你窗/老板模式会让整块不渲染，dragging 也必须归零。
  const cleanup = hook.match(/return \(\) => \{[\s\S]*?setDragging\(false\);[\s\S]*?\n    \};/);
  assert.ok(cleanup, '尺寸监听的清理要顺手清掉 dragging');
});

test('几何只有一个行程口径，且布局 API 不再按位置传窗口尺寸', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src/shared/sidebar-dot.ts'),
    'utf8'
  );
  // 默认位置与布局各算一遍 travel 时，差 1px 就会表现成"松手跳一下"。
  const travelUses = (source.match(/resolveTravel\(/g) || []).length;
  assert.ok(travelUses >= 3, `resolveTravel 应被布局/默认值共用，实际出现 ${travelUses} 次`);
  assert.ok(
    !/Math\.max\(1,\s*viewW - size\)/.test(source),
    '默认位置不能自己再夹一次 travel（与 layout 的 0 口径不一致）'
  );
  // 窗口宽高和 bounds 总是成组出现，改成对象接收，避免 width/height 传错序。
  assert.match(source, /layoutSidebarDot\(\s*position: SidebarDotPosition,\s*frame: SidebarDotFrame/, '布局要用 frame 对象');
  assert.match(source, /export interface SidebarDotFrame/, 'frame 类型要导出');
});
