/**
 * Shared settings defaults and account-safety helpers (delay, daily limit, group cooldown).
 */

export const SETTINGS_VERSION = 2;
export const GROUP_COOLDOWN_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_KEEP_DAYS = 30;

export const DEFAULT_SETTINGS = {
  settingsVersion: SETTINGS_VERSION,
  minDelaySec: 120,
  maxDelaySec: 300,
  dailyLimit: 20, // 0 = no limit
  dryRun: false,
  dedicatedWindow: true,
  autoCloseTab: false,
  pauseOnError: false,
};

export function normalizeDailyLimit(value) {
  const n = Math.floor(Number(value));
  if (value === null || value === undefined || value === '' || !Number.isFinite(n) || n < 0) {
    return DEFAULT_SETTINGS.dailyLimit;
  }
  return Math.min(n, 500);
}

/**
 * Fill missing settings. Settings saved before version 2 that still use the old
 * default delay (20-45s) move to the new default; customized delays are kept.
 */
export function migrateSettings(stored) {
  const src = stored && typeof stored === 'object' ? stored : {};
  const merged = { ...DEFAULT_SETTINGS, ...src };
  const isOld = !(Number(src.settingsVersion) >= SETTINGS_VERSION);
  if (isOld && Number(src.minDelaySec) === 20 && Number(src.maxDelaySec) === 45) {
    merged.minDelaySec = DEFAULT_SETTINGS.minDelaySec;
    merged.maxDelaySec = DEFAULT_SETTINGS.maxDelaySec;
  }
  merged.dailyLimit = normalizeDailyLimit(merged.dailyLimit);
  merged.settingsVersion = SETTINGS_VERSION;
  return merged;
}

/** Dry runs never submit anything, so they do not need the long safety delay. */
export function getEffectiveDelays(settings = {}) {
  if (settings.dryRun) return { minDelaySec: 5, maxDelaySec: 10 };
  const minDelaySec = Math.max(3, Number(settings.minDelaySec) || DEFAULT_SETTINGS.minDelaySec);
  const maxDelaySec = Math.max(minDelaySec, Number(settings.maxDelaySec) || minDelaySec);
  return { minDelaySec, maxDelaySec };
}

export function countPostsToday(history, now = Date.now()) {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return (history || []).filter((h) => Number(h?.t) >= midnight.getTime()).length;
}

export function appendPostHistory(history, entry, now = Date.now()) {
  return [...(history || []), entry].filter((h) => Number(h?.t) >= now - HISTORY_KEEP_DAYS * DAY_MS);
}

/** Groups that already received a post within the cooldown window. */
export function findRecentlyPostedGroups(groups, now = Date.now(), days = GROUP_COOLDOWN_DAYS) {
  return (groups || []).filter((g) => g?.lastPostedAt && now - g.lastPostedAt < days * DAY_MS);
}
