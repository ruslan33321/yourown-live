import type {
  AppSettings,
  CastRemoteControlCommand,
  Channel,
  DanmakuArea,
  DanmakuMode,
  PersistedState,
} from './types';

const VALID_AREAS = new Set<DanmakuArea>(['third', 'half', 'full']);
const VALID_MODES = new Set<DanmakuMode>(['scroll', 'chat']);

export function applyCastRemoteCommandToSettings(
  prev: AppSettings,
  channels: ReadonlyArray<Channel>,
  cmd: CastRemoteControlCommand
): AppSettings {
  const slotIndex =
    typeof cmd.slotIndex === 'number' && cmd.slotIndex >= 0 && cmd.slotIndex <= 3
      ? Math.floor(cmd.slotIndex)
      : 0;

  switch (cmd.type) {
    case 'select-slot': {
      if (prev.castTargetSlotIndex === slotIndex) return prev;
      return {
        ...prev,
        castTargetSlotIndex: slotIndex,
      };
    }

    case 'select-channel': {
      if (!cmd.channelId) return prev;
      const chosen = channels.find((c) => c.id === cmd.channelId && c.platform !== 'web');
      if (!chosen) return prev;
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === slotIndex
            ? {
                ...p,
                url: chosen.url,
                channelId: chosen.id,
                platform: chosen.platform,
                title: chosen.name,
                preferredQualityId: undefined,
                preferredLineId: undefined,
              }
            : p
        ),
      };
    }

    case 'select-quality': {
      if (typeof cmd.qualityId !== 'string') return prev;
      const nextQ = cmd.qualityId.trim() || undefined;
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === slotIndex ? { ...p, preferredQualityId: nextQ } : p
        ),
      };
    }

    case 'select-line': {
      if (typeof cmd.lineId !== 'string') return prev;
      const nextL = cmd.lineId.trim() || undefined;
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === slotIndex ? { ...p, preferredLineId: nextL } : p
        ),
      };
    }

    case 'toggle-mute': {
      // Never clear globalMuted here so Alt+X Boss Key keeps desktop PC silent while TV audio toggles cleanly
      if (prev.soloSlotIndex === slotIndex) {
        return {
          ...prev,
          soloSlotIndex: null,
          panes: prev.panes.map((p) =>
            p.slotIndex === slotIndex ? { ...p, muted: true } : p
          ),
        };
      }
      if (prev.soloSlotIndex !== null && prev.soloSlotIndex !== slotIndex) {
        return {
          ...prev,
          soloSlotIndex: null,
          panes: prev.panes.map((p) =>
            p.slotIndex === slotIndex ? { ...p, muted: false } : p
          ),
        };
      }
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === slotIndex ? { ...p, muted: !p.muted } : p
        ),
      };
    }

    case 'set-volume': {
      if (typeof cmd.volume !== 'number' || !Number.isFinite(cmd.volume)) return prev;
      const vol = Math.max(0, Math.min(1, Math.round(cmd.volume * 100) / 100));
      return {
        ...prev,
        panes: prev.panes.map((p) =>
          p.slotIndex === slotIndex
            ? {
                ...p,
                volume: vol,
                ...(vol > 0 && p.muted ? { muted: false } : {}),
              }
            : p
        ),
      };
    }

    case 'toggle-danmaku': {
      return {
        ...prev,
        panes: prev.panes.map((p) => {
          if (p.slotIndex !== slotIndex) return p;
          const cur = p.danmakuEnabled ?? prev.danmakuEnabled;
          return { ...p, danmakuEnabled: !cur };
        }),
      };
    }

    case 'update-danmaku-prefs': {
      let next = prev;
      if (cmd.danmakuArea && VALID_AREAS.has(cmd.danmakuArea)) {
        next = { ...next, danmakuArea: cmd.danmakuArea };
      }
      if (typeof cmd.danmakuOpacity === 'number' && Number.isFinite(cmd.danmakuOpacity)) {
        const op = Math.max(0.15, Math.min(1, Math.round(cmd.danmakuOpacity * 100) / 100));
        next = { ...next, danmakuOpacity: op };
      }
      if (typeof cmd.danmakuFontSize === 'number' && Number.isFinite(cmd.danmakuFontSize)) {
        const fs = Math.max(12, Math.min(28, Math.round(cmd.danmakuFontSize)));
        next = { ...next, danmakuFontSize: fs };
      }
      if (typeof cmd.danmakuSpeed === 'number' && Number.isFinite(cmd.danmakuSpeed)) {
        const sp = Math.max(0.4, Math.min(1.6, Math.round(cmd.danmakuSpeed * 10) / 10));
        next = { ...next, danmakuSpeed: sp };
      }
      if (cmd.danmakuMode && VALID_MODES.has(cmd.danmakuMode)) {
        next = { ...next, danmakuMode: cmd.danmakuMode };
      }
      if (typeof cmd.danmakuScale === 'number' && Number.isFinite(cmd.danmakuScale)) {
        const sc = Math.max(0.8, Math.min(2.4, Math.round(cmd.danmakuScale * 100) / 100));
        next = { ...next, castDanmakuScale: sc };
      }
      return next;
    }

    default:
      return prev;
  }
}

export function applyCastRemoteCommand(
  prev: PersistedState,
  cmd: CastRemoteControlCommand
): PersistedState {
  const nextSettings = applyCastRemoteCommandToSettings(prev.settings, prev.channels, cmd);
  if (nextSettings === prev.settings) return prev;
  return {
    ...prev,
    settings: nextSettings,
  };
}

/**
 * Main-process monotonic state coordinator that prevents delayed/debounced desktop
 * `saveState` snapshots (including window-close flushes) from clobbering newer
 * mobile-remote mutations while still accepting unrelated desktop changes.
 */
export class VersionedStateAuthority {
  private currentState: PersistedState;
  private revision: number;
  private remoteSlotRevisions = new Map<number, number>();
  private remoteCastTargetRevision = 0;
  private remoteDanmakuPrefsRevision = 0;

  constructor(initialState: PersistedState) {
    const rev =
      typeof initialState.revision === 'number' &&
      Number.isFinite(initialState.revision) &&
      initialState.revision >= 1
        ? Math.floor(initialState.revision)
        : 1;
    this.revision = rev;
    this.currentState = { ...initialState, revision: rev };
  }

  public getState(): PersistedState {
    return this.currentState;
  }

  public getRevision(): number {
    return this.revision;
  }

  public resetFromLoaded(loaded: PersistedState): PersistedState {
    this.revision += 1;
    this.remoteSlotRevisions.clear();
    this.remoteCastTargetRevision = 0;
    this.remoteDanmakuPrefsRevision = 0;
    this.currentState = { ...loaded, revision: this.revision };
    return this.currentState;
  }

  public applyRemoteCommand(cmd: CastRemoteControlCommand): {
    changed: boolean;
    state: PersistedState;
    revision: number;
  } {
    const updated = applyCastRemoteCommand(this.currentState, cmd);
    if (updated === this.currentState) {
      return { changed: false, state: this.currentState, revision: this.revision };
    }
    this.revision += 1;
    const slotIndex =
      typeof cmd.slotIndex === 'number' && cmd.slotIndex >= 0 && cmd.slotIndex <= 3
        ? Math.floor(cmd.slotIndex)
        : 0;

    if (cmd.type === 'select-slot') {
      this.remoteCastTargetRevision = this.revision;
    } else if (cmd.type === 'update-danmaku-prefs') {
      this.remoteDanmakuPrefsRevision = this.revision;
    } else {
      this.remoteSlotRevisions.set(slotIndex, this.revision);
    }

    this.currentState = { ...updated, revision: this.revision };
    return { changed: true, state: this.currentState, revision: this.revision };
  }

  public acceptDesktopSnapshot(incoming: PersistedState): {
    state: PersistedState;
    revision: number;
    reconciledStale: boolean;
  } {
    const incomingRev =
      typeof incoming.revision === 'number' && Number.isFinite(incoming.revision)
        ? Math.floor(incoming.revision)
        : 0;

    let mergedSettings = incoming.settings;
    let reconciledStale = false;

    if (incomingRev < this.revision) {
      const authSettings = this.currentState.settings;

      // Preserve any pane slots mutated by mobile remote after incomingRev
      let panesChanged = false;
      const nextPanes = mergedSettings.panes.map((incomingPane, idx) => {
        const slotRev = this.remoteSlotRevisions.get(idx) ?? 0;
        if (slotRev > incomingRev && authSettings.panes[idx]) {
          panesChanged = true;
          reconciledStale = true;
          return { ...authSettings.panes[idx], slotIndex: idx };
        }
        return incomingPane;
      });
      if (panesChanged) {
        mergedSettings = { ...mergedSettings, panes: nextPanes };
      }

      if (this.remoteCastTargetRevision > incomingRev) {
        reconciledStale = true;
        mergedSettings = {
          ...mergedSettings,
          castTargetSlotIndex: authSettings.castTargetSlotIndex,
        };
      }

      if (this.remoteDanmakuPrefsRevision > incomingRev) {
        reconciledStale = true;
        mergedSettings = {
          ...mergedSettings,
          danmakuArea: authSettings.danmakuArea,
          danmakuOpacity: authSettings.danmakuOpacity,
          danmakuFontSize: authSettings.danmakuFontSize,
          danmakuSpeed: authSettings.danmakuSpeed,
          danmakuMode: authSettings.danmakuMode,
          castDanmakuScale: authSettings.castDanmakuScale,
        };
      }
    }

    this.revision += 1;
    this.currentState = {
      ...incoming,
      settings: mergedSettings,
      revision: this.revision,
    };
    return {
      state: this.currentState,
      revision: this.revision,
      reconciledStale,
    };
  }
}
