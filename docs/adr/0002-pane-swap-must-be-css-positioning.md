# 分屏互换必须通过 CSS 定位，而非 DOM 重排

分屏互换要求正在播放的视频不中断。实测（Electron 45.3.4 / macOS，真实 React 19 协调器）表明：无论 React key 用 slotIndex 还是 uid，只要 <webview> 元素在 DOM 中被移动到另一个位置，其 Chromium guest 就会被销毁重建，webContentsId 随之变化（A: 4→6）。React 的 key 复用只能保证宿主 DOM 节点被移动，救不了 guest。

把 webview 固定在 DOM 中的位置、仅通过 CSS（left/top/transform）改变其视觉位置时，guest 完整存活，webContentsId 不变（A: 2→2, B: 3→3），视觉位置正常交换。

**Consequences**：分屏互换不能再通过重排 children 实现。所有分屏必须（1）按固定顺序渲染，（2）绝对定位在同一个定位上下文中，（3）互换时只改定位属性。布局切换（1x1/1x2/2x1/1+2/2x2）同样需要遵守这一点，否则切换布局也会重建 guest。

**Considered Options**：调整 React key（被实测否决）；互换后从快照恢复播放进度（单页应用状态无法恢复，治标）。
