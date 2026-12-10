/**
 * Pure settings logic for the recording feature.
 *
 * Renderer-safe: no Node builtins, so the settings panel can apply changes
 * without a round trip through the main process.
 */

export interface RecordSettingsSlice {
  recordDir?: string;
  recordQualityMode?: string;
  recordDiskWarnGb?: number;
}

export type RecordSettingKey = 'recordDir' | 'recordQualityMode' | 'recordDiskWarnGb';

export const RECORD_QUALITY_FOLLOW = 'follow';

export const RECORD_SETTING_DEFAULTS: Required<
  Pick<RecordSettingsSlice, 'recordQualityMode' | 'recordDiskWarnGb'>
> & { recordDir: undefined } = {
  recordDir: undefined,
  recordQualityMode: RECORD_QUALITY_FOLLOW,
  recordDiskWarnGb: 20,
};

/** Minimum accepted disk threshold, in gigabytes. */
export const MIN_DISK_WARN_GB = 1;

/**
 * Applies one recording setting change and returns a new settings object.
 * Generic over `T` so callers keep their full settings type (e.g. AppSettings)
 * instead of being narrowed to the recording slice.
 */
export function applyRecordSetting<T extends RecordSettingsSlice>(
  settings: T,
  change: { key: string; value: unknown }
): T {
  const next: RecordSettingsSlice = { ...settings };

  switch (change.key) {
    case 'recordDir': {
      const trimmed = String(change.value ?? '').trim();
      // An empty value means "use the default Videos folder again".
      next.recordDir = trimmed || undefined;
      return next as T;
    }
    case 'recordQualityMode': {
      const trimmed = String(change.value ?? '').trim();
      next.recordQualityMode = trimmed || RECORD_QUALITY_FOLLOW;
      return next as T;
    }
    case 'recordDiskWarnGb': {
      const parsed = Number(change.value);
      next.recordDiskWarnGb =
        Number.isFinite(parsed) && parsed >= MIN_DISK_WARN_GB
          ? parsed
          : RECORD_SETTING_DEFAULTS.recordDiskWarnGb;
      return next as T;
    }
    default:
      return next as T;
  }
}
