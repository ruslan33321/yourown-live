#!/bin/bash
# ============================================================================
# build-windows.sh - 在 macOS 上交叉构建 YourOwn Live 的 Windows 便携包
#
# 为什么需要 cargo-xwin：Rust 的 x86_64-pc-windows-msvc target 依赖 MSVC 的
# link.exe，macOS 上没有。cargo-xwin 会下载一份 Windows SDK/CRT，配合
# llvm 的 clang-cl 与 lld-link 完成链接。缺一样都编不出来。
#
# 用法：
#   ./build-windows.sh                # 增量构建，出便携 zip
#   ./build-windows.sh --clean        # 先清 release/ 与 Windows target，再全量构建
#   ./build-windows.sh --skip-render  # 不重跑 tsc/vite，直接用现有 dist
#   ./build-windows.sh --out <dir>    # 自定义输出目录（默认 release/）
#   ./build-windows.sh --no-zip       # 只出目录，不打 zip
#   ./build-windows.sh --keep-foreign # 保留 app.asar.unpacked 里的非 Windows .node
#
# 为什么默认不清 release/：
#   electron-builder 每次都会重建 win-unpacked/，旧文件不会混进新包，
#   所以日常构建不需要清。release/ 里可能有手动留下的产物或旧版包，
#   默认删掉风险大于收益。只有构建出现诡异结果时再用 --clean。
# ============================================================================
set -euo pipefail

# 脚本位于 <repo>/scripts/，项目根是它的上一级
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_DIR"

# clang-cl 与 lld-link 不在默认 PATH（brew 装在 opt 下），整条脚本都要用
export PATH="/opt/homebrew/opt/llvm/bin:/opt/homebrew/opt/lld/bin:$PATH"

TARGET="x86_64-pc-windows-msvc"
CRATE_DIR="crates/livehub-core"
# 构建中间产物（win-unpacked 等）留在仓库内，避免污染分发目录
BUILD_DIR="release"
# 最终 zip 落到分发目录，与 ycmh 的产物放在一起
DIST_DIR="${YOL_DIST_DIR:-$HOME/ycmh-dist}"

CLEAN=0
SKIP_RENDER=0
NO_ZIP=0
KEEP_FOREIGN=0
KEEP_RELEASE_ZIPS=0
OUT=""
while [ $# -gt 0 ]; do
    case "$1" in
        --clean)        CLEAN=1 ;;
        --skip-render)  SKIP_RENDER=1 ;;
        --no-zip)       NO_ZIP=1 ;;
        --keep-foreign) KEEP_FOREIGN=1 ;;
        --keep-release-zips) KEEP_RELEASE_ZIPS=1 ;;
        --out)          OUT="$2"; shift ;;
        *) echo "未知参数: $1" >&2; exit 1 ;;
    esac
    shift
done

# --out 只影响最终 zip 的落点；构建中间目录固定为 $BUILD_DIR
if [ -z "$OUT" ]; then OUT="$DIST_DIR"; fi
case "$OUT" in
    "/"|"$HOME"|"$HOME/"|"")
        echo "错误: 输出目录解析为空或落在 HOME，拒绝继续" >&2
        exit 1
        ;;
esac

VERSION="$(grep -m1 '^  "version":' "$PROJECT_DIR/package.json" | sed -E 's/.*"version": *"([^"]+)".*/\1/')"
if [ -z "$VERSION" ]; then
    echo "错误: 无法从 package.json 读取 version" >&2
    exit 1
fi
HEAD_SHA="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
DIRTY=""
if ! git diff --quiet 2>/dev/null || ! git diff --cached --quiet 2>/dev/null; then
    DIRTY="-dirty"
fi

echo "=== YourOwn Live Windows 交叉打包（macOS -> Windows）==="
echo "版本:   $VERSION"
echo "提交:   $HEAD_SHA$DIRTY"
echo "构建:   $BUILD_DIR/win-unpacked"
if [ "$CLEAN" -eq 1 ]; then echo "模式:   清理后全量构建"; else echo "模式:   增量构建"; fi
echo ""

# ----------------------------------------------------------------------------
# [1/6] 工具链自检 - 缺一样就停，别等编到一半才炸
# ----------------------------------------------------------------------------
echo "[1/6] 工具链自检..."
MISSING=0
for tool in cargo-xwin lld-link clang-cl zip unzip node; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        echo "  x 缺 $tool"
        MISSING=1
    else
        echo "  ok $tool"
    fi
done
if ! rustup target list --installed 2>/dev/null | grep -q "^$TARGET$"; then
    echo "  x 缺 rustup target: rustup target add $TARGET"
    MISSING=1
else
    echo "  ok rustup target $TARGET"
fi
if [ "$MISSING" -ne 0 ]; then
    echo ""
    echo "工具链不齐。补齐方式：" >&2
    echo "  brew install llvm lld" >&2
    echo "  cargo install cargo-xwin" >&2
    echo "  rustup target add $TARGET" >&2
    exit 1
fi

# ----------------------------------------------------------------------------
# [2/6] 渲染层与主进程构建
# ----------------------------------------------------------------------------
if [ "$SKIP_RENDER" -eq 1 ]; then
    echo ""
    echo "[2/6] 跳过渲染层构建（--skip-render）"
else
    echo ""
    echo "[2/6] 构建 TypeScript 与前端产物..."
    ./node_modules/.bin/tsc -p tsconfig.electron.json
    ./node_modules/.bin/tsc --noEmit
    ./node_modules/.bin/vite build
    echo "  ok 产物已生成"
fi

# ----------------------------------------------------------------------------
# [3/6] 交叉编译 Windows 原生模块
# ----------------------------------------------------------------------------
echo ""
echo "[3/6] 交叉编译 livehub-core ($TARGET)..."
DLL="$CRATE_DIR/target/$TARGET/release/livehub_core.dll"
if [ "$CLEAN" -eq 1 ]; then
    echo "  清理 Windows target 缓存..."
    rm -rf "$CRATE_DIR/target/$TARGET"
fi
cargo xwin build --manifest-path "$CRATE_DIR/Cargo.toml" --release --target "$TARGET"
if [ ! -f "$DLL" ]; then
    echo "错误: 未生成 $DLL" >&2
    exit 1
fi
NODE_NAME="livehub-core.win32-x64-msvc.node"
mkdir -p src/native dist-electron/native
# 源头隔离：打包前把两个 native 目录里非 Windows 的 .node 挪走（不是删除），
# 这样 electron-builder 根本看不到它们，不依赖事后从 asar.unpacked 里剔除。
# 构建结束后由 trap 原样挪回，本地 macOS 开发不受影响。
FOREIGN_STASH="$(mktemp -d)"
restore_foreign() {
    for dir in src/native dist-electron/native; do
        [ -d "$dir" ] || continue
        for f in "$FOREIGN_STASH/$dir"/*.node; do
            [ -e "$f" ] || continue
            mv "$f" "$dir/" 2>/dev/null || true
        done
    done
    rm -rf "$FOREIGN_STASH"
}
trap restore_foreign EXIT
for dir in src/native dist-electron/native; do
    [ -d "$dir" ] || continue
    mkdir -p "$FOREIGN_STASH/$dir"
    for f in "$dir"/*.node; do
        [ -e "$f" ] || continue
        base="$(basename "$f")"
        case "$base" in
            livehub-core.win32-*.node) ;;
            *)
                mv "$f" "$FOREIGN_STASH/$dir/"
                echo "  暂存非 Windows 模块: $dir/$base"
                ;;
        esac
    done
done
cp "$DLL" "src/native/$NODE_NAME"
cp "$DLL" "dist-electron/native/$NODE_NAME"
SIZE_KB=$(( $(stat -f%z "$DLL") / 1024 ))
echo "  ok $NODE_NAME ($SIZE_KB KB)"

# ----------------------------------------------------------------------------
# [4/6] electron-builder 打包（仅目录，NSIS 需要 wine 所以跳过）
# ----------------------------------------------------------------------------
echo ""
echo "[4/6] electron-builder 打包 win-unpacked..."
if [ "$CLEAN" -eq 1 ] && [ -d "$BUILD_DIR/win-unpacked" ]; then
    echo "  清理旧的 win-unpacked..."
    rm -rf "$BUILD_DIR/win-unpacked"
fi
# 走镜像：直连 GitHub 下 Electron Windows 二进制经常超时
export ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
export ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
# 只要 dir：NSIS 安装包需要 wine 跑 makensis，macOS 上没有
./node_modules/.bin/electron-builder --win --dir --x64 --publish never \
    --config.directories.output="$BUILD_DIR"
UNPACKED="$BUILD_DIR/win-unpacked"
if [ ! -d "$UNPACKED" ]; then
    echo "错误: 未生成 $UNPACKED" >&2
    exit 1
fi
echo "  ok $UNPACKED"

# ----------------------------------------------------------------------------
# [5/6] 剔除打包进包里的其它平台原生模块
#     package.json 的 asarUnpack 用 *.node 通配，会把 macOS 版也带进来。
#     程序按平台名查找，多余文件不影响运行，但白占体积且容易误导。
# ----------------------------------------------------------------------------
echo ""
echo "[5/6] 清理包内非 Windows 原生模块..."
NATIVE_DIR="$UNPACKED/resources/app.asar.unpacked/dist-electron/native"
if [ "$KEEP_FOREIGN" -eq 1 ]; then
    echo "  跳过（--keep-foreign）"
elif [ -d "$NATIVE_DIR" ]; then
    REMOVED=0
    for f in "$NATIVE_DIR"/*.node; do
        [ -e "$f" ] || continue
        base="$(basename "$f")"
        case "$base" in
            livehub-core.win32-*.node) ;;
            *)
                rm -f "$f"
                echo "  移除 $base"
                REMOVED=$((REMOVED + 1))
                ;;
        esac
    done
    if [ "$REMOVED" -eq 0 ]; then echo "  无需清理"; fi
else
    echo "  未找到原生模块目录，跳过"
fi

# ----------------------------------------------------------------------------
# [6/6] 打便携 zip
# ----------------------------------------------------------------------------
echo ""
ZIP_NAME="YourOwn-Live-${VERSION}-win-x64-Portable-${HEAD_SHA}${DIRTY}.zip"
ZIP_PATH="$OUT/$ZIP_NAME"
if [ "$NO_ZIP" -eq 1 ]; then
    echo "[6/6] 跳过打包（--no-zip）"
else
    echo "[6/6] 打便携 zip 到 $OUT..."
    mkdir -p "$OUT"
    # 先打到构建目录，成功后再移到分发目录，避免中途失败留下半个包
    TMP_ZIP="$BUILD_DIR/.$ZIP_NAME.tmp"
    rm -f "$TMP_ZIP"
    ( cd "$UNPACKED" && zip -qr "$OLDPWD/$TMP_ZIP" . )
    rm -f "$ZIP_PATH"
    mv "$TMP_ZIP" "$ZIP_PATH"
    ZIP_MB=$(( $(stat -f%z "$ZIP_PATH") / 1024 / 1024 ))
    echo "  ok $ZIP_NAME (${ZIP_MB} MB)"

    # 第三层校验：直接查最终 zip 里有没有非 Windows 的 .node。
    # 前两层（源头隔离 + 打包后剔除）任一失效，这里会拦住。
    STRAY="$(unzip -Z1 "$ZIP_PATH" | grep '\.node$' | grep -v 'livehub-core\.win32-' || true)"
    if [ -n "$STRAY" ]; then
        echo "" >&2
        echo "错误: zip 内仍含非 Windows 原生模块：" >&2
        echo "$STRAY" >&2
        echo "已中止，请检查 package.json 的 asarUnpack 规则。" >&2
        exit 1
    fi
    echo "  校验: zip 内原生模块均为 Windows 版"
fi

# ----------------------------------------------------------------------------
# [7/7] 清理 release/ 里的中间产物
#     最终 zip 已经挪到分发目录，release/ 里剩下的都是可重建的垃圾：
#     - 每次构建都会累积的 Portable zip 副本（早期版本会落在 release/）
#     - NSIS 的 .nsis.7z（本机打不了安装包，那是上次失败留下的）
#     win-unpacked/ 与 builder-debug.yml 保留，下次构建直接复用，省 1 分钟
# ----------------------------------------------------------------------------
echo ""
echo "[7/7] 清理 $BUILD_DIR 中间产物..."
CLEANED=0
if [ "$KEEP_RELEASE_ZIPS" -eq 1 ]; then
    echo "  跳过（--keep-release-zips）"
else
    for f in "$BUILD_DIR"/YourOwn-Live-*-win-x64-Portable*.zip "$BUILD_DIR"/*.nsis.7z; do
        [ -e "$f" ] || continue
        SIZE_MB=$(( $(stat -f%z "$f") / 1024 / 1024 ))
        rm -f "$f"
        echo "  移除 $(basename "$f") (${SIZE_MB} MB)"
        CLEANED=$((CLEANED + 1))
    done
    if [ "$CLEANED" -eq 0 ]; then echo "  无需清理"; fi
fi

echo ""
echo "=== 完成 ==="
echo "构建: $UNPACKED"
if [ "$NO_ZIP" -eq 0 ]; then echo "产物: $ZIP_PATH"; fi
echo ""
echo "提醒：交叉编译产物无法在本机验证，请在 Windows 上实测启动。"
echo "      若原生模块异常，可设 LIVEHUB_DISABLE_NATIVE=1 回退到 JS 实现。"
