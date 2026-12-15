import { useCallback, useEffect, useRef, useState } from 'react';
import type { PadSnapshot } from '../shared/types';
import { getPadSuspendDelay, isPadPlaybackSuspended, isSamePadPlaybackTarget, type PadPlaybackTarget } from './pad-playback';
import type { PadConnection } from './usePadConnection';

interface Options {
  slotIndex: number;
  stream?: PadSnapshot;
  connected: boolean;
  takenOver: boolean;
  busy: boolean;
  obscured: boolean;
  muted: boolean;
  command: PadConnection['command'];
}

export function usePadPlayback({ slotIndex, stream, connected, takenOver, busy, obscured, muted, command }: Options) {
  const roomKey = stream?.platform && stream.roomId ? `${stream.platform}:${stream.roomId}` : null;
  const [pause, setPause] = useState<{ target: PadPlaybackTarget; since: number } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [pendingResume, setPendingResume] = useState<{ target: PadPlaybackTarget; epoch: number } | null>(null);
  const [inFlight, setInFlight] = useState(false);
  const obscuredSince = useRef<number | null>(null);
  const pausedSince = pause && isSamePadPlaybackTarget(pause.target, stream) ? pause.since : null;
  const userPaused = pausedSince !== null;
  const suspendedOnServer = stream?.playbackIntent === 'suspended';
  const epoch = stream?.mediaEpoch;
  const hiddenAndMuted = obscured && muted;
  const nextMode = suspendedOnServer ? 'active' : 'suspended';
  const intentKey = `${roomKey}/${epoch}/${nextMode}`;
  const failureMessage = failure?.key === intentKey ? failure.message : null;
  const pendingResumeFromEpoch = pendingResume && isSamePadPlaybackTarget(pendingResume.target, stream) ? pendingResume.epoch : null;
  const suspended = isPadPlaybackSuspended(stream, pendingResumeFromEpoch);

  const setUserPaused = useCallback((paused: boolean) => {
    setFailure(null);
    setPause(paused && stream?.platform && stream.roomId
      ? { target: { platform: stream.platform, roomId: stream.roomId, playRef: stream.playRef }, since: Date.now() }
      : null);
  }, [stream?.platform, stream?.roomId, stream?.playRef]);

  useEffect(() => {
    if (!takenOver) return;
    setPause(null);
    setPendingResume(null);
  }, [takenOver]);

  useEffect(() => {
    if (connected) setFailure(null);
  }, [connected]);

  useEffect(() => {
    if (pause && pausedSince === null) setPause(null);
    if (pendingResume && (!suspended || pendingResumeFromEpoch === null)) setPendingResume(null);
  }, [pause, pausedSince, pendingResume, pendingResumeFromEpoch, suspended]);

  useEffect(() => {
    if (!hiddenAndMuted || !roomKey) obscuredSince.current = null;
    else obscuredSince.current ??= Date.now();
  }, [hiddenAndMuted, roomKey]);

  useEffect(() => {
    if (hiddenAndMuted || userPaused) return;
    setFailure((current) => current?.key.endsWith('/suspended') ? null : current);
  }, [hiddenAndMuted, userPaused]);

  useEffect(() => {
    if (!connected || busy || inFlight || !roomKey || !stream || epoch === undefined || failureMessage) return;
    if (!suspendedOnServer && stream?.status !== 'live') return;
    const delay = suspendedOnServer
      ? (hiddenAndMuted || userPaused ? null : 0)
      : getPadSuspendDelay(Date.now(), pausedSince, obscuredSince.current);
    if (delay === null) return;

    const timer = window.setTimeout(() => {
      setInFlight(true);
      if (nextMode === 'active') {
        setPendingResume({ target: { platform: stream.platform, roomId: stream.roomId, playRef: stream.playRef }, epoch });
      }
      void command({ type: 'PAD_SET_PLAYBACK_INTENT', slotIndex, expectedEpoch: epoch, mode: nextMode })
        .then((result) => {
          setInFlight(false);
          if (result.ok) return;
          setFailure({ key: intentKey, message: result.error ?? '播放状态切换失败' });
        });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [connected, busy, inFlight, roomKey, epoch, hiddenAndMuted, userPaused, pausedSince,
    suspendedOnServer, failureMessage, nextMode, intentKey, slotIndex, stream, command]);

  return {
    userPaused,
    setUserPaused,
    suspended,
    suspendedOnServer,
    failure: failureMessage,
    retry: () => setFailure(null),
  };
}
