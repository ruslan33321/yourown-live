# 分屏互换不断播（CSS 定位方案）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** 拖拽互换两个分屏后，两路视频都不中断。

**Architecture:** 分屏节点在 DOM 中的顺序固定不变（始终渲染 settings.panes 的 4 个元素），每个分屏的可视位置由它自己的 slotIndex 查一张矩形表得到，通过 inline style 的 left/top/width/height 表达。互换时只有两个 pane 的 slotIndex 交换，因此只改变 style，不移动 DOM 节点 —— 实测这样 Chromium guest 不会被销毁。

**Tech Stack:** TypeScript、React 19、Electron 45、node:test

**Spec:** docs/superpowers/specs/2026-12-10-pane-swap-css-design.md

## Global Constraints

- 分屏节点不得因互换或比例调整而改变 DOM 顺序；只能改 style
- 不可见的分屏保持挂载但应停止播放（复用现有 isObscured 休眠机制）
- 五种布局 1x1 / 1x2 / 2x1 / 1+2 / 2x2 的可视区域必须与改造前一致
- 两个 tsconfig 都必须通过：tsc -p tsconfig.electron.json 与 tsc --noEmit

## 已实测确认的前提

| 事实 | 证据 |
| --- | --- |
| 改 DOM 顺序重建 guest，改 React key 救不了 | specs/experiment-2026-12-09-key-vs-css.json |
| 固定顺序 + 只改 left，guest 存活 | specs/experiment-2026-12-09-css-swap.json |
| 绝对定位下容器查询与 webview 尺寸正常 | 本机 Electron 实测 |
| 0 尺寸 + visibility:hidden 后 guest 存活 | 本机 Electron 实测 |

## Review Focus

1. **五种布局的视觉一致性**：改造后每种布局的分屏位置、比例、间距必须和现在完全一样。
2. **拖拽调比例**：拖动中缝时只改 style，画面不中断。
3. **不可见分屏**：切到 1x2 后 slot 2/3 停止拉流；切回 2x2 时恢复播放。
4. **最大化**：双击放大一路时其余消失，再双击恢复原位。
5. **全屏**：进行中的分屏全屏后位置正确。

---

### Task 1: slotRect 纯函数与布局表

**Files:**
- Create: src/shared/pane-layout.ts
- Test: tests/pane-layout.test.cjs

**Interfaces:**
- Consumes: 无
- Produces:
  - export interface PaneRect { left: string; top: string; width: string; height: string }
  - export function slotRect(layout: LayoutMode, slotIndex: number, colRatio: number, rowRatio: number): PaneRect | null —— 返回该 slot 在给定布局下的可视矩形（百分比字符串）；不可见时返回 null

> 百分比基于容器宽高；gap 由样式层处理，不进入此函数。

- [ ] **Step 1: 写失败的测试**

```js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { slotRect } = require('../dist-electron/shared/pane-layout.js');

test('1x1 shows only slot 0 full area', () => {
  assert.deepEqual(slotRect('1x1', 0, 50, 50), { left: '0%', top: '0%', width: '100%', height: '100%' });
  assert.equal(slotRect('1x1', 1, 50, 50), null);
});

test('1x2 splits horizontally by colRatio', () => {
  assert.deepEqual(slotRect('1x2', 0, 40, 50), { left: '0%', top: '0%', width: '40%', height: '100%' });
  assert.deepEqual(slotRect('1x2', 1, 40, 50), { left: '40%', top: '0%', width: '60%', height: '100%' });
  assert.equal(slotRect('1x2', 2, 40, 50), null);
});

test('2x1 splits vertically by rowRatio', () => {
  assert.deepEqual(slotRect('2x1', 0, 50, 30), { left: '0%', top: '0%', width: '100%', height: '30%' });
  assert.deepEqual(slotRect('2x1', 1, 50, 30), { left: '0%', top: '30%', width: '100%', height: '70%' });
});

test('2x2 forms four quadrants', () => {
  assert.deepEqual(slotRect('2x2', 0, 50, 50), { left: '0%', top: '0%', width: '50%', height: '50%' });
  assert.deepEqual(slotRect('2x2', 3, 50, 50), { left: '50%', top: '50%', width: '50%', height: '50%' });
});

test('1+2 puts slot 0 full height on the left', () => {
  assert.deepEqual(slotRect('1+2', 0, 60, 50), { left: '0%', top: '0%', width: '60%', height: '100%' });
  assert.deepEqual(slotRect('1+2', 1, 60, 50), { left: '60%', top: '0%', width: '40%', height: '50%' });
  assert.deepEqual(slotRect('1+2', 2, 60, 50), { left: '60%', top: '50%', width: '40%', height: '50%' });
  assert.equal(slotRect('1+2', 3, 60, 50), null);
});

test('out-of-range slot returns null for every layout', () => {
  for (const l of ['1x1', '1x2', '2x1', '1+2', '2x2']) {
    assert.equal(slotRect(l, 9, 50, 50), null);
  }
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json && node --test tests/pane-layout.test.cjs
Expected: FAIL —— 找不到 dist-electron/shared/pane-layout.js

- [ ] **Step 3: 实现 slotRect**

新建 src/shared/pane-layout.ts。按 layout 分支计算矩形，全部返回百分比字符串。slot 超出该布局可视数量时返回 null。colRatio/rowRatio 的区间钳制由调用方负责，函数内不钳制。

- [ ] **Step 4: 运行测试确认通过**

Run: cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json && ./node_modules/.bin/tsc --noEmit && node --test tests/pane-layout.test.cjs
Expected: PASS，6 个测试全过，两条 tsc 均 EXIT=0

- [ ] **Step 5: 提交**

```bash
git add src/shared/pane-layout.ts tests/pane-layout.test.cjs
git commit -m "feat(pane): add slotRect layout table for absolute pane placement"
```

---

### Task 2: SplitGrid 改为固定顺序 + 绝对定位

**Files:**
- Modify: src/renderer/components/SplitGrid.tsx:236-357
- Modify: src/renderer/styles/stage.css:5-44

**Interfaces:**
- Consumes: slotRect (Task 1)
- Produces: 无

> **关键约束**：渲染必须变成 settings.panes.map(...)（全部 4 个，顺序固定），每个 pane 的矩形由它自己的 slotIndex 查 slotRect 得到。不可见的 pane（rect 为 null）仍要渲染，用 visibility: hidden + 零尺寸，并把 isObscured 传 true 以触发省流休眠。

- [ ] **Step 1: 改渲染循环**

把 visiblePanes.map(...) 改为 settings.panes.map(...)。对每个 pane 计算 const rect = settings.layout 与 pane.slotIndex 交给 slotRect 的结果。rect 为 null 时不渲染为可见，但仍保留节点。给容器加 inline style：rect 存在时用 position: absolute 与 left/top/width/height；rect 为 null 时用 visibility: hidden、width: 0、height: 0、left: 0、top: 0。

- [ ] **Step 2: 处理最大化**

最大化时该槽位独占全屏矩形，其余视作不可见。把 effectiveMaxSlot 判断并入 rect 计算：仅当 effectiveMaxSlot === null 或等于 pane.slotIndex 时才给 rect，否则为 null。

- [ ] **Step 3: 不可见 pane 休眠**

把「rect 为 null」并入传给 LivePane 的 isObscured，复用 LivePane.tsx:885 的断流逻辑。

- [ ] **Step 3b: 改写拖拽调比例的实时预览**

  现有实现（SplitGrid.tsx:171-189）在拖动时直接改 `grid.style.gridTemplateColumns/Rows`，绕开 React 以获得 0 重渲染。改成绝对定位后，网格轨道不再决定布局，必须改为**遍历所有 pane 节点、按新的 col/row 比值重新计算并写入它们的 inline style**。

  具体做法：在 `applyDomPreview` 里，用 `grid.querySelectorAll('[data-pane-slot]')` 拿到每个 pane 节点，读取它的 `data-pane-slot`，调用 `slotRect(layout, slot, col, row)`，把结果写进该节点的 `style.left/top/width/height`。这仍然不触发 React 重渲染，保持原有的性能特征。

  为此，pane 容器需要带上 `data-pane-slot={pane.slotIndex}` 属性。

- [ ] **Step 4: 改 CSS**

stage.css 的 .split-grid 保留 position: relative 与尺寸，删除或停用 display: grid 与各布局的 grid-template-* 规则。.pane-wrapper 已有 position: relative，绝对定位由 inline style 覆盖。

> **注意**：原 CSS 的 1+2 用 1.75fr 1fr 写死比例，与 JS 里 colRatio 默认 64 不一致。改为矩形表后统一由 colRatio 驱动（64% 而非 63.6%），这是有意的统一。

- [ ] **Step 5: 类型检查**

Run: cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json && ./node_modules/.bin/tsc --noEmit
Expected: 两条均 EXIT=0

- [ ] **Step 6: 本机 Electron 冒烟测试**

Run: cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json && ./node_modules/.bin/vite build && node_modules/.bin/electron .
Expected: 应用启动无报错，1x2 布局两个分屏正常显示

- [ ] **Step 7: 提交**

```bash
git add src/renderer/components/SplitGrid.tsx src/renderer/styles/stage.css
git commit -m "feat(pane): position panes absolutely by slotRect so swaps keep webviews alive"
```

---

## 人工验证清单（Windows）

- [ ] 1x2 两个分屏互换：两端视频都不中断，控制台 webContentsId 不变
- [ ] 2x2 四屏互换任意两个：不中断
- [ ] 拖动中缝调比例：不中断
- [ ] 1x2 切到 2x2：新增的两个分屏正常加载
- [ ] 2x2 切到 1x2：slot 2/3 停止拉流（网络面板无持续请求）
- [ ] 双击最大化某一路：其余隐藏且停流；再双击恢复
- [ ] 五种布局的位置、比例、间距与改造前一致

## 明确不在本次范围

- 布局切换时新增分屏的重建（切到 2x2 时 slot 2/3 是新出现的，加载是预期行为）
- 拖拽跨 slot 灌入新内容

