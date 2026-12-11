# YourOwn Live — 仓库约定

## Fork 工作流（重要）

这个仓库是 [Gyf0402/yourown-live](https://github.com/Gyf0402/yourown-live) 的 fork，用于本地开发。

```
origin    = ruslan33321/yourown-live   （本 fork，可推送）
upstream  = Gyf0402/yourown-live       （原作者仓库，只读）
```

### 分支职责

| 分支 | 职责 | 谁改它 |
|---|---|---|
| `main` | **上游的纯镜像**，必须与 `upstream/main` 完全一致 | 只由同步脚本快进 |
| `feat/pane-identity` | 本地开发分支，承载全部功能改动 | 日常开发 |

**永远不要在 `main` 上直接提交。** `main` 保持干净，是为了让 `git diff main` 永远只显示
"我们改了什么"，并在上游更新时能够无损快进。

### 更新上游

```bash
node scripts/sync-upstream.mjs            # 先 dry run 看会做什么
node scripts/sync-upstream.mjs --apply    # 实际执行
```

脚本按顺序做五件事，任一步失败都会停下而不损坏工作区：

1. 工作区不干净 → 拒绝运行（避免半途合并）
2. fetch upstream，**失败自动重试 3 次**（本机访问 GitHub 时断时续）
3. `main` 快进到 upstream 并推送；**若 main 有本地提交则中止**并给出修复指引
4. 合并 `main` 到 `feat/pane-identity`
5. 跑 Rust + JS 测试，通过后推送

### 冲突在哪里解决

**只在 `feat/pane-identity` 上解决，只解决一次。**

冲突主要来自双方改动同一批文件：
`src/renderer/components/TopBar.tsx`、`LivePane.tsx`、`src/renderer/App.tsx`、
`src/shared/types.ts`、`src/main/main.ts`。

因为 `main` 始终是干净的上游，冲突时对比基准清晰；若 `main` 混了自己的提交，冲突将难以判断。

## 构建与测试

```bash
pnpm build                    # tsc → vite → tsc(electron) → 同步原生模块
pnpm test                     # JS 测试
cd crates/livehub-core && cargo test   # Rust 测试
node scripts/build-windows.sh --skip-render   # Windows 便携包（交叉编译）
```

**注意：`pnpm build` 不重新编译 Rust。** 改了 `crates/` 下的代码必须先：

```bash
cd crates/livehub-core && cargo build --release
node scripts/build-native.mjs --sync-only
```

## 已知的坑

### 原生模块 `strip = true` 会破坏 macOS 产物

`Cargo.toml` 的 release profile **必须保持 `strip = false`**。开启后 macOS arm64 的
`.node` 会出现 `mis-aligned LINKEDIT string pool`，`dlopen` 直接失败——编译成功但加载不了。

### 斗鱼 CDN 拒绝 rustls 指纹

录制器用 `wreq`（BoringSSL）而非 `reqwest`（rustls）拉流。斗鱼 CDN 对 rustls 的默认 TLS
指纹直接回 `fatal alert: HandshakeFailure`，浏览器形态的指纹才能通过。

### 斗鱼签名脚本必须在页面顶层执行

`src/main/douyu-signer.ts` 里远程脚本**不能**包在 IIFE 或 `new Function` 里：斗鱼的
`function ub98484234` 是顶层声明，包裹后声明留在局部作用域，签名永远返回空。同时脚本末尾
必须接 `void 0`，否则返回值不可结构化克隆。

### 测试残留

测试用「进程 ID 唯一目录」避免互相干扰，因此跑一轮会留下约 0.1 MB 临时文件。需要清理时：

```bash
node scripts/clean-test-artifacts.mjs          # 只报告
node scripts/clean-test-artifacts.mjs --apply  # 实际清理（只动系统临时目录）
```

## 排障工具

- `scripts/diag-douyu-signer.mjs` — 复现斗鱼签名链路（斗鱼改接口时先跑这个）
- `scripts/diag-recording.mjs` — 录制端到端诊断，产出的 mp4 可直接用 ffprobe 检查

## 文件操作约束

遵循工作区根目录 `AGENTS.md`：**严禁删除文件**。需要清理临时文件时先取得人工确认。
