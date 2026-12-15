import Hls from 'hls.js';
import mpegts from 'mpegts.js';
import type { ClientCodecCapabilities, CodecProbeResult } from '../shared/types';

let cachedMseHevc: boolean | null = null;
let cachedProbe: CodecProbeResult | null = null;

function getMediaSource(): typeof MediaSource | undefined {
  if (typeof MediaSource !== 'undefined') return MediaSource;
  return (globalThis as typeof globalThis & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
}

/**
 * 探测 mpegts.js 与 hls.js 使用的 MSE 管线能否播放 HEVC fMP4。
 */
export function supportsMseHevc(): boolean {
  if (cachedMseHevc !== null) return cachedMseHevc;
  try {
    const source = getMediaSource();
    if (!source || typeof source.isTypeSupported !== 'function') {
      cachedMseHevc = false;
      return false;
    }
    cachedMseHevc =
      source.isTypeSupported('video/mp4; codecs="hvc1.1.6.L150.B0"') ||
      source.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.90"') ||
      source.isTypeSupported('video/mp4; codecs="hev1.1.6.L120.90"') ||
      source.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
      source.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"');
    return cachedMseHevc;
  } catch {
    cachedMseHevc = false;
    return false;
  }
}

export function probeCodecCapabilities(): CodecProbeResult {
  if (cachedProbe) return cachedProbe;

  const v = document.createElement('video');
  const h264 = Boolean(v.canPlayType('video/mp4; codecs="avc1.42E01E"'));
  const hevc = Boolean(
    v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
      v.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"')
  );
  const av1 = Boolean(v.canPlayType('video/mp4; codecs="av01.0.04M.08"'));

  const source = getMediaSource();
  const canPlayMse = (mimeType: string) => typeof source?.isTypeSupported === 'function' && source.isTypeSupported(mimeType);
  const mseH264 = canPlayMse('video/mp4; codecs="avc1.640028"');
  const mseHevc = supportsMseHevc();
  const mseAv1 = canPlayMse('video/mp4; codecs="av01.0.08M.08"') ||
    canPlayMse('video/mp4; codecs="av01.0.04M.08"');
  const workerMse = typeof Worker !== 'undefined';

  cachedProbe = {
    h264,
    hevc,
    av1,
    mseH264,
    mseHevc,
    mseAv1,
    workerMse,
    flvMse: mpegts.isSupported(),
    hlsJs: Hls.isSupported(),
    nativeHls: Boolean(v.canPlayType('application/vnd.apple.mpegurl')),
    userAgent: navigator.userAgent,
  };
  return cachedProbe;
}

export function getClientFlvCodecCapabilities(): ClientCodecCapabilities {
  const p = probeCodecCapabilities();
  return {
    hevcFlv: p.mseHevc,
    av1Flv: p.mseAv1,
  };
}

export function canScriptControlVolume(): boolean {
  const { userAgent, maxTouchPoints } = navigator;
  if (/iPad|iPhone|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1)) {
    return false;
  }
  try {
    const video = document.createElement('video');
    video.volume = 0.5;
    return video.volume === 0.5;
  } catch {
    return false;
  }
}
