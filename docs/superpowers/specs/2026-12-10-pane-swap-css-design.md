# 分屏互换不断播 — 设计文档（v2，基于实测）

> 日期：2026-12-09
> 分支：feat/pane-identity
> 前置证据：`docs/superpowers/specs/experiment-2026-12-09-key-vs-css.json`、`-css-swap.json`、`docs/adr/0002-pane-swap-must-be-css-positioning.md`

## 1. 结论性的实测事实

在 Electron 45.3.4 / macOS、真实 React 19 协调器下实测：

| 做法 | webContentsId 是否保留 |
| --- | --- |
| React key 用 slotIndex，互换后重排 children | 变（A 2→3） |
| React key 用 uid，互换后重排 children | **仍然变**（A 4→6） |
| DOM 顺序固定，只改 CSS left | **不变**（A 2→2, B 3→3） |

因此：**任何让 `<webview>` 在 DOM 中被移动的做法都会重建 guest**。React 的 key 复用只保证宿主节点被移动，救不了 guest。唯一可行路径是让 webview 节点在 DOM 中永不改变相对位置，用 CSS 表达布局。

## 2. 目标与非目标

**目标**
- 拖拽互换两个分屏后，两路视频都不中断
- 互换后弹幕、音量、独听、清晰度跟随各自内容

**非目标（本次不做）**
- 布局切换（1x2 → 2x2 等）不重建 guest。这是独立问题，风险独立，单独立项。
- 分屏跨 slot 拖入新内容的行为变化

**反目标**
- 牺牲现有布局能力（1x1/1x2/2x1/1+2/2x2、拖拽调比例、最大化、全屏）

## 3. 约束

- `.split-grid` 当前是 CSS Grid，靠自动流摆位置（`stage.css:5-44`）。要改为绝对定位子元素。
- `1+2` 布局有一条特殊规则：第一个 pane 跨两行（`stage.css:33-35`）。改为定位时必须显式表达。
- 最大化时所有 pane 收缩到同一格（`SplitGrid.tsx:236-238`）。
- 分屏有进入动画 `livehub-pane-enter`（`stage.css:135`），改变定位方式后要确认动画仍正常。
- 面板尺寸依赖 `container: pane / size`（`stage.css:125`），绝对定位后容器查询需验证仍生效。

## 4. 方案

### 4.1 固定身份决定渲染顺序

`settings.panes` 数组按 **uid 首次分配的固定顺序**渲染，而不是按 slotIndex 或数组下标。具体做法：渲染前按 uid 的稳定排序（例如一次性生成的序号）取出 4 个 pane，**始终渲染同样 4 个节点、同样顺序**。

> 简化：因为 `settings.panes` 数组本身就是稳定顺序（互换时 `handleSwapPanes` 是交换对象内容、数组位置不变），可以直接 `settings.panes.map(...)` 渲染全部 4 个，用 CSS 决定每个的可见性与位置。这样 DOM 顺序天然稳定。

### 4.2 位置由 CSS 常量表决定

把每种布局映射为「slot 索引 → 百分比矩形」的常量表：

```ts
type Rect = { left: string; top: string; width: string; height: string };
function slotRect(layout, slotIndex, colRatio, rowRatio): Rect | null  // null = 该 slot 在此布局下不可见
```

每个 pane 的 DOM 位置按它的 `slotIndex` 查表得到，通过 inline style 的 `left/top/width/height` 应用。

**互换时发生什么**：pane 对象在数组中的位置不变、DOM 顺序不变，只有两个 pane 的 `slotIndex` 互换 → 它们查到的 Rect 互换 → 只改 CSS 定位属性 → guest 存活。

### 4.3 不可见的 pane

布局为 1x2 时 slot 2、3 无位置。把这些 pane 容器设为 `visibility: hidden` + 零尺寸，**但保持挂载**，这样切回 2x2 时不重建。

> 风险：不可见 pane 若仍播放会浪费资源。现有代码已有「不可见自动休眠」逻辑（README 提到的省流休眠），需要确认它对这些 pane 生效。

## 5. 被否决的方案

- **改 React key**（原计划）：实测无效，见 ADR-0002。
- **互换后快照恢复播放进度**：单页应用（抖音）状态无法恢复，治标。
- **用一个 webview 承载所有分屏**：需要重写播放与弹幕架构，范围远超本问题。

## 6. 用户已确认的决策

| 决策点 | 选择 |
| --- | --- |
| 范围 | 先只做互换不断播，布局切换单独立项（方案 C） |
| 属性归属 | 跟着内容走（音量、清晰度、弹幕、独听） |
| 分支策略 | main 保持可构建，功能在 feat/pane-identity |

## 7. 待验证的风险点

1. **容器查询**：`container: pane / size` 在绝对定位下是否仍能正确触发响应式工具栏收缩。
2. **进入动画**：`livehub-pane-enter` 是否与绝对定位冲突。
3. **省流休眠**：不可见 pane 是否仍会占带宽/解码资源。
4. **拖拽调比例**：`settings.splitRatios` 的实时更新要能驱动 inline style 重算，且**不得触发 DOM 重排**（只改 style 是安全的）。
5. **弹幕渲染目标**：DanmakuOverlay 是否依赖 pane 在 grid 中的位置。

这五点都要在实现时逐个验证，前三点可以用本机的 Electron 实测确认。

