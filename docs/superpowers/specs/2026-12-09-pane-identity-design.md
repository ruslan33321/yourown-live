# 分屏 pane 身份化改造 — 设计文档

> 日期：2026-12-09
> 分支：`feat/pane-identity`
> 基线：`main` = upstream v0.1.18 + 安全修复

## 1. 意图与动机

**问题**：拖拽两个分屏互换位置后，正在播放的视频会中断，webview 页面重新加载。

**根因**（已定位）：

React 用**位置**当组件身份，但互换操作是「换内容、留位置」。

```tsx
// SplitGrid.tsx:293 —— key 是 slotIndex
<LivePane key={pane.slotIndex} ... />
// LivePane.tsx:3058 —— key 里含 url
<webview key={`web-${pane.slotIndex}-${pane.url}-${webUaMode}`} ... />
```

`handleSwapPanes`（App.tsx:1293-1301）把内容搬了位置但 slotIndex 不变。于是 React 认为「slot 0 这个组件一直在，只是 props 变了」，走更新流程；而 webview 的 key 含 `pane.url`，URL 一变就被卸载重建 —— 页面从头加载，播放中断。

**用户诉求**：整个分屏系统可以自由换位而不丢失状态。

## 2. 目标与非目标

**目标**
- 拖拽互换后，两个分屏的 webview **不重建**，播放不中断
- 分屏的属性（音量、清晰度、弹幕开关、缩放、独听等）**跟着内容走**
- 向后兼容：老存档（无 uid）可正常加载

**非目标**
- 不改变现有布局模式（1x1 / 1x2 / 2x1 / 1+2 / 2x2）
- 不改拖拽交互方式（仍是拖拽互换）
- 不实现「拖拽即合并」语义（那是另一个功能）

**反目标**（即使实现也不接受）
- 让用户因这次改动丢失收藏、分组或设置
- 引入需要用户手动迁移存档的步骤

## 3. 约束

- 存档结构 `PersistedState.settings.panes`（`types.ts:71`）会被修改，必须向后兼容
- `pane` 数组通过 `slice(0, visibleCount)` 按位置截取（App.tsx:602/676/702），这个语义要保留
- webview 的 key 需要保留 `url`：**同一槽位换新地址时仍应重建**（这是正确行为）
- 无 Electron 运行时环境，无法在本机做运行时验证，需在 Windows 实测

## 4. 方案

### 4.1 选定方案：`uid` 作为 pane 唯一身份

给 `PaneSlot` 增加 `uid: string` 字段，作为 pane 的稳定身份。

- 创建 pane 时生成 uid
- **swap 时 uid 跟着内容走**（因为 uid 就是内容的一部分）
- React key 改用 `uid`
- webview key 改为 `${uid}-${url}`（uid 在前，url 变化仍重建）

### 4.2 被否决的方案

**方案 B：用 `channelId + url` 组合当 key**
零迁移，但两个空 pane 会 key 冲突；同一地址放进两个 pane 也冲突；换 URL 仍重建。不可靠。

**方案 C：不改身份，拖完重放**
webview 必然重建，播放进度无法恢复，抖音这类 SPA 页面状态基本救不回来。治标不治本。

## 5. 用户已确认的决策

| 决策点 | 用户选择 |
|---|---|
| 互换时属性归属 | **跟着内容一起搬到新位置** |
| 独听状态 | **绑定到内容，跟着走** |
| 开发分支策略 | `main` 保持可构建，功能在 `feat/pane-identity` 上做 |

## 6. 实现要点（待施工）

1. `types.ts`：`PaneSlot` 加 `uid: string`
2. `App.tsx:89`：初始 pane 生成 uid
3. `main.ts:240-246`：加载存档时给缺失 uid 的 pane 补生成（迁移点）
4. `App.tsx:1287` `handleSwapPanes`：交换时 uid 随内容移动（本质是交换两个 pane 对象，uid 自然跟随）
5. `SplitGrid.tsx:293`：`key={pane.slotIndex}` → `key={pane.uid}`
6. `LivePane.tsx:3058`：`key={`web-${pane.slotIndex}-${pane.url}-${webUaMode}`}` → `key={`web-${pane.uid}-${pane.url}-${webUaMode}`}`
7. **独听改造**：`soloSlotIndex` 按 slotIndex 存储，但互换时已经做了 `fromSlot↔toSlot` 切换（App.tsx:1302-1304）。需要确认这个现有逻辑是否已满足「跟着内容走」——若是，则无需改动；否则改存 uid。

## 7. 待回答的问题

- **独听**：`handleSwapPanes` 里已有 `nextSolo` 的 from↔to 交换逻辑（App.tsx:1302-1304），这个逻辑在「按槽位存独听」的语义下，结果恰好等于「独听跟着内容走」。需要在实现时验证，可能**不需要额外改动**。

## 8. 留给实现者的决定

- uid 生成方式：`crypto.randomUUID()`（浏览器与 Electron 主进程都可用）
- uid 是否写入存档：写入（否则每次启动重建，失去一致性）
- 迁移实现位置：`main.ts` 的加载路径（单一入口，覆盖所有老存档）
