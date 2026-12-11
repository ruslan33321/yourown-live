import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AudioLines,
  Camera,
  Globe,
  KeyRound,
  Maximize2,
  MessageSquare,
  MessageSquareOff,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  Scan,
  Send,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import Hls from 'hls.js';
import mpegts from 'mpegts.js';
import { HuyaHevcLoader } from '../player/huya-hevc-loader';
import {
  PLATFORMS,
  getDirectDanmakuMaxLength,
  isUniformBlankVideoFrame,
  supportsDirectDanmaku,
  supportsDirectDanmakuSend,
} from '../../shared/platforms';
import type {
  CastStreamLoaderType,
  DanmakuArea,
  DanmakuMode,
  DanmakuStatusEvent,
  PlatformAuthInfo,
  PlatformId,
  SendDanmakuResult,
  VideoFitMode,
} from '../../shared/types';
import { DanmakuOverlay, type DanmakuBatchSubscriber, type DanmakuSendState } from './DanmakuOverlay';
import { DanmakuSettingsPopover } from './DanmakuSettingsPopover';
import { SuperChatPanel } from './SuperChatPanel';

interface VideoLoudnessNodes {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  analyser: AnalyserNode;
  agcGain: GainNode;
  compressor: DynamicsCompressorNode;
  sampleBuf: Float32Array<ArrayBuffer>;
  currentGain: number;
  active: boolean;
}

let sharedLoudnessCtx: AudioContext | null = null;
const videoLoudnessMap = new WeakMap<HTMLVideoElement, VideoLoudnessNodes>();

function getOrAttachLoudnessNodes(video: HTMLVideoElement): VideoLoudnessNodes | null {
  const existing = videoLoudnessMap.get(video);
  if (existing) return existing;
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!sharedLoudnessCtx || sharedLoudnessCtx.state === 'closed') {
      sharedLoudnessCtx = new Ctor();
    }
    const ctx = sharedLoudnessCtx;
    // CRITICAL: createMediaElementSource can only be called ONCE per <video> element lifetime
    const source = ctx.createMediaElementSource(video);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const agcGain = ctx.createGain();
    agcGain.gain.value = 1;
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -10;
    compressor.knee.value = 12;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.2;

    source.connect(ctx.destination);
    const nodes: VideoLoudnessNodes = {
      ctx,
      source,
      analyser,
      agcGain,
      compressor,
      sampleBuf: new Float32Array(new ArrayBuffer(analyser.fftSize * 4)),
      currentGain: 1,
      active: false,
    };
    videoLoudnessMap.set(video, nodes);
    return nodes;
  } catch {
    return null;
  }
}

function resetLoudnessGain(nodes: VideoLoudnessNodes): void {
  nodes.currentGain = 1;
  try {
    nodes.agcGain.gain.cancelScheduledValues(nodes.ctx.currentTime);
    nodes.agcGain.gain.setValueAtTime(1, nodes.ctx.currentTime);
  } catch {
    nodes.agcGain.gain.value = 1;
  }
}

function disconnectLoudnessNodes(nodes: VideoLoudnessNodes): void {
  try {
    nodes.source.disconnect();
    nodes.analyser.disconnect();
    nodes.agcGain.disconnect();
    nodes.compressor.disconnect();
  } catch {
    // Ignore disconnect errors
  }
  nodes.active = false;
}

function setLoudnessRouting(nodes: VideoLoudnessNodes, enable: boolean): void {
  if (nodes.active === enable) {
    if (enable) {
      resetLoudnessGain(nodes);
    }
    return;
  }
  disconnectLoudnessNodes(nodes);
  if (enable) {
    resetLoudnessGain(nodes);
    nodes.source.connect(nodes.analyser);
    nodes.source.connect(nodes.agcGain);
    nodes.agcGain.connect(nodes.compressor);
    nodes.compressor.connect(nodes.ctx.destination);
    nodes.active = true;
  } else {
    nodes.source.connect(nodes.ctx.destination);
    nodes.active = false;
  }
}

interface DirectPlayerProps {
  slotIndex: number;
  platform?: PlatformId;
  roomId?: string;
  anchorName?: string;
  roomTitle?: string;
  avatarUrl?: string;
  coverUrl?: string;
  isPlatformLoggedIn?: boolean;
  danmakuAuth?: PlatformAuthInfo['danmakuAuth'];
  streamKey?: string;
  flvUrl?: string;
  flvFallbackUrl?: string;
  hlsUrl?: string;
  loaderType?: 'auto' | CastStreamLoaderType;
  tvMode?: boolean;
  compactDock?: boolean;
  muted: boolean;
  volume?: number;
  volumeNormalize?: boolean;
  fitMode?: VideoFitMode;
  isObscured?: boolean;
  isPriorityPane?: boolean;
  suspended?: boolean;
  reloadToken: number;
  fallbackResetToken?: number;
  danmakuEnabled?: boolean;
  danmakuArea?: DanmakuArea;
  danmakuOpacity?: number;
  danmakuFontSize?: number;
  danmakuFontScale?: number;
  danmakuSpeed?: number;
  danmakuMode?: DanmakuMode;
  danmakuBlockKeywords?: string[];
  danmakuShowSuperChat?: boolean;
  danmakuStatus?: DanmakuStatusEvent | null;
  danmakuSubscribeBatch?: DanmakuBatchSubscriber;
  onLoginPlatform?: (platform: PlatformId) => void;
  onSwitchToWebMode?: () => void;
  onReconnectDanmaku?: () => void;
  onChangeVolume?: (volume: number) => void;
  onToggleFitMode?: () => void;
  onToggleDanmaku?: () => void;
  onChangeDanmakuArea?: (area: DanmakuArea) => void;
  onChangeDanmakuOpacity?: (opacity: number) => void;
  onChangeDanmakuFontSize?: (size: number) => void;
  onChangeDanmakuSpeed?: (speed: number) => void;
  onChangeDanmakuMode?: (mode: DanmakuMode) => void;
  onChangeDanmakuBlockKeywords?: (keywords: string[]) => void;
  onChangeDanmakuShowSuperChat?: (show: boolean) => void;
  onToggleMute: () => void;
  onReload: () => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onAutoReconnect?: (reason?: string) => void;
  onFlvFallback?: () => void;
  onPlaying?: () => void;
  onStats?: (stats: { protocol: 'FLV' | 'HLS'; latencySec: number | null; resolution?: string }) => void;
  onPlaybackSample?: (sample: {
    currentTime: number;
    paused: boolean;
    muted: boolean;
    readyState: number;
    videoWidth: number;
    videoHeight: number;
    protocol: 'FLV' | 'HLS';
    latencySec: number | null;
  }) => void;
  onError?: (reason: string) => void;
}

export function DirectPlayer({
  slotIndex,
  platform,
  roomId,
  anchorName,
  roomTitle,
  avatarUrl,
  coverUrl,
  isPlatformLoggedIn = false,
  danmakuAuth,
  streamKey = '',
  flvUrl,
  flvFallbackUrl,
  hlsUrl,
  loaderType = 'auto',
  tvMode = false,
  compactDock = false,
  muted,
  volume: controlledVolume = 1,
  volumeNormalize = false,
  fitMode = 'contain',
  isObscured = false,
  isPriorityPane = true,
  suspended = false,
  reloadToken,
  fallbackResetToken = 0,
  danmakuEnabled = true,
  danmakuArea = 'half',
  danmakuOpacity = 0.85,
  danmakuFontSize = 18,
  danmakuFontScale,
  danmakuSpeed = 1,
  danmakuMode = 'scroll',
  danmakuBlockKeywords = [],
  danmakuShowSuperChat = true,
  danmakuStatus = null,
  danmakuSubscribeBatch,
  onLoginPlatform,
  onSwitchToWebMode,
  onReconnectDanmaku,
  onChangeVolume,
  onToggleFitMode,
  onToggleDanmaku,
  onChangeDanmakuArea,
  onChangeDanmakuOpacity,
  onChangeDanmakuFontSize,
  onChangeDanmakuSpeed,
  onChangeDanmakuMode,
  onChangeDanmakuBlockKeywords,
  onChangeDanmakuShowSuperChat,
  onToggleMute,
  onReload,
  isFullscreen: controlledFullscreen,
  onToggleFullscreen,
  onAutoReconnect,
  onFlvFallback,
  onPlaying,
  onStats,
  onPlaybackSample,
  onError,
}: DirectPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hudTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const controlsHoveredRef = useRef(false);
  const controlsFocusedRef = useRef(false);
  const [useHlsFallback, setUseHlsFallback] = useState(false);
  const [useFlvFallback, setUseFlvFallback] = useState(false);
  const [disableFlvWorker, setDisableFlvWorker] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [pauseSuspended, setPauseSuspended] = useState(false);
  const pauseSuspendedRef = useRef(false);
  pauseSuspendedRef.current = pauseSuspended;
  const pauseSuspendTimerRef = useRef<number | null>(null);
  const pausedAtRef = useRef<number | null>(null);
  const isObscuredRef = useRef(isObscured);
  isObscuredRef.current = isObscured;
  const [localFullscreen, setLocalFullscreen] = useState(false);
  const isFullscreen = onToggleFullscreen ? Boolean(controlledFullscreen) : localFullscreen;
  const [controlsIdle, setControlsIdle] = useState(false);
  const [liveBadge, setLiveBadge] = useState<string>('FLV');
  const [videoReady, setVideoReady] = useState(false);
  const [isAudioOnlyStage, setIsAudioOnlyStage] = useState(false);
  const isAudioOnlyStageRef = useRef(false);
  isAudioOnlyStageRef.current = isAudioOnlyStage;
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [coverFailed, setCoverFailed] = useState(false);
  const blankProbeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const blankFrameStreakRef = useRef(0);
  const lastSampledVideoTimeRef = useRef<number>(-1);
  const lastStreamKeyRef = useRef(streamKey);
  const lastFallbackResetRef = useRef(fallbackResetToken);
  const [dmPanelOpen, setDmPanelOpen] = useState(false);
  const [scDrawerOpen, setScDrawerOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerText, setComposerText] = useState('');
  const [danmakuSendState, setDanmakuSendState] = useState<DanmakuSendState>('idle');
  const [danmakuLoginRequiredAt, setDanmakuLoginRequiredAt] = useState<number | null>(null);
  const danmakuAuthRevision = danmakuAuth?.revision ?? 0;
  const canSendWithLogin = (danmakuAuth?.ready ?? isPlatformLoggedIn)
    && (danmakuLoginRequiredAt === null || danmakuAuthRevision > danmakuLoginRequiredAt);
  const danmakuSendRoomRef = useRef<{ state: DanmakuSendState; cooldownTimer?: number }>({ state: 'idle' });
  const [hudToast, setHudToast] = useState<string | null>(null);
  const [autoplayAudioBlocked, setAutoplayAudioBlocked] = useState(false);
  const tvUnmuteBtnRef = useRef<HTMLButtonElement | null>(null);
  const dmPanelRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLInputElement | null>(null);
  const volumeCommitTimerRef = useRef<number | null>(null);
  const pendingVolumeCommitRef = useRef<number | null>(null);
  const playerHoveredRef = useRef(false);
  const latestBadgeTextRef = useRef<string>('FLV');

  const propVolume = Math.max(0, Math.min(1, Number.isFinite(controlledVolume) ? controlledVolume : 1));
  const [localVolume, setLocalVolume] = useState(propVolume);
  const volume = localVolume;
  const mutedRef = useRef(muted);
  const volumeRef = useRef(volume);
  const dmPanelOpenRef = useRef(dmPanelOpen);
  const composerOpenRef = useRef(composerOpen);
  const userPausedRef = useRef(false);
  const onPlayingRef = useRef(onPlaying);
  const onStatsRef = useRef(onStats);
  const onPlaybackSampleRef = useRef(onPlaybackSample);
  const onErrorRef = useRef(onError);
  const onAutoReconnectRef = useRef(onAutoReconnect);
  const onFlvFallbackRef = useRef(onFlvFallback);
  const onChangeVolumeRef = useRef(onChangeVolume);
  mutedRef.current = muted;
  volumeRef.current = volume;
  dmPanelOpenRef.current = dmPanelOpen;
  composerOpenRef.current = composerOpen;
  onPlayingRef.current = onPlaying;
  onStatsRef.current = onStats;
  onPlaybackSampleRef.current = onPlaybackSample;
  onErrorRef.current = onError;
  onAutoReconnectRef.current = onAutoReconnect;
  onFlvFallbackRef.current = onFlvFallback;
  onChangeVolumeRef.current = onChangeVolume;

  useEffect(() => {
    if (volumeCommitTimerRef.current === null) {
      setLocalVolume(propVolume);
    }
  }, [propVolume]);

  const flushPendingVolumeCommit = useCallback(() => {
    if (volumeCommitTimerRef.current !== null) {
      window.clearTimeout(volumeCommitTimerRef.current);
      volumeCommitTimerRef.current = null;
    }
    if (pendingVolumeCommitRef.current !== null) {
      const val = pendingVolumeCommitRef.current;
      pendingVolumeCommitRef.current = null;
      onChangeVolumeRef.current?.(val);
    }
  }, []);

  const commitVolumeSmooth = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(1, next));
    setLocalVolume(clamped);
    volumeRef.current = clamped;
    if (videoRef.current) {
      videoRef.current.volume = clamped;
    }
    pendingVolumeCommitRef.current = clamped;
    if (volumeCommitTimerRef.current !== null) {
      window.clearTimeout(volumeCommitTimerRef.current);
    }
    volumeCommitTimerRef.current = window.setTimeout(() => {
      volumeCommitTimerRef.current = null;
      const val = pendingVolumeCommitRef.current;
      pendingVolumeCommitRef.current = null;
      if (val !== null) {
        onChangeVolumeRef.current?.(val);
      }
    }, 240);
  }, []);

  const showHud = useCallback((msg: string) => {
    setHudToast(msg);
    if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => {
      hudTimerRef.current = null;
      setHudToast(null);
    }, 1500);
  }, []);

  const scheduleIdleHide = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if (!isFullscreen) {
      setControlsIdle(false);
      return;
    }
    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      if (!controlsHoveredRef.current && !controlsFocusedRef.current) {
        setControlsIdle(true);
      }
    }, 2200);
  }, [isFullscreen]);

  const wakeControls = useCallback(() => {
    setControlsIdle(false);
    scheduleIdleHide();
  }, [scheduleIdleHide]);

  useEffect(() => {
    if (!isFullscreen) {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      controlsHoveredRef.current = false;
      setControlsIdle(false);
      return;
    }
    controlsHoveredRef.current = false;
    if (isPaused || dmPanelOpen || composerOpen) {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      setControlsIdle(false);
      return;
    }
    scheduleIdleHide();
    return () => {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [isFullscreen, isPaused, dmPanelOpen, composerOpen, scheduleIdleHide]);

  useEffect(() => {
    return () => {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
      }
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
      if (pauseSuspendTimerRef.current !== null) {
        window.clearTimeout(pauseSuspendTimerRef.current);
      }
      flushPendingVolumeCommit();
      if (videoRef.current) {
        const nodes = videoLoudnessMap.get(videoRef.current);
        if (nodes) {
          disconnectLoudnessNodes(nodes);
        }
      }
    };
  }, [flushPendingVolumeCommit]);

  useLayoutEffect(() => {
    const room = danmakuSendRoomRef.current;
    setDanmakuSendState('idle');
    setDanmakuLoginRequiredAt(null);
    return () => {
      window.clearTimeout(room.cooldownTimer);
      danmakuSendRoomRef.current = { state: 'idle' };
    };
  }, [streamKey]);

  const handleSendDanmaku = useCallback(
    async (rawText: string): Promise<SendDanmakuResult> => {
      const clean = rawText.replace(/\s+/g, ' ').trim();
      if (!clean) {
        return { ok: false, error: '请输入弹幕内容' };
      }
      if (!platform || !roomId || !supportsDirectDanmakuSend(platform) || typeof window.livehub?.sendDanmaku !== 'function') {
        return { ok: false, error: '当前直播间暂无法发送弹幕' };
      }
      if (!canSendWithLogin) {
        return { ok: false, needsLogin: true, error: '请登录后再发送弹幕' };
      }
      const room = danmakuSendRoomRef.current;
      if (room.state !== 'idle') {
        return { ok: false, error: '请稍候再发弹幕' };
      }
      room.state = 'sending';
      setDanmakuSendState(room.state);
      const res = await window.livehub.sendDanmaku(platform, roomId, clean).catch((): SendDanmakuResult => ({
        ok: false,
        error: '发送弹幕失败，请稍后重试',
      }));
      // 换房后，上一间直播间的回执不更新当前分屏。
      if (danmakuSendRoomRef.current !== room) return { ok: false };
      if (res.needsLogin) setDanmakuLoginRequiredAt(danmakuAuthRevision);
      room.state = res.ok ? 'cooldown' : 'idle';
      setDanmakuSendState(room.state);
      if (res.ok) {
        showHud('弹幕已发送');
        room.cooldownTimer = window.setTimeout(() => {
          room.state = 'idle';
          setDanmakuSendState(room.state);
        }, 1500);
      } else if (res.error) {
        showHud(res.error);
      }
      return res;
    },
    [platform, roomId, canSendWithLogin, danmakuAuthRevision, showHud]
  );

  const submitFloatingComposer = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (danmakuSendState !== 'idle' || !composerText.trim()) return;
      const res = await handleSendDanmaku(composerText);
      if (res.ok) setComposerText('');
      window.setTimeout(() => composerInputRef.current?.focus(), 0);
    },
    [danmakuSendState, composerText, handleSendDanmaku]
  );

  useEffect(() => {
    setComposerText('');
  }, [streamKey]);

  useEffect(() => {
    if (!tvMode || !autoplayAudioBlocked) return;
    const timer = window.setTimeout(() => {
      tvUnmuteBtnRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [tvMode, autoplayAudioBlocked]);

  useEffect(() => {
    if (!composerOpen) return;
    window.setTimeout(() => composerInputRef.current?.focus(), 0);
    const onDown = (e: MouseEvent) => {
      if (composerRef.current && !composerRef.current.contains(e.target as Node)) {
        const target = e.target as HTMLElement | null;
        if (!target?.closest('[data-dm-composer-toggle="1"]')) {
          setComposerOpen(false);
        }
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [composerOpen]);

  const handleScreenshot = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      showHud('画面尚未就绪，暂无法截图');
      return;
    }
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/png');
      if (typeof window.livehub?.copyScreenshot === 'function') {
        const ok = await window.livehub.copyScreenshot(dataUrl);
        showHud(ok ? '已复制截图到剪贴板' : '截图复制失败');
      }
    } catch {
      showHud('截图失败');
    }
  }, [showHud]);

  const applyVolumeDelta = useCallback(
    (delta: number) => {
      const base = mutedRef.current ? 0 : volumeRef.current;
      const next = Math.max(0, Math.min(1, Math.round((base + delta) * 20) / 20));
      commitVolumeSmooth(next);
      if (next > 0 && mutedRef.current) {
        onToggleMute();
      } else if (next === 0 && !mutedRef.current) {
        onToggleMute();
      }
      showHud(next === 0 ? '已静音' : `音量 ${Math.round(next * 100)}%`);
    },
    [commitVolumeSmooth, onToggleMute, showHud]
  );

  const captureFreezePoster = useCallback(() => {
    const v = videoRef.current;
    if (!v || v.videoWidth <= 0 || v.videoHeight <= 0) return;
    try {
      const snap = document.createElement('canvas');
      snap.width = v.videoWidth;
      snap.height = v.videoHeight;
      const sctx = snap.getContext('2d');
      if (sctx) {
        sctx.drawImage(v, 0, 0, snap.width, snap.height);
        v.poster = snap.toDataURL('image/jpeg', 0.85);
      }
    } catch {
      // Ignore frame capture errors
    }
  }, []);

  useEffect(() => {
    const isSameStream = Boolean(streamKey) && lastStreamKeyRef.current === streamKey;
    const resetRequested = lastFallbackResetRef.current !== fallbackResetToken;
    lastStreamKeyRef.current = streamKey;
    lastFallbackResetRef.current = fallbackResetToken;
    userPausedRef.current = false;
    pausedAtRef.current = null;
    if (pauseSuspendTimerRef.current !== null) {
      window.clearTimeout(pauseSuspendTimerRef.current);
      pauseSuspendTimerRef.current = null;
    }
    setPauseSuspended(false);
    setUseHlsFallback(false);
    setDisableFlvWorker(false);
    setIsPaused(false);
    blankFrameStreakRef.current = 0;
    lastSampledVideoTimeRef.current = -1;
    if (isSameStream) {
      if (resetRequested) {
        setUseFlvFallback(false);
        setIsAudioOnlyStage(false);
      }
      // Same-room seamless reconnect (e.g. CDN periodic EOF / token refresh / quality switch):
      // Keep last decoded frame frozen on poster and keep videoReady=true so the screen NEVER flashes black!
      captureFreezePoster();
    } else {
      setUseFlvFallback(false);
      setVideoReady(false);
      setIsAudioOnlyStage(false);
      setAvatarFailed(false);
      setCoverFailed(false);
      if (videoRef.current) {
        videoRef.current.removeAttribute('poster');
      }
    }
  }, [streamKey, fallbackResetToken, flvUrl, flvFallbackUrl, hlsUrl, reloadToken, captureFreezePoster]);

  useEffect(() => {
    setAvatarFailed(false);
  }, [avatarUrl]);

  useEffect(() => {
    setCoverFailed(false);
  }, [coverUrl]);

  const probeBlankAudioCanvas = useCallback(
    (v: HTMLVideoElement) => {
      if (platform !== 'xiaohongshu') return;
      if (v.paused || v.readyState < 2 || v.videoWidth <= 0 || v.videoHeight <= 0) return;
      const SAMPLE_SIZE = 24;
      try {
        let canvas = blankProbeCanvasRef.current;
        if (!canvas) {
          canvas = document.createElement('canvas');
          canvas.width = SAMPLE_SIZE;
          canvas.height = SAMPLE_SIZE;
          blankProbeCanvasRef.current = canvas;
        }
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        ctx.drawImage(v, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        const img = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        const curTime = v.currentTime;
        const timeAdvanced =
          Number.isFinite(curTime) &&
          (lastSampledVideoTimeRef.current < 0 ||
            Math.abs(curTime - lastSampledVideoTimeRef.current) >= 0.12);
        if (isUniformBlankVideoFrame(img.data, SAMPLE_SIZE, SAMPLE_SIZE)) {
          if (timeAdvanced) {
            lastSampledVideoTimeRef.current = curTime;
            blankFrameStreakRef.current += 1;
            if (blankFrameStreakRef.current >= 2) {
              setIsAudioOnlyStage((cur) => (cur ? cur : true));
            }
          }
        } else {
          if (Number.isFinite(curTime)) {
            lastSampledVideoTimeRef.current = curTime;
          }
          blankFrameStreakRef.current = 0;
          setIsAudioOnlyStage((cur) => (cur ? false : cur));
        }
      } catch {
        // Ignore transient decode or cross-origin canvas read errors
      }
    },
    [platform]
  );

  useEffect(() => {
    if (platform !== 'xiaohongshu' || !videoReady || isPaused || isObscured || suspended) {
      return;
    }
    const t1 = window.setTimeout(() => {
      if (videoRef.current) probeBlankAudioCanvas(videoRef.current);
    }, 320);
    const t2 = window.setTimeout(() => {
      if (videoRef.current) probeBlankAudioCanvas(videoRef.current);
    }, 760);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [platform, videoReady, isPaused, isObscured, suspended, streamKey, probeBlankAudioCanvas]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      if (muted) {
        setAutoplayAudioBlocked(false);
      }
      video.muted = muted;
      video.volume = volume;
      if (!muted && sharedLoudnessCtx && sharedLoudnessCtx.state === 'suspended') {
        void sharedLoudnessCtx.resume().catch(() => {});
      }
    }
  }, [muted, volume]);

  const unlockAutoplayAudio = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    setAutoplayAudioBlocked(false);
    video.muted = false;
    video.volume = Math.max(0.1, volumeRef.current);
    if (mutedRef.current) {
      onToggleMute();
    }
    if (sharedLoudnessCtx && sharedLoudnessCtx.state === 'suspended') {
      void sharedLoudnessCtx.resume().catch(() => {});
    }
    void video.play().catch(() => {});
  }, [onToggleMute]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!volumeNormalize) {
      const existing = videoLoudnessMap.get(video);
      if (existing) {
        setLoudnessRouting(existing, false);
      }
      return;
    }
    const nodes = getOrAttachLoudnessNodes(video);
    if (!nodes) return;
    setLoudnessRouting(nodes, true);
    if (!mutedRef.current && nodes.ctx.state === 'suspended') {
      void nodes.ctx.resume().catch(() => {});
    }

    // Smooth loudness leveling (target ~ -18 dBFS, silence gate ~ -48 dBFS, compensated for user volume slider)
    const TARGET_RMS = 0.126;
    const SILENCE_GATE_RMS = 0.004;
    const timer = window.setInterval(() => {
      if (video.paused || video.muted || video.readyState < 2) return;
      if (nodes.ctx.state === 'suspended') {
        void nodes.ctx.resume().catch(() => {});
        return;
      }
      const vVol = video.volume;
      if (vVol < 0.05) return;
      nodes.analyser.getFloatTimeDomainData(nodes.sampleBuf);
      let sumSq = 0;
      const buf = nodes.sampleBuf;
      for (let i = 0; i < buf.length; i++) {
        const s = buf[i];
        sumSq += s * s;
      }
      const measuredRms = Math.sqrt(sumSq / buf.length);
      const intrinsicRms = measuredRms / vVol;
      if (!Number.isFinite(intrinsicRms) || intrinsicRms < SILENCE_GATE_RMS) return;

      const desiredGain = Math.max(0.28, Math.min(2.6, TARGET_RMS / intrinsicRms));
      // Fast attack (0.16s) when taming sudden loud peaks, gentle release (1.6s) when lifting quiet talkers
      const alpha = desiredGain < nodes.currentGain ? 0.45 : 0.14;
      nodes.currentGain += (desiredGain - nodes.currentGain) * alpha;
      nodes.agcGain.gain.setTargetAtTime(nodes.currentGain, nodes.ctx.currentTime, 0.18);
    }, 260);

    return () => {
      window.clearInterval(timer);
    };
  }, [volumeNormalize, streamKey]);

  useEffect(() => {
    if (onToggleFullscreen) return;
    const handleFsChange = () => {
      const container = containerRef.current;
      const video = videoRef.current;
      const fsEl = document.fullscreenElement;
      setLocalFullscreen(Boolean(fsEl && (fsEl === container || fsEl === video)));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, [onToggleFullscreen]);

  const togglePlayPause = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || userPausedRef.current) {
      if (pauseSuspendTimerRef.current !== null) {
        window.clearTimeout(pauseSuspendTimerRef.current);
        pauseSuspendTimerRef.current = null;
      }
      const wasSuspended = pauseSuspendedRef.current;
      const pausedMs = pausedAtRef.current ? Date.now() - pausedAtRef.current : 0;
      userPausedRef.current = false;
      pausedAtRef.current = null;
      setIsPaused(false);
      if (wasSuspended) {
        setPauseSuspended(false);
        if (pausedMs > 60_000) {
          onAutoReconnectRef.current?.('resume-from-pause');
        }
        return;
      }
      // Jump to live edge on resume so latency does not accumulate while paused
      if (video.buffered && video.buffered.length > 0) {
        try {
          const lastIdx = video.buffered.length - 1;
          const lastStart = video.buffered.start(lastIdx);
          const lastEnd = video.buffered.end(lastIdx);
          const span = lastEnd - lastStart;
          if (Number.isFinite(lastEnd) && span >= 0.8 && lastEnd - video.currentTime > 2.5) {
            const desired = lastEnd - Math.min(1.2, span * 0.45);
            const target = Math.max(lastStart + 0.15, Math.min(lastEnd - 0.25, desired));
            if (target > video.currentTime + 0.5) {
              video.currentTime = target;
            }
          }
        } catch {
          // Ignore seek errors
        }
      }
      video.playbackRate = 1;
      video.muted = mutedRef.current;
      video.volume = volumeRef.current;
      void video.play().catch(() => {});
    } else {
      userPausedRef.current = true;
      pausedAtRef.current = Date.now();
      video.playbackRate = 1;
      video.pause();
      setIsPaused(true);
      // After 10s paused, capture current frame as poster and unload live stream so it stops
      // downloading full bitrate in background while keeping the exact paused frame visible
      if (pauseSuspendTimerRef.current !== null) {
        window.clearTimeout(pauseSuspendTimerRef.current);
      }
      pauseSuspendTimerRef.current = window.setTimeout(() => {
        pauseSuspendTimerRef.current = null;
        if (!userPausedRef.current) return;
        captureFreezePoster();
        setPauseSuspended(true);
      }, 10_000);
    }
  }, [captureFreezePoster]);

  const toggleFullscreen = useCallback(() => {
    if (onToggleFullscreen) {
      onToggleFullscreen();
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void container.requestFullscreen().catch(() => {
        // Fallback to video element fullscreen if container fails
        void videoRef.current?.requestFullscreen().catch(() => {});
      });
    }
  }, [onToggleFullscreen]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (suspended || pauseSuspended) {
      return;
    }

    const activeFlvUrl = useFlvFallback && flvFallbackUrl ? flvFallbackUrl : flvUrl;
    const shouldUseFlv = Boolean(activeFlvUrl) && !useHlsFallback && mpegts.isSupported();
    const canFallbackToHls = Boolean(flvUrl && hlsUrl && !useHlsFallback);
    const activeProtocol: 'FLV' | 'HLS' = shouldUseFlv ? 'FLV' : 'HLS';
    const rawTargetUrl = shouldUseFlv ? activeFlvUrl : hlsUrl;

    if (!rawTargetUrl) {
      onErrorRef.current?.('当前清晰度暂无可用直连流地址');
      return;
    }

    // Resolve root-relative paths (`/cast/media/...`) to absolute same-origin URLs so
    // `mpegts.js` and `hls.js` Blob Workers (`blob:http://...`) can `self.fetch()` them reliably.
    const targetUrl =
      rawTargetUrl.startsWith('/') && typeof window !== 'undefined' && window.location?.origin
        ? `${window.location.origin}${rawTargetUrl}`
        : rawTargetUrl;

    let disposed = false;
    let flvPlayer: mpegts.Player | null = null;
    let hlsPlayer: Hls | null = null;
    let recoverTries = 0;
    let reconnectTriggered = false;
    let autoResumeTimer: number | null = null;
    let lastObservedTime = -1;
    let stalledTicks = 0;
    let startupTicks = 0;
    let healthyTicks = 0;

    video.muted = mutedRef.current;
    video.volume = volumeRef.current;
    latestBadgeTextRef.current = activeProtocol;
    setLiveBadge(activeProtocol);

    const triggerSeamlessReconnect = (reason: string) => {
      if (disposed || reconnectTriggered || userPausedRef.current) return;
      reconnectTriggered = true;
      // Preserve last live frame on poster immediately so reconnect transition never flashes black
      captureFreezePoster();
      if (onAutoReconnectRef.current) {
        onAutoReconnectRef.current(reason);
      } else {
        onErrorRef.current?.(`直播流连接已断开（${reason}），正在重连`);
      }
    };

    const tryFlvFallback = () => {
      if (
        !flvFallbackUrl ||
        useFlvFallback ||
        disposed ||
        userPausedRef.current ||
        !mpegts.isSupported()
      ) {
        return false;
      }
      // Some drivers report HEVC/AV1 support but fail to decode, or primary HLS fMP4 HEVC fails.
      // Switch to compatible H.264 FLV for this room until room/quality/manual reload changes.
      reconnectTriggered = true;
      captureFreezePoster();
      setUseHlsFallback(false);
      setUseFlvFallback(true);
      onFlvFallbackRef.current?.();
      return true;
    };

    const handleMediaError = () => {
      const code = video.error?.code;
      if (
        code === MediaError.MEDIA_ERR_DECODE ||
        code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
      ) {
        if (tryFlvFallback()) return;
        if (tvMode && loaderType === 'huya-annexb-hevc') {
          triggerSeamlessReconnect('hevc-decode-error');
          return;
        }
      }
      // Native HLS (<video src="...m3u8"> without hls.js) reports network/expired errors via MediaError
      if (!hlsPlayer && !flvPlayer && code) {
        triggerSeamlessReconnect('hls-error');
      }
    };

    const jumpToLiveEdgeAndPlay = (v: HTMLVideoElement) => {
      if (v.buffered && v.buffered.length > 0) {
        try {
          const firstStart = v.buffered.start(0);
          const lastIdx = v.buffered.length - 1;
          const lastStart = v.buffered.start(lastIdx);
          const lastEnd = v.buffered.end(lastIdx);
          const span = lastEnd - lastStart;
          // CRITICAL: target must be strictly inside the last buffered range [lastStart, lastEnd).
          // Seeking into an unbuffered gap between two ranges causes mpegts.js SeekingHandler to flush
          // the entire MSE SourceBuffer and abort the live stream!
          if (Number.isFinite(lastEnd) && span >= 0.8) {
            const desired = lastEnd - Math.min(1.2, span * 0.45);
            const target = Math.max(lastStart + 0.15, Math.min(lastEnd - 0.25, desired));
            const fellBehindBuffer = v.currentTime < firstStart - 0.05;
            const stuckBeforeGap = v.buffered.length > 1 && v.currentTime < lastStart - 0.05;
            if ((fellBehindBuffer || stuckBeforeGap || target > v.currentTime + 1.5) && target > v.currentTime) {
              v.currentTime = target;
            }
          }
        } catch {
          // Ignore seek errors
        }
      }
      v.playbackRate = 1;
      v.muted = mutedRef.current;
      v.volume = volumeRef.current;
      void v.play().catch(() => {});
    };

    const handlePlaying = () => {
      if (!disposed) {
        stalledTicks = 0;
        if (!userPausedRef.current) {
          setIsPaused(false);
        }
        if (video.poster) {
          video.removeAttribute('poster');
        }
        setVideoReady(true);
        video.muted = mutedRef.current;
        video.volume = volumeRef.current;
        if (!mutedRef.current && sharedLoudnessCtx && sharedLoudnessCtx.state === 'suspended') {
          void sharedLoudnessCtx.resume().catch(() => {});
        }
        onPlayingRef.current?.();
      }
    };
    const handlePause = () => {
      if (disposed) return;
      if (userPausedRef.current) {
        setIsPaused(true);
        return;
      }
      // System/browser/MSE unexpected auto-pause (e.g. audio device change, window occlusion, buffer underrun):
      // Do NOT leave the live stream stuck paused — attempt immediate auto-resume!
      if (autoResumeTimer !== null) window.clearTimeout(autoResumeTimer);
      autoResumeTimer = window.setTimeout(() => {
        autoResumeTimer = null;
        if (disposed || userPausedRef.current || !videoRef.current) return;
        const v = videoRef.current;
        if (v.paused) {
          if (v.buffered && v.buffered.length > 0 && v.currentTime < v.buffered.start(0) - 0.05) {
            jumpToLiveEdgeAndPlay(v);
          } else {
            v.muted = mutedRef.current;
            v.volume = volumeRef.current;
            void v.play().catch(() => {});
          }
        }
      }, 280);
    };
    const handleEnded = () => {
      if (!disposed && !userPausedRef.current) {
        triggerSeamlessReconnect(healthyTicks < 4 ? 'early-eof' : 'video-ended');
      }
    };
    const handleVisibility = () => {
      if (
        !disposed &&
        !document.hidden &&
        !userPausedRef.current &&
        videoRef.current &&
        videoRef.current.paused
      ) {
        jumpToLiveEdgeAndPlay(videoRef.current);
      }
    };
    video.addEventListener('playing', handlePlaying);
    video.addEventListener('loadeddata', handlePlaying);
    video.addEventListener('canplay', handlePlaying);
    video.addEventListener('pause', handlePause);
    video.addEventListener('ended', handleEnded);
    video.addEventListener('error', handleMediaError);
    document.addEventListener('visibilitychange', handleVisibility);

    if (shouldUseFlv) {
      const useHuyaHevcLoader =
        loaderType === 'huya-annexb-hevc'
          ? !useFlvFallback
          : loaderType === 'standard'
            ? false
            : Boolean(platform === 'huya' && flvUrl && flvFallbackUrl && !useFlvFallback);
      // mpegts.js Worker clones config over postMessage; keep customLoader inline on main thread
      const wantWorker =
        typeof Worker !== 'undefined' && !disableFlvWorker && !useHuyaHevcLoader;
      try {
        flvPlayer = mpegts.createPlayer(
          {
            type: 'flv',
            isLive: true,
            url: targetUrl,
            cors: true,
          },
          {
            enableWorker: wantWorker,
            ...(useHuyaHevcLoader ? { customLoader: HuyaHevcLoader } : {}),
            enableStashBuffer: true,
            stashInitialSize: 128 * 1024,
            // Critical for continuous live FLV: prevent mpegts.js LoadingController from pausing/aborting HTTP stream
            lazyLoad: false,
            // Disable aggressive hard-seek latency chasing so a stable stream never jumps/skips frames
            liveBufferLatencyChasing: false,
            autoCleanupSourceBuffer: true,
            // Keep 25-45s backward buffer: safely larger than 10-16s GOPs while halving MSE RAM usage
            autoCleanupMaxBackwardDuration: 45,
            autoCleanupMinBackwardDuration: 25,
          }
        );

        flvPlayer.attachMediaElement(video);
        flvPlayer.load();
        const playPromise = flvPlayer.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch((err: unknown) => {
            // Only fall back to muted autoplay on genuine NotAllowedError; never mute on AbortError
            const name = err instanceof Error ? err.name : '';
            if (!disposed && videoRef.current && name === 'NotAllowedError') {
              if (!mutedRef.current) {
                setAutoplayAudioBlocked(true);
              }
              videoRef.current.muted = true;
              void videoRef.current.play().catch(() => {});
            }
          });
        }

        // Critical for long playback: CDNs periodically close chunked HTTP-FLV connections (EOF)
        // which fires LOADING_COMPLETE rather than ERROR — reconnect seamlessly with a fresh URL!
        // Do NOT downgrade codec on network EOF; mark early closes as 'early-eof' so LivePane switches CDN line.
        flvPlayer.on(mpegts.Events.LOADING_COMPLETE, () => {
          if (!disposed && !userPausedRef.current) {
            triggerSeamlessReconnect(healthyTicks < 4 ? 'early-eof' : 'flv-eof');
          }
        });

        flvPlayer.on(mpegts.Events.ERROR, (errType: string, errDetail: string) => {
          if (disposed) return;
          if (healthyTicks < 4) {
            const isCodecOrVariantFailure =
              errType !== mpegts.ErrorTypes.NETWORK_ERROR ||
              errDetail === mpegts.ErrorDetails.NETWORK_STATUS_CODE_INVALID ||
              (useHuyaHevcLoader && errDetail === mpegts.ErrorDetails.NETWORK_EXCEPTION);
            if (isCodecOrVariantFailure && tryFlvFallback()) return;
            if (
              !isCodecOrVariantFailure &&
              !userPausedRef.current &&
              (errDetail === mpegts.ErrorDetails.NETWORK_UNRECOVERABLE_EARLY_EOF ||
                errDetail === mpegts.ErrorDetails.NETWORK_TIMEOUT)
            ) {
              triggerSeamlessReconnect('early-eof');
              return;
            }
          }
          // After healthy long playback, an FLV error is usually a CDN edge reset or expired signed URL.
          // NEVER fall back to the stale hlsUrl captured 30-60 minutes ago (which is also expired -> 403 loop)!
          // Instead fetch a fresh signed FLV URL immediately for zero-black-screen seamless resume.
          if (healthyTicks >= 4 && !userPausedRef.current) {
            triggerSeamlessReconnect('flv-error');
            return;
          }
          // If Worker demux failed before first healthy frame on a non-network error, retry once inline!
          if (wantWorker && healthyTicks === 0 && errType !== mpegts.ErrorTypes.NETWORK_ERROR) {
            setDisableFlvWorker(true);
            return;
          }
          if (healthyTicks < 4 && tryFlvFallback()) return;
          if (canFallbackToHls) {
            captureFreezePoster();
            setUseHlsFallback(true);
            return;
          }
          onErrorRef.current?.(`FLV 播放中断 (${errType}: ${errDetail})`);
        });
      } catch (e) {
        if (wantWorker) {
          setDisableFlvWorker(true);
        } else if (tryFlvFallback()) {
          // Retry the compatible FLV before changing protocols.
        } else if (canFallbackToHls) {
          setUseHlsFallback(true);
        } else {
          onErrorRef.current?.(e instanceof Error ? e.message : 'FLV 播放器初始化失败');
        }
      }
    } else if (Hls.isSupported()) {
      hlsPlayer = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        startFragPrefetch: true,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 10,
        maxLiveSyncPlaybackRate: 1.08,
        backBufferLength: 15,
      });
      hlsPlayer.loadSource(targetUrl);
      hlsPlayer.attachMedia(video);
      hlsPlayer.on(Hls.Events.MANIFEST_PARSED, () => {
        if (disposed) return;
        video.muted = mutedRef.current;
        video.volume = volumeRef.current;
        void video.play().catch((err: unknown) => {
          const name = err instanceof Error ? err.name : '';
          if (!disposed && videoRef.current && name === 'NotAllowedError') {
            if (!mutedRef.current) {
              setAutoplayAudioBlocked(true);
            }
            videoRef.current.muted = true;
            void videoRef.current.play().catch(() => {});
          }
        });
      });
      hlsPlayer.on(Hls.Events.ERROR, (_event, data) => {
        if (disposed || !data.fatal) return;
        const httpCode = (data as { response?: { code?: number } }).response?.code;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && healthyTicks === 0 && tryFlvFallback()) {
          return;
        }
        // Expired signed HLS URL (HTTP 401/403/404/410, e.g. Bilibili ~1h token expiry):
        // Do NOT waste 4-8s retrying the same dead URL — immediately fetch a fresh signed URL!
        if (httpCode === 401 || httpCode === 403 || httpCode === 404 || httpCode === 410) {
          if (healthyTicks === 0 && tryFlvFallback()) return;
          triggerSeamlessReconnect('hls-expired');
          return;
        }
        if (recoverTries < 2) {
          recoverTries += 1;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hlsPlayer?.startLoad();
            return;
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hlsPlayer?.recoverMediaError();
            return;
          }
        }
        if (healthyTicks < 4 && tryFlvFallback()) {
          return;
        }
        if (healthyTicks >= 4 && !userPausedRef.current) {
          triggerSeamlessReconnect('hls-error');
          return;
        }
        onErrorRef.current?.(`HLS 播放中断 (${data.details || data.type})`);
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = targetUrl;
      void video.play().catch((err: unknown) => {
        const name = err instanceof Error ? err.name : '';
        if (!disposed && videoRef.current && name === 'NotAllowedError') {
          if (!mutedRef.current) {
            setAutoplayAudioBlocked(true);
          }
          videoRef.current.muted = true;
          void videoRef.current.play().catch(() => {});
        }
      });
    } else {
      onErrorRef.current?.('当前环境不支持直连 MSE 解码');
    }

    const statsTimer = window.setInterval(() => {
      if (disposed || !videoRef.current) return;
      const v = videoRef.current;
      let latencySec: number | null = null;
      let hasBuffer = false;
      let bufEnd = 0;

      if (v.buffered && v.buffered.length > 0) {
        hasBuffer = true;
        const firstStart = v.buffered.start(0);
        const lastIdx = v.buffered.length - 1;
        const lastStart = v.buffered.start(lastIdx);
        bufEnd = v.buffered.end(lastIdx);
        const drift = bufEnd - v.currentTime;

        // Rescue only if currentTime fell behind cleaned SourceBuffer range (buffer gap stall)
        if (!userPausedRef.current && v.currentTime < firstStart - 0.05) {
          jumpToLiveEdgeAndPlay(v);
        } else if (Number.isFinite(drift) && drift >= 0) {
          latencySec = Math.round(drift * 10) / 10;
          // Stability-first FLV latency control:
          // Never hard-jump a healthy stream; only apply imperceptible playbackRate catch-up if drift grows large,
          // and only hard-seek on extreme backlog (>24s, e.g. system sleep resume) strictly inside the last range.
          if (activeProtocol === 'FLV' && !v.paused && !userPausedRef.current) {
            if (drift > 24 && bufEnd - lastStart >= 1.2) {
              try {
                v.playbackRate = 1;
                v.currentTime = Math.max(lastStart + 0.2, bufEnd - 1.8);
              } catch {
                // Ignore seek errors
              }
            } else if (stalledTicks === 0 && drift > 12.0) {
              if (v.playbackRate !== 1.08) v.playbackRate = 1.08;
            } else if (stalledTicks === 0 && drift > 8.5) {
              if (v.playbackRate !== 1.04) v.playbackRate = 1.04;
            } else if (drift <= 4.5 || stalledTicks > 0) {
              if (v.playbackRate !== 1) v.playbackRate = 1;
            }
          }
        }
      }

      // Watchdog for long playback: detect unexpected pause or truly frozen frames while user did NOT pause.
      // Never falsely trigger stall reconnect while the window or pane is hidden (minimized / boss-key / maximize-hidden).
      const isPaneHidden = document.hidden || Boolean(isObscuredRef.current) || v.offsetParent === null;
      if (!userPausedRef.current && !isPaneHidden) {
        if (v.paused && hasBuffer && v.readyState >= 2) {
          void v.play().catch(() => {});
        }

        const hasAudioOnlyProgress =
          v.readyState >= 2 &&
          v.videoWidth === 0 &&
          ((!v.paused &&
            v.currentTime > 0.25 &&
            (lastObservedTime < 0 || v.currentTime - lastObservedTime >= 0.08)) ||
            isAudioOnlyStageRef.current);

        if (hasAudioOnlyProgress && !isAudioOnlyStageRef.current) {
          setIsAudioOnlyStage(true);
        }

        if (v.readyState >= 2 && (v.videoWidth > 0 || hasAudioOnlyProgress)) {
          startupTicks = 0;
          if (lastObservedTime >= 0 && Math.abs(v.currentTime - lastObservedTime) < 0.05) {
            stalledTicks += 1;
            healthyTicks = 0;
            if (v.playbackRate !== 1) {
              v.playbackRate = 1;
            }
            // Jump quickly if there is an actual disjoint buffer gap (v.buffered.length > 1) and a playable range ahead;
            // on a normal single-range network pause, NEVER seek (seeking triggers mpegts flush!) — wait briefly then reconnect cleanly.
            if (stalledTicks === 2 && hasBuffer && v.buffered.length > 1) {
              jumpToLiveEdgeAndPlay(v);
            } else if (stalledTicks >= 6) {
              // Hard stall (~9s completely frozen): TCP socket stalled or signed URL expired -> reconnect cleanly
              triggerSeamlessReconnect('stall-watchdog');
              return;
            }
          } else {
            stalledTicks = 0;
            healthyTicks += 1;
            // After ~15s of continuous healthy playback, reset transient HLS recover budget
            if (healthyTicks >= 10 && recoverTries > 0) {
              recoverTries = 0;
            }
          }
          lastObservedTime = v.currentTime;
        } else {
          // Stream has not decoded its first frame or audio progress yet: guard against blackhole CDN nodes
          startupTicks += 1;
          if (startupTicks >= 5) {
            startupTicks = 0;
            if (tryFlvFallback()) return;
            if (canFallbackToHls) {
              setUseHlsFallback(true);
              return;
            }
            triggerSeamlessReconnect('startup-timeout');
            return;
          }
        }
      } else {
        stalledTicks = 0;
        startupTicks = 0;
        if (userPausedRef.current && v.playbackRate !== 1) {
          v.playbackRate = 1;
        }
      }

      if (v.readyState >= 2 && (v.videoWidth > 0 || isAudioOnlyStageRef.current || v.currentTime > 0.25)) {
        if (v.videoWidth > 0) {
          setVideoReady(true);
        }
        if (stalledTicks === 0 && !v.paused) {
          onPlayingRef.current?.();
        }
      }
      if (isPaneHidden) return;
      probeBlankAudioCanvas(v);

      const resolution =
        v.videoWidth && v.videoHeight ? `${v.videoWidth}×${v.videoHeight}` : undefined;
      const resTag = v.videoHeight ? `${Math.min(v.videoWidth, v.videoHeight)}P` : '';
      const roundedLatency = latencySec !== null ? Math.round(latencySec) : null;
      const nextBadge = [resTag, activeProtocol, roundedLatency !== null ? `${roundedLatency}s` : '']
        .filter(Boolean)
        .join(' · ');
      latestBadgeTextRef.current = nextBadge;
      const controlsVisible =
        playerHoveredRef.current ||
        userPausedRef.current ||
        dmPanelOpenRef.current ||
        composerOpenRef.current;
      if (controlsVisible) {
        setLiveBadge((prev) => (prev === nextBadge ? prev : nextBadge));
      }
      onStatsRef.current?.({ protocol: activeProtocol, latencySec: roundedLatency, resolution });
      onPlaybackSampleRef.current?.({
        currentTime: v.currentTime,
        paused: v.paused || userPausedRef.current,
        muted: v.muted,
        readyState: v.readyState,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
        protocol: activeProtocol,
        latencySec: roundedLatency,
      });
    }, 1500);

    return () => {
      disposed = true;
      window.clearInterval(statsTimer);
      if (autoResumeTimer !== null) window.clearTimeout(autoResumeTimer);
      video.removeEventListener('playing', handlePlaying);
      video.removeEventListener('loadeddata', handlePlaying);
      video.removeEventListener('canplay', handlePlaying);
      video.removeEventListener('pause', handlePause);
      video.removeEventListener('ended', handleEnded);
      video.removeEventListener('error', handleMediaError);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (flvPlayer) {
        try {
          flvPlayer.pause();
          flvPlayer.unload();
          flvPlayer.detachMediaElement();
          flvPlayer.destroy();
        } catch {
          // Ignore teardown errors
        }
      }
      if (hlsPlayer) {
        try {
          hlsPlayer.destroy();
        } catch {
          // Ignore teardown errors
        }
      }
      video.playbackRate = 1;
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        // Ignore
      }
    };
  }, [
    platform,
    flvUrl,
    flvFallbackUrl,
    hlsUrl,
    loaderType,
    tvMode,
    useFlvFallback,
    useHlsFallback,
    disableFlvWorker,
    reloadToken,
    suspended,
    pauseSuspended,
    probeBlankAudioCanvas,
  ]);

  useEffect(() => {
    if (compactDock || !isPriorityPane || isObscured || suspended) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (composerOpenRef.current) return;
      if (document.querySelector('.modal-backdrop, [role="dialog"], .dm-style-popover')) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target && containerRef.current?.contains(target)) return;
      const tag = target?.tagName?.toLowerCase();
      if (
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        tag === 'button' ||
        tag === 'a' ||
        (target instanceof HTMLElement && target.isContentEditable) ||
        target?.closest(
          'button, a[href], [role="button"], [role="slider"], [role="menuitem"], [role="option"], [role="switch"], [role="checkbox"], [role="tab"], [contenteditable="true"]'
        )
      ) {
        return;
      }
      e.preventDefault();
      if (!e.repeat) {
        togglePlayPause();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [compactDock, isPriorityPane, isObscured, suspended, togglePlayPause]);

  useEffect(() => {
    if (!dmPanelOpen) return;
    const onDown = (e: MouseEvent) => {
      if (dmPanelRef.current && !dmPanelRef.current.contains(e.target as Node)) {
        setDmPanelOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [dmPanelOpen]);

  const isIdleHidden =
    isFullscreen && controlsIdle && !isPaused && !dmPanelOpen && !composerOpen && !scDrawerOpen;
  const canDirectSend = supportsDirectDanmakuSend(platform);
  const platformName = platform ? PLATFORMS[platform].shortName : '';

  return (
    <div
      ref={containerRef}
      className={`direct-player-root ${isPaused ? 'is-paused' : ''} ${isFullscreen ? 'is-fullscreen' : ''} ${
        isIdleHidden ? 'is-idle' : ''
      } ${!compactDock && (dmPanelOpen || composerOpen || scDrawerOpen) ? 'dm-menu-open' : ''} ${
        compactDock ? 'is-compact-dock' : ''
      }`}
      tabIndex={compactDock ? -1 : 0}
      onMouseEnter={() => {
        playerHoveredRef.current = true;
        const latest = latestBadgeTextRef.current;
        setLiveBadge((prev) => (prev === latest ? prev : latest));
      }}
      onMouseLeave={() => {
        playerHoveredRef.current = false;
      }}
      onMouseMove={() => {
        if (isFullscreen) wakeControls();
      }}
      onMouseDown={() => {
        if (isFullscreen) wakeControls();
      }}
      onWheel={(e) => {
        if (compactDock) return;
        if (isFullscreen) wakeControls();
        const target = e.target as HTMLElement | null;
        if (target?.closest('.dm-style-popover, .danmaku-chat-panel')) return;
        if (Math.abs(e.deltaY) < 4) return;
        e.preventDefault();
        applyVolumeDelta(e.deltaY < 0 ? 0.05 : -0.05);
      }}
      onKeyDown={(e) => {
        if (compactDock) return;
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        if (e.key === 'Escape' && composerOpen) {
          e.stopPropagation();
          setComposerOpen(false);
          containerRef.current?.focus();
          return;
        }
        if (e.key === 'Escape' && dmPanelOpen) {
          e.stopPropagation();
          setDmPanelOpen(false);
          return;
        }
        if (e.nativeEvent.isComposing) return;
        if (
          target?.closest(
            'button, a[href], [role="button"], [role="slider"], [role="menuitem"], [role="option"], [role="switch"], [role="checkbox"], [role="tab"]'
          ) ||
          tag === 'input' ||
          tag === 'textarea' ||
          tag === 'select' ||
          target?.isContentEditable
        ) {
          return;
        }
        if (e.key === 'Enter' && tvMode) {
          e.preventDefault();
          e.stopPropagation();
          if (autoplayAudioBlocked) {
            unlockAutoplayAudio();
          } else {
            wakeControls();
          }
          return;
        }
        if (e.key === 'Enter' && platform) {
          e.preventDefault();
          e.stopPropagation();
          setComposerOpen(true);
          return;
        }
        if (e.code === 'Space') {
          if (
            e.ctrlKey ||
            e.metaKey ||
            e.altKey ||
            !isPriorityPane ||
            isObscured ||
            suspended ||
            composerOpen ||
            document.querySelector('.modal-backdrop, [role="dialog"], .dm-style-popover')
          ) {
            return;
          }
          e.preventDefault();
          if (!e.repeat) {
            togglePlayPause();
          }
        } else if (e.key === 'f' || e.key === 'F') {
          e.preventDefault();
          toggleFullscreen();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          applyVolumeDelta(0.05);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          applyVolumeDelta(-0.05);
        }
      }}
    >
      <video
        ref={videoRef}
        className={`direct-video ${videoReady ? 'is-ready' : ''} ${fitMode === 'cover' ? 'fit-cover' : ''}`}
        crossOrigin={tvMode ? undefined : 'anonymous'}
        autoPlay
        playsInline
        muted={muted}
        onClick={() => {
          if (tvMode && autoplayAudioBlocked) {
            unlockAutoplayAudio();
          }
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          toggleFullscreen();
        }}
      />

      {tvMode && autoplayAudioBlocked && (
        <button
          ref={tvUnmuteBtnRef}
          type="button"
          className="tv-unmute-banner"
          onClick={(e) => {
            e.stopPropagation();
            unlockAutoplayAudio();
          }}
        >
          <Volume2 size={20} />
          <span>浏览器已静音自动起播 · 按遥控器【确定 / OK】键或点此开启声音</span>
        </button>
      )}

      {isAudioOnlyStage && platform === 'xiaohongshu' && (
        <div
          className={`direct-audio-stage ${isPaused || muted || volume === 0 ? 'is-quiet' : ''}`}
          onDoubleClick={(e) => {
            e.stopPropagation();
            toggleFullscreen();
          }}
        >
          {(coverUrl && !coverFailed) || (avatarUrl && !avatarFailed) ? (
            <img
              className="direct-audio-stage-bg"
              src={!coverFailed && coverUrl ? coverUrl : avatarUrl}
              alt=""
              aria-hidden="true"
              draggable={false}
              onError={() => {
                if (!coverFailed && coverUrl) setCoverFailed(true);
                else setAvatarFailed(true);
              }}
            />
          ) : null}
          <div className="direct-audio-stage-scrim" aria-hidden="true" />
          <div className="direct-audio-stage-card">
            <div className="direct-audio-avatar-wrap">
              <span className="direct-audio-ring r1" aria-hidden="true" />
              <span className="direct-audio-ring r2" aria-hidden="true" />
              {avatarUrl && !avatarFailed ? (
                <img
                  className="direct-audio-avatar"
                  src={avatarUrl}
                  alt={anchorName || '主播头像'}
                  draggable={false}
                  onError={() => setAvatarFailed(true)}
                />
              ) : (
                <div className="direct-audio-avatar-fallback" aria-hidden="true">
                  <AudioLines size={28} />
                </div>
              )}
            </div>

            <div className="direct-audio-pill">
              <span className="direct-audio-eq" aria-hidden="true">
                <i />
                <i />
                <i />
                <i />
              </span>
              <span>语音 / 电台直播 · 极速音频直连中</span>
            </div>

            <div className="direct-audio-title">{anchorName || '小红书语音直播间'}</div>
            {roomTitle && roomTitle !== anchorName && (
              <div className="direct-audio-subtitle">{roomTitle}</div>
            )}
            <div className="direct-audio-note">
              该房间视频流为纯色占位底图，连麦麦位与实时评论由网页端渲染
            </div>

            {onSwitchToWebMode && (
              <button
                type="button"
                className="direct-audio-web-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onSwitchToWebMode();
                }}
                onDoubleClick={(e) => e.stopPropagation()}
              >
                <Globe size={13} />
                <span>切换网页舞台（看连麦麦位 / 评论）</span>
              </button>
            )}
          </div>
        </div>
      )}

      <DanmakuOverlay
        playerRef={containerRef}
        slotIndex={slotIndex}
        platform={platform}
        isPlatformLoggedIn={canSendWithLogin}
        streamKey={streamKey}
        enabled={danmakuEnabled && !suspended}
        paused={isPaused}
        isObscured={Boolean(isObscured || compactDock)}
        isPriorityPane={isPriorityPane}
        area={danmakuArea}
        opacity={danmakuOpacity}
        fontSize={danmakuFontSize}
        fontScale={danmakuFontScale}
        speed={danmakuSpeed}
        mode={danmakuMode}
        blockKeywords={danmakuBlockKeywords}
        showSuperChat={danmakuShowSuperChat}
        subscribeBatch={danmakuSubscribeBatch}
        sendState={danmakuSendState}
        onSendDanmaku={tvMode ? undefined : handleSendDanmaku}
        onLoginPlatform={tvMode ? undefined : onLoginPlatform}
        onSwitchToWebMode={tvMode ? undefined : onSwitchToWebMode}
      />

      {!tvMode && (
        <SuperChatPanel
          playerRef={containerRef}
          slotIndex={slotIndex}
          platform={platform}
          streamKey={streamKey}
          enabled={danmakuEnabled && !suspended}
          showSuperChat={danmakuShowSuperChat}
          isObscured={Boolean(isObscured || compactDock)}
          blockKeywords={danmakuBlockKeywords}
          onDrawerOpenChange={setScDrawerOpen}
        />
      )}

      {composerOpen && platform && (
        <div
          ref={composerRef}
          className="direct-dm-composer"
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
        >
          {canDirectSend ? (
            canSendWithLogin ? (
              <form className="direct-dm-composer-form" onSubmit={(e) => void submitFloatingComposer(e)}>
                <input
                  ref={composerInputRef}
                  className="direct-dm-composer-input"
                  value={composerText}
                  maxLength={getDirectDanmakuMaxLength(platform)}
                  onChange={(e) => setComposerText(e.target.value)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Escape') {
                      setComposerOpen(false);
                      containerRef.current?.focus();
                    }
                  }}
                  placeholder={danmakuSendState === 'cooldown' ? '稍候再发弹幕' : `发送${platformName}弹幕（Enter）`}
                  disabled={danmakuSendState === 'sending'}
                />
                <button
                  type="submit"
                  className="direct-dm-composer-send"
                  disabled={danmakuSendState !== 'idle' || !composerText.trim()}
                  title="发送弹幕 (Enter)"
                >
                  <Send size={12} />
                  <span>{danmakuSendState === 'sending' ? '发送中' : '发送'}</span>
                </button>
                <button
                  type="button"
                  className="direct-dm-composer-close"
                  onClick={() => setComposerOpen(false)}
                  title="关闭输入框 (Esc)"
                >
                  <X size={13} />
                </button>
              </form>
            ) : (
              <div className="direct-dm-composer-notice">
                <span>登录{platformName}后可在直连模式发弹幕</span>
                <div className="direct-dm-composer-actions">
                  <button
                    type="button"
                    className="direct-dm-composer-action-btn primary"
                    onClick={() => {
                      setComposerOpen(false);
                      onLoginPlatform?.(platform);
                    }}
                  >
                    <KeyRound size={12} />
                    <span>登录{platformName}</span>
                  </button>
                  <button
                    type="button"
                    className="direct-dm-composer-close"
                    onClick={() => setComposerOpen(false)}
                    title="关闭"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            )
          ) : (
            <div className="direct-dm-composer-notice">
              <span>当前平台可切换到网页模式发弹幕</span>
              <div className="direct-dm-composer-actions">
                {onSwitchToWebMode && (
                  <button
                    type="button"
                    className="direct-dm-composer-action-btn primary"
                    onClick={() => {
                      setComposerOpen(false);
                      onSwitchToWebMode();
                    }}
                  >
                    <Globe size={12} />
                    <span>切网页发弹幕</span>
                  </button>
                )}
                <button
                  type="button"
                  className="direct-dm-composer-close"
                  onClick={() => setComposerOpen(false)}
                  title="关闭"
                >
                  <X size={13} />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {hudToast && <div className="direct-hud-toast">{hudToast}</div>}

      {isPaused && (
        <button
          type="button"
          className="direct-playback-center"
          aria-label="继续播放直播"
          title="继续播放直播 (Space)"
          onClick={(e) => {
            e.stopPropagation();
            togglePlayPause();
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <Play size={30} fill="currentColor" style={{ marginLeft: 3 }} />
        </button>
      )}

      <div
        className="direct-controls-bar"
        onMouseEnter={() => {
          controlsHoveredRef.current = true;
          if (idleTimerRef.current !== null) {
            window.clearTimeout(idleTimerRef.current);
            idleTimerRef.current = null;
          }
          setControlsIdle(false);
        }}
        onMouseLeave={() => {
          controlsHoveredRef.current = false;
          if (isFullscreen) scheduleIdleHide();
        }}
        onFocus={() => {
          controlsFocusedRef.current = true;
          if (idleTimerRef.current !== null) {
            window.clearTimeout(idleTimerRef.current);
            idleTimerRef.current = null;
          }
          setControlsIdle(false);
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            controlsFocusedRef.current = false;
            if (isFullscreen) scheduleIdleHide();
          }
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <div className="direct-controls-group">
          <button
            type="button"
            className="direct-ctrl-btn"
            onClick={togglePlayPause}
            aria-label={isPaused ? '继续播放直播' : '暂停直播'}
            title={isPaused ? '继续播放直播 (Space)' : '暂停直播 (Space)'}
          >
            {isPaused ? (
              <Play size={13} fill="currentColor" style={{ marginLeft: 1 }} />
            ) : (
              <Pause size={13} fill="currentColor" />
            )}
          </button>

          <button
            className="direct-ctrl-btn"
            onClick={onReload}
            title="刷新直播流 / 追帧 (R)"
          >
            <RefreshCw size={13} />
          </button>

          <div className="direct-volume-box">
            <button
              className="direct-ctrl-btn"
              onClick={onToggleMute}
              title={muted ? '取消静音 (M)' : '静音 (M)'}
            >
              {muted || volume === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
            </button>
            <input
              type="range"
              className="direct-volume-slider"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              style={{ '--val': `${Math.round((muted ? 0 : volume) * 100)}%` } as React.CSSProperties}
              title={`音量 ${Math.round((muted ? 0 : volume) * 100)}%（滚轮也可微调）`}
              onChange={(e) => {
                const next = Number(e.target.value);
                commitVolumeSmooth(next);
                if (next > 0 && muted) {
                  onToggleMute();
                } else if (next === 0 && !muted) {
                  onToggleMute();
                }
              }}
              onMouseUp={flushPendingVolumeCommit}
              onTouchEnd={flushPendingVolumeCommit}
              onKeyUp={flushPendingVolumeCommit}
            />
          </div>
        </div>

        <div className="direct-controls-group">
          <span className="direct-live-tag">
            <span className="direct-live-dot" />
            {liveBadge}
          </span>

          {danmakuEnabled &&
            platform &&
            !supportsDirectDanmaku(platform) &&
            onSwitchToWebMode && (
              <button
                type="button"
                className="direct-dm-status-pill"
                onClick={() => onSwitchToWebMode()}
                title="小红书暂不支持直连弹幕，点击切换网页模式查看与发送评论"
              >
                网页可看评论
              </button>
            )}

          {danmakuEnabled &&
            (!platform || supportsDirectDanmaku(platform)) &&
            danmakuStatus &&
            (danmakuStatus.state === 'reconnecting' || danmakuStatus.state === 'error') && (
              <button
                type="button"
                className="direct-dm-status-pill"
                onClick={() => onReconnectDanmaku?.()}
                title={danmakuStatus.message || '弹幕连接异常，点击立即重连'}
              >
                {danmakuStatus.state === 'reconnecting' ? '弹幕重连中' : '弹幕断开·点此重连'}
              </button>
            )}

          {onToggleFitMode && (
            <button
              className={`direct-ctrl-btn ${fitMode === 'cover' ? 'dm-active' : ''}`}
              onClick={() => {
                onToggleFitMode();
                showHud(fitMode === 'cover' ? '画面：等比完整' : '画面：铺满去黑边');
              }}
              title={fitMode === 'cover' ? '当前：铺满裁切（点击切换等比完整）' : '当前：等比完整（点击铺满去黑边）'}
            >
              <Scan size={13} />
            </button>
          )}

          {!tvMode && (
            <button
              className="direct-ctrl-btn"
              onClick={() => void handleScreenshot()}
              title="一键截图并复制到剪贴板"
            >
              <Camera size={13} />
            </button>
          )}

          {!tvMode && platform && (
            <button
              type="button"
              data-dm-composer-toggle="1"
              className={`direct-ctrl-btn ${composerOpen ? 'dm-active' : ''}`}
              onClick={() => {
                setDmPanelOpen(false);
                setComposerOpen((v) => !v);
              }}
              title={
                canDirectSend
                  ? canSendWithLogin
                    ? `发送${platformName}弹幕（Enter）`
                    : `登录${platformName}后可在直连模式发弹幕`
                  : '发弹幕（当前平台可一键切网页发送）'
              }
            >
              <Send size={13} />
            </button>
          )}

          {onToggleDanmaku && (
            <button
              className={`direct-ctrl-btn ${danmakuEnabled ? 'dm-active' : ''}`}
              onClick={onToggleDanmaku}
              title={danmakuEnabled ? '关闭此画面弹幕' : '开启此画面弹幕'}
            >
              {danmakuEnabled ? <MessageSquare size={14} /> : <MessageSquareOff size={14} />}
            </button>
          )}

          {onChangeDanmakuArea &&
            onChangeDanmakuOpacity &&
            onChangeDanmakuFontSize &&
            onChangeDanmakuSpeed &&
            onChangeDanmakuMode &&
            onChangeDanmakuBlockKeywords && (
              <div className="direct-dm-settings-wrap" ref={dmPanelRef}>
                <button
                  className={`direct-ctrl-btn ${dmPanelOpen ? 'dm-active' : ''}`}
                  onClick={() => setDmPanelOpen((v) => !v)}
                  title="弹幕样式：模式 / 区域 / 透明度 / 字号 / 速度 / 屏蔽词"
                >
                  <SlidersHorizontal size={13} />
                </button>

                {dmPanelOpen && !compactDock && (
                  <DanmakuSettingsPopover
                    variant="player"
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
            )}

          <button
            type="button"
            className="direct-ctrl-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              toggleFullscreen();
            }}
            title={isFullscreen ? '退出全屏 (Esc / F)' : '全屏观看 (双击画面 / F)'}
          >
            {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        </div>
      </div>
    </div>
  );
}
