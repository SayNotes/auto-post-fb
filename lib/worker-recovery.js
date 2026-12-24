/**
 * Pure helpers for resilient worker-tab navigation, MV3 service-worker recovery,
 * and transient injection retry classification.
 */

/**
 * Extract a normalized comparison key for Facebook URLs so tab-load waiting
 * can tell whether a tab actually navigated to the intended group/post page.
 */
export function extractFacebookNavKey(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.toLowerCase().includes('facebook.com')) return '';
    const path = u.pathname.replace(/\/+$/, '').toLowerCase();
    const sorting = u.searchParams.get('sorting_setting') || '';
    const multi = u.searchParams.get('multi_permalinks') || '';
    return `${path}|${sorting.toLowerCase()}|${multi.toLowerCase()}`;
  } catch {
    return '';
  }
}

/**
 * Decide whether a tab's current URL satisfies navigation toward targetUrl.
 * Also accepts auth/checkpoint redirects so login detection isn't blocked waiting forever.
 */
export function isTabAtExpectedDestination(tabUrl, targetUrl) {
  if (!tabUrl) return false;
  try {
    const parsedTab = new URL(tabUrl);
    const path = parsedTab.pathname.toLowerCase();
    if (
      path.startsWith('/login') ||
      path.startsWith('/checkpoint') ||
      path.startsWith('/two_step_verification')
    ) {
      return true;
    }
  } catch {
    return false;
  }

  const targetKey = extractFacebookNavKey(targetUrl);
  const tabKey = extractFacebookNavKey(tabUrl);
  if (!targetKey || !tabKey) return false;
  if (tabKey === targetKey) return true;

  // Facebook may normalize group slug to numeric ID or append query/subpath like /groups/<id>
  try {
    const tPath = new URL(targetUrl).pathname.replace(/\/+$/, '').toLowerCase();
    const cPath = new URL(tabUrl).pathname.replace(/\/+$/, '').toLowerCase();
    // Compare whole path segments so /groups/1234 never matches /groups/123
    if (tPath && cPath) {
      if (cPath.startsWith(`${tPath}/`)) return true;
      if (/^\/groups\/[^/]+/.test(cPath) && tPath.startsWith(`${cPath}/`)) return true;
    }
  } catch {
    // Ignore
  }

  return false;
}

const NON_GROUP_PAGES = new Set(['feed', 'joins', 'discover', 'notifications', 'create', 'search']);

/** True for a page that belongs to one specific Facebook group. */
export function isGroupPageUrl(rawUrl) {
  const match = extractFacebookNavKey(rawUrl).match(/^\/groups\/([^/|]+)/);
  return Boolean(match && !NON_GROUP_PAGES.has(match[1]));
}

/**
 * Final check before posting: is the tab really on the target group?
 * A different group URL is accepted only when the tab finished loading and left its
 * previous page (Facebook may redirect a numeric group ID to its slug). A stuck
 * navigation still shows the previous group and must be rejected.
 * knownUrl is where this same group ended up earlier in the queue, so posting to one
 * group twice in a row (consecutive presets) is not mistaken for a stuck navigation.
 */
export function hasReachedTargetGroup({
  tabUrl,
  targetUrl,
  beforeUrl = '',
  knownUrl = '',
  isComplete = false,
}) {
  if (isTabAtExpectedDestination(tabUrl, targetUrl)) return true;
  if (knownUrl && isTabAtExpectedDestination(tabUrl, knownUrl)) return true;
  if (!isComplete || !isGroupPageUrl(tabUrl)) return false;
  return extractFacebookNavKey(tabUrl) !== extractFacebookNavKey(beforeUrl);
}

/**
 * Determine whether a chrome.scripting.executeScript error is likely transient
 * (e.g. Facebook SPA redirect/frame swap during heavy multi-window load) and safe to retry once.
 */
export function isTransientScriptError(errMsg) {
  const msg = String(errMsg || '').toLowerCase();
  if (!msg) return false;
  return (
    msg.includes('frame with id') ||
    msg.includes('frame was removed') ||
    msg.includes('cannot access contents') ||
    msg.includes('receiving end does not exist') ||
    msg.includes('message channel closed') ||
    msg.includes('script_not_loaded') ||
    msg.includes('empty_result')
  );
}

/**
 * Determine whether an error means the worker tab or window was closed/destroyed.
 */
export function isTabClosedError(errMsg) {
  const msg = String(errMsg || '').toLowerCase();
  if (!msg) return false;
  return (
    msg.includes('no tab with id') ||
    msg.includes('tab was closed') ||
    msg.includes('tab posting ditutup') ||
    msg.includes('tab browser ditutup') ||
    msg.includes('no window with id') ||
    msg.includes('window was closed')
  );
}

/**
 * Plan how an MV3 service worker should recover an active job after waking up
 * (e.g. Side Panel closed -> SW killed -> alarm or startup woke SW back up).
 *
 * Returns one of:
 * - { action: 'none' }
 * - { action: 'resume_delay_now' }
 * - { action: 'rearm_delay', remainingMs }
 * - { action: 'retry_current', reason }
 * - { action: 'mark_unconfirmed_and_continue', reason }
 * - { action: 'continue_running' }
 */
export function planJobRecovery(job, { isProcessingStep = false, hasDelayTimer = false, now = Date.now() } = {}) {
  if (!job || !Array.isArray(job.queue) || job.queue.length === 0) {
    return { action: 'none' };
  }

  if (job.status === 'waiting_delay') {
    const nextRunAt = Number(job.nextRunAt || 0);
    if (!nextRunAt || nextRunAt <= now) {
      return { action: 'resume_delay_now' };
    }
    if (!hasDelayTimer) {
      return { action: 'rearm_delay', remainingMs: Math.max(500, nextRunAt - now) };
    }
    return { action: 'none' };
  }

  if (job.status === 'running' && !isProcessingStep) {
    const idx = Number(job.currentIndex || 0);
    const curr = job.queue[idx];
    if (!curr) {
      return { action: 'continue_running' };
    }

    if (curr.status === 'posting') {
      // If SW died before executing fb-poster.js (only navigating/hydrating), retrying is 100% safe
      if (curr.stepPhase === 'navigating') {
        return {
          action: 'retry_current',
          reason: 'Service Worker Chrome sempat tidur saat membuka halaman; mengulang grup ini otomatis.',
        };
      }
      // If SW died mid-execution, mark unconfirmed so we never risk double-posting, and continue queue!
      return {
        action: 'mark_unconfirmed_and_continue',
        reason: 'Service Worker Chrome sempat berhenti saat proses posting berjalan. Klik "Cek" untuk memastikan.',
      };
    }

    return { action: 'continue_running' };
  }

  return { action: 'none' };
}
