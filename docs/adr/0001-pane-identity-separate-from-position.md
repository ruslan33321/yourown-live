# 分屏身份与位置分离

分屏（pane）此前只有 `slotIndex` 作为标识，导致 React 用位置当组件身份。互换两个分屏时，内容换了位置而 key 不变，webview 因 `key` 中含 URL 被卸载重建，正在播放的视频中断。我们决定给每个分屏增加稳定的 `uid`，用 `uid` 而非 `slotIndex` 作为渲染 key；分屏的所有属性（音量、清晰度、弹幕、独听、放大、全屏）都归属于分屏本身并随其移动。

**Considered Options**：用 `channelId + url` 组合当 key 零迁移，但两个空分屏会冲突、同地址放两个分屏也冲突、换 URL 仍重建，不可靠。不改身份而在互换后重放 webview 只能治标：播放进度无法恢复，单页应用的状态基本救不回来。

**Consequences**：`PersistedState.settings.panes` 新增 `uid` 字段，需要对旧存档做补生成迁移；`slotIndex` 仍然决定位置和可见性，`uid` 只决定身份，两者不可互换使用。
