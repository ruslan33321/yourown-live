import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  AudioLines,
  BarChart3,
  ChevronDown,
  EyeOff,
  FolderOpen,
  KeyRound,
  MessageSquare,
  MessageSquareOff,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PictureInPicture2,
  Pin,
  PinOff,
  Sparkles,
  Sun,
  Tv,
  Volume2,
  VolumeX,
  Wand2,
} from 'lucide-react';
import { LAYOUT_CONFIGS, PLATFORM_LIST, formatBossKeyShortcut } from '../../shared/platforms';
import { MAX_STAGE_DOCK_SLOTS, MIN_STAGE_DOCK_SLOTS, clampStageDockCount } from '../../shared/stage-layout';
import { RECORD_SETTING_DEFAULTS } from '../../shared/recorder-settings';
import { formatBytes } from '../../shared/recorder';
import type {
  AppSettings,
  AuthStatusMap,
  DanmakuArea,
  DanmakuMode,
  LayoutMode,
  ThemeMode,
} from '../../shared/types';
import { DANMAKU_AREA_OPTIONS, DanmakuSettingsPopover } from './DanmakuSettingsPopover';
import appIconUrl from '../assets/app-icon.png';

interface TopBarProps {
  settings: AppSettings;
  authStatus: AuthStatusMap;
  onToggleSidebar: () => void;
  onChangeLayout: (layout: LayoutMode) => void;
  onChangeStageDockCount: (delta: -1 | 1) => void;
  onToggleGlobalMute: () => void;
  onToggleAlwaysOnTop: () => void;
  canEnterMiniMode?: boolean;
  onEnterMiniMode: () => void;
  onToggleAutoQuality: () => void;
  onToggleHideGifts: () => void;
  onToggleVolumeNormalize: () => void;
  onChangeRecordQualityMode: (mode: string) => void;
  onChangeRecordDiskWarnGb: (gb: number) => void;
  onOpenCacheDir: () => void;
  onChangeRecordDir: (dir: string) => void;
  onChooseRecordingDir: () => void;
  onOpenRecordingDir: () => void;
  onToggleDanmaku: () => void;
  onChangeDanmakuArea: (area: DanmakuArea) => void;
  onChangeDanmakuOpacity: (opacity: number) => void;
  onChangeDanmakuFontSize: (size: number) => void;
  onChangeDanmakuSpeed: (speed: number) => void;
  onChangeDanmakuMode: (mode: DanmakuMode) => void;
  onChangeDanmakuBlockKeywords: (keywords: string[]) => void;
  onChangeDanmakuShowSuperChat: (show: boolean) => void;
  onCycleTheme: () => void;
  onBossHide: () => void;
  watchStatsOpen?: boolean;
  onOpenWatchStats: () => void;
  castOpen?: boolean;
  castListening?: boolean;
  castTvPlaying?: boolean;
  castPendingCount?: number;
  onOpenCastModal: () => void;
  onOpenLoginModal: () => void;
  availableUpdateVersion?: string | null;
  onOpenUpdateModal: () => void;
}

const LAYOUT_ORDER: LayoutMode[] = ['1x1', '1x2', '2x1', '1+2', '2x2', 'stage'];
const LAYOUT_GLYPH_RECTS: Record<LayoutMode, [number, number, number, number][]> = {
  '1x1': [[1, 1, 14, 10]],
  '1x2': [[1, 1, 6.5, 10], [8.5, 1, 6.5, 10]],
  '2x1': [[1, 1, 14, 4.5], [1, 6.5, 14, 4.5]],
  '1+2': [[1, 1, 8, 10], [10, 1, 5, 4.5], [10, 6.5, 5, 4.5]],
  '2x2': [[1, 1, 6.5, 4.5], [8.5, 1, 6.5, 4.5], [1, 6.5, 6.5, 4.5], [8.5, 6.5, 6.5, 4.5]],
  stage: [[1, 1, 14, 6.2], [1, 8.2, 4, 2.8], [6, 8.2, 4, 2.8], [11, 8.2, 4, 2.8]],
};

const THEME_LABELS: Record<ThemeMode, string> = {
  light: '浅色',
  dark: '暗色',
  system: '跟随系统',
};

/** Miniature split-screen glyph (16×12) used by the layout switcher. */
function LayoutGlyph({ mode }: { mode: LayoutMode }) {
  return (
    <svg className="layout-glyph" width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
      {LAYOUT_GLYPH_RECTS[mode].map(([x, y, w, h], i) => (
        <rect key={i} x={x} y={y} width={w} height={h} rx={1.6} />
      ))}
    </svg>
  );
}

function usePopoverDismiss(
  open: boolean,
  ref: React.RefObject<HTMLDivElement | null>,
  close: () => void
) {
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, ref, close]);
}

export function TopBar({
  settings,
  authStatus,
  onToggleSidebar,
  onChangeLayout,
  onChangeStageDockCount,
  onToggleGlobalMute,
  onToggleAlwaysOnTop,
  canEnterMiniMode = false,
  onEnterMiniMode,
  onToggleAutoQuality,
  onToggleHideGifts,
  onToggleVolumeNormalize,
  onChangeRecordQualityMode,
  onChangeRecordDiskWarnGb,
  onOpenCacheDir,
  onChangeRecordDir,
  onChooseRecordingDir,
  onOpenRecordingDir,
  onToggleDanmaku,
  onChangeDanmakuArea,
  onChangeDanmakuOpacity,
  onChangeDanmakuFontSize,
  onChangeDanmakuSpeed,
  onChangeDanmakuMode,
  onChangeDanmakuBlockKeywords,
  onChangeDanmakuShowSuperChat,
  onCycleTheme,
  onBossHide,
  watchStatsOpen = false,
  onOpenWatchStats,
  castOpen = false,
  castListening = false,
  castTvPlaying = false,
  castPendingCount = 0,
  onOpenCastModal,
  onOpenLoginModal,
  availableUpdateVersion,
  onOpenUpdateModal,
}: TopBarProps) {
  const loggedInCount = PLATFORM_LIST.filter((p) => authStatus[p.id]?.loggedIn).length;
  const dockCount = clampStageDockCount(settings.stageDockCount);
  const [storage, setStorage] = useState<{
    recordings: { totalBytes: number; fileCount: number };
    cache: { totalBytes: number };
  } | null>(null);
  const [storageLoading, setStorageLoading] = useState(false);
  const [dmMenuOpen, setDmMenuOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const dmPopoverRef = useRef<HTMLDivElement | null>(null);
  const prefsRef = useRef<HTMLDivElement | null>(null);

  const danmakuArea: DanmakuArea = settings.danmakuArea ?? 'half';
  const danmakuOpacity = settings.danmakuOpacity ?? 0.85;
  const danmakuFontSize = settings.danmakuFontSize ?? 18;
  const danmakuSpeed = settings.danmakuSpeed ?? 1;
  const danmakuMode: DanmakuMode = settings.danmakuMode ?? 'scroll';
  const danmakuBlockKeywords = settings.danmakuBlockKeywords ?? [];
  const danmakuShowSuperChat = settings.danmakuShowSuperChat !== false;
  const theme: ThemeMode = settings.theme ?? 'light';
  // Sizes are measured when the panel opens, not on every render: walking a
  // recordings folder with thousands of files is not free.
  useEffect(() => {
    if (!prefsOpen) return;
    let cancelled = false;
    setStorageLoading(true);
    void window.livehub
      .getStorageUsage()
      .then((usage) => {
        if (!cancelled) setStorage(usage);
      })
      .catch(() => {
        if (!cancelled) setStorage(null);
      })
      .finally(() => {
        if (!cancelled) setStorageLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [prefsOpen]);

  const bossKeyShortcut = formatBossKeyShortcut(settings.bossKeyShortcut, window.livehub?.platform);

  const areaLabel =
    danmakuMode === 'chat'
      ? '聊天流'
      : (DANMAKU_AREA_OPTIONS.find((o) => o.id === danmakuArea)?.label ?? '半屏');

  usePopoverDismiss(dmMenuOpen, dmPopoverRef, () => setDmMenuOpen(false));
  usePopoverDismiss(prefsOpen, prefsRef, () => setPrefsOpen(false));

  const prefsActiveCount = Number(settings.autoHighestQuality) + Number(settings.hideGiftEffects);

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          className="tb-btn"
          onClick={onToggleSidebar}
          data-tip={settings.sidebarCollapsed ? '展开主播栏' : '收起主播栏'}
          aria-label={settings.sidebarCollapsed ? '展开主播管理栏' : '折叠主播管理栏'}
        >
          {settings.sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
        </button>

        <div className="brand">
          <span className="brand-prism" aria-hidden="true">
            <img className="brand-icon-img" src={appIconUrl} alt="" draggable={false} />
          </span>
          <span className="brand-name">YourOwn Live</span>
          <span className="brand-chip">PURE</span>
        </div>

        <span className="tb-sep" aria-hidden="true" />

        <div className="layout-group" role="group" aria-label="分屏布局">
          {LAYOUT_ORDER.map((mode) => (
            <button
              key={mode}
              className={`layout-pill ${settings.layout === mode ? 'active' : ''}`}
              onClick={() => onChangeLayout(mode)}
              data-tip={LAYOUT_CONFIGS[mode].description}
              aria-label={LAYOUT_CONFIGS[mode].description}
              aria-pressed={settings.layout === mode}
            >
              <LayoutGlyph mode={mode} />
            </button>
          ))}
        </div>
        {settings.layout === 'stage' && (
          <div className="stage-dock-stepper" role="group" aria-label="副屏数量">
            <button
              type="button"
              className="layout-pill"
              disabled={dockCount <= MIN_STAGE_DOCK_SLOTS}
              onClick={() => onChangeStageDockCount(-1)}
              aria-label="减少副屏"
            >
              −
            </button>
            <span aria-live="polite">1+{dockCount}</span>
            <button
              type="button"
              className="layout-pill"
              disabled={dockCount >= MAX_STAGE_DOCK_SLOTS}
              onClick={() => onChangeStageDockCount(1)}
              aria-label="增加副屏"
            >
              +
            </button>
          </div>
        )}
      </div>

      <div className="topbar-right">
        <button
          className={`tb-btn is-danger ${settings.globalMuted ? 'active' : ''}`}
          onClick={onToggleGlobalMute}
          data-tip={settings.globalMuted ? '已全局静音 · 点击恢复' : '全局静音'}
          aria-label="全局一键静音 / 恢复声音"
        >
          {settings.globalMuted ? <VolumeX size={17} /> : <Volume2 size={17} />}
        </button>

        <div className="dm-control-anchor" ref={dmPopoverRef}>
          <div className="tb-split">
            <button
              className={`tb-btn ${settings.danmakuEnabled ? '' : 'is-off'}`}
              onClick={onToggleDanmaku}
              data-tip={settings.danmakuEnabled ? `弹幕已开 · ${areaLabel} ${Math.round(danmakuOpacity * 100)}%` : '弹幕已关'}
              aria-label="全局默认开启/隐藏弹幕层"
            >
              {settings.danmakuEnabled ? <MessageSquare size={17} /> : <MessageSquareOff size={17} />}
            </button>
            <button
              className={`tb-btn tb-caret ${dmMenuOpen ? 'active' : ''}`}
              onClick={() => {
                setPrefsOpen(false);
                setDmMenuOpen((v) => !v);
              }}
              aria-expanded={dmMenuOpen}
              data-tip="弹幕样式"
              aria-label="设置弹幕模式、显示区域、透明度、字号、速度与屏蔽词"
            >
              <ChevronDown size={13} />
            </button>
          </div>

          {dmMenuOpen && (
            <DanmakuSettingsPopover
              variant="topbar"
              area={danmakuArea}
              opacity={danmakuOpacity}
              fontSize={danmakuFontSize}
              speed={danmakuSpeed}
              mode={danmakuMode}
              blockKeywords={danmakuBlockKeywords}
              showSuperChat={danmakuShowSuperChat}
              onChangeArea={onChangeDanmakuArea}
              onChangeOpacity={onChangeDanmakuOpacity}
              onChangeFontSize={onChangeDanmakuFontSize}
              onChangeSpeed={onChangeDanmakuSpeed}
              onChangeMode={onChangeDanmakuMode}
              onChangeBlockKeywords={onChangeDanmakuBlockKeywords}
              onChangeShowSuperChat={onChangeDanmakuShowSuperChat}
            />
          )}
        </div>

        <div className="dm-control-anchor" ref={prefsRef}>
          <button
            className={`tb-btn ${prefsOpen ? 'active' : ''}`}
            onClick={() => {
              setDmMenuOpen(false);
              setPrefsOpen((v) => !v);
            }}
            aria-expanded={prefsOpen}
            data-tip={`画面偏好 · 已开启 ${prefsActiveCount} 项`}
            aria-label="画面偏好：自动最高画质、屏蔽礼物特效"
          >
            <Wand2 size={17} />
            {prefsActiveCount > 0 && !prefsOpen && <span className="tb-badge" />}
          </button>

          {prefsOpen && (
            <div className="menu-popover" role="menu">
              <div className="menu-popover-title">画面偏好</div>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={settings.autoHighestQuality}
                className={`menu-switch-row ${settings.autoHighestQuality ? 'on' : ''}`}
                onClick={onToggleAutoQuality}
              >
                <span className="menu-switch-icon">
                  <Tv size={15} />
                </span>
                <span className="menu-switch-text">
                  <strong>自动最高画质</strong>
                  <span>进房自动切原画 / 蓝光</span>
                </span>
                <span className={`switch ${settings.autoHighestQuality ? 'on' : ''}`} />
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={settings.hideGiftEffects}
                className={`menu-switch-row ${settings.hideGiftEffects ? 'on' : ''}`}
                onClick={onToggleHideGifts}
              >
                <span className="menu-switch-icon">
                  <Sparkles size={15} />
                </span>
                <span className="menu-switch-text">
                  <strong>屏蔽礼物特效</strong>
                  <span>隐藏礼物动画、横幅与 PK</span>
                </span>
                <span className={`switch ${settings.hideGiftEffects ? 'on' : ''}`} />
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={Boolean(settings.volumeNormalize)}
                className={`menu-switch-row ${settings.volumeNormalize ? 'on' : ''}`}
                onClick={onToggleVolumeNormalize}
              >
                <span className="menu-switch-icon">
                  <AudioLines size={15} />
                </span>
                <span className="menu-switch-text">
                  <strong>跨房音量均衡</strong>
                  <span>自动平衡不同主播声音大小</span>
                </span>
                <span className={`switch ${settings.volumeNormalize ? 'on' : ''}`} />
              </button>

              <div className="menu-popover-divider" role="separator" />
              <div className="menu-popover-title">录制</div>

              <div className="menu-field-row">
                <span className="menu-switch-text">
                  <strong>录制画质</strong>
                  <span>录制时锁定开始录制时的画质</span>
                </span>
                <select
                  className="menu-select"
                  value={settings.recordQualityMode ?? 'follow'}
                  onChange={(e) => onChangeRecordQualityMode(e.target.value)}
                  aria-label="录制画质"
                >
                  <option value="follow">跟随当前画质</option>
                  <option value="blue">蓝光</option>
                  <option value="original">原画</option>
                  <option value="hd">超清</option>
                  <option value="sd">高清</option>
                </select>
              </div>

              <div className="menu-field-row">
                <span className="menu-switch-text">
                  <strong>占用提醒</strong>
                  <span>录制目录超过该容量时提醒清理</span>
                </span>
                <input
                  className="menu-number"
                  type="number"
                  min={1}
                  step={1}
                  value={settings.recordDiskWarnGb ?? RECORD_SETTING_DEFAULTS.recordDiskWarnGb}
                  onChange={(e) => onChangeRecordDiskWarnGb(Number(e.target.value))}
                  aria-label="录制目录占用提醒阈值（GB）"
                />
              </div>

              <div className="menu-field-row">
                <span className="menu-switch-text">
                  <strong>保存目录</strong>
                  <span>{settings.recordDir?.trim() || '默认：视频 / Your Own Live Recordings'}</span>
                </span>
                <button type="button" className="menu-select" onClick={onChooseRecordingDir}>
                  选择…
                </button>
                {settings.recordDir?.trim() && (
                  <button
                    type="button"
                    className="menu-select"
                    onClick={() => onChangeRecordDir('')}
                    title="恢复为默认目录"
                  >
                    默认
                  </button>
                )}
              </div>

              <button
                type="button"
                role="menuitem"
                className="menu-switch-row"
                onClick={onOpenRecordingDir}
              >
                <span className="menu-switch-icon">
                  <FolderOpen size={15} />
                </span>
                <span className="menu-switch-text">
                  <strong>打开录制文件夹</strong>
                  <span>在文件管理器中查看已录制的视频</span>
                </span>
              </button>

              <div className="menu-field-row">
                <span className="menu-switch-text">
                  <strong>存储占用</strong>
                  <span>
                    {storageLoading
                      ? '统计中…'
                      : storage
                        ? `录制 ${formatBytes(storage.recordings.totalBytes)} · ${storage.recordings.fileCount} 个文件`
                        : '无法读取'}
                  </span>
                </span>
              </div>

              <div className="menu-field-row">
                <span className="menu-switch-text">
                  <strong>应用缓存</strong>
                  <span>
                    {storageLoading
                      ? '统计中…'
                      : storage
                        ? formatBytes(storage.cache.totalBytes)
                        : '无法读取'}
                  </span>
                </span>
                <button type="button" className="menu-select" onClick={onOpenCacheDir}>
                  打开
                </button>
              </div>
            </div>
          )}
        </div>

        <button
          className={`tb-btn ${castOpen ? 'active' : ''}`}
          onClick={onOpenCastModal}
          data-tip={
            castPendingCount > 0
              ? `大屏投屏 · ${castPendingCount} 台设备请求配对`
              : castTvPlaying
                ? '大屏投屏 · 电视播放中'
                : castListening
                  ? '大屏投屏 · 局域网已开启'
                  : '电视大屏投屏与手机遥控'
          }
          aria-label="电视大屏投屏与手机扫码遥控"
        >
          <Tv size={17} />
          {castPendingCount > 0 ? (
            <span className="tb-badge is-warning" />
          ) : castTvPlaying ? (
            <span className="tb-badge is-success" />
          ) : castListening && !castOpen ? (
            <span className="tb-badge" />
          ) : null}
        </button>

        <button
          className={`tb-btn ${watchStatsOpen ? 'active' : ''}`}
          onClick={onOpenWatchStats}
          data-tip="观看时长统计"
          aria-label="查看各主播观看时长统计与陪伴报告"
        >
          <BarChart3 size={17} />
        </button>

        <button
          className="tb-btn"
          onClick={onCycleTheme}
          data-tip={`外观：${THEME_LABELS[theme]}`}
          aria-label={`当前外观：${THEME_LABELS[theme]}（点击切换 浅色 / 暗色观影 / 跟随系统）`}
        >
          {theme === 'dark' ? <Moon size={17} /> : theme === 'system' ? <Monitor size={17} /> : <Sun size={17} />}
        </button>

        <button
          className="tb-btn"
          disabled={!canEnterMiniMode}
          onClick={onEnterMiniMode}
          data-tip={canEnterMiniMode ? '小窗播放 (P)' : '打开直播间后可开启小窗播放'}
          aria-label="小窗播放"
        >
          <PictureInPicture2 size={17} />
        </button>

        <button
          className={`tb-btn ${settings.alwaysOnTop ? 'active' : ''}`}
          onClick={onToggleAlwaysOnTop}
          data-tip={settings.alwaysOnTop ? '已置顶 · 点击取消' : '窗口置顶'}
          aria-label="窗口置顶"
        >
          {settings.alwaysOnTop ? <Pin size={17} /> : <PinOff size={17} />}
        </button>

        <button
          className="tb-btn"
          onClick={onBossHide}
          data-tip={bossKeyShortcut ? `老板键 ${bossKeyShortcut}` : '老板键（快捷键已禁用）'}
          aria-label="老板键：一键静音并隐藏窗口"
        >
          <EyeOff size={17} />
        </button>

        <span className="tb-sep" aria-hidden="true" />

        {availableUpdateVersion && (
          <button
            className="update-available-pill"
            onClick={onOpenUpdateModal}
            title={`发现新版本 v${availableUpdateVersion}，点击查看更新日志并一键下载安装`}
          >
            <ArrowUpCircle size={14} />
            <span>v{availableUpdateVersion}</span>
          </button>
        )}

        <button
          className={`account-btn ${loggedInCount > 0 ? '' : 'is-cta'}`}
          onClick={onOpenLoginModal}
          data-tip="账号登录 · 备份 · 诊断 · 更新"
          data-tip-align="end"
        >
          {loggedInCount > 0 ? (
            <>
              <span className="account-dots" aria-hidden="true">
                {PLATFORM_LIST.map((p) => (
                  <i
                    key={p.id}
                    style={authStatus[p.id]?.loggedIn ? { background: p.color } : undefined}
                  />
                ))}
              </span>
              <span>账号</span>
              <span className="account-count">
                {loggedInCount}/{PLATFORM_LIST.length}
              </span>
            </>
          ) : (
            <>
              <KeyRound size={14} />
              <span>登录解锁原画</span>
            </>
          )}
        </button>
      </div>
    </header>
  );
}
