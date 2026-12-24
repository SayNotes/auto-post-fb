import { spin } from './lib/spintax.js';
import { getAllImages, getCampaignImages, getJobMedia, replaceJobMedia } from './lib/media-db.js';
import { normalizeGroupUrl, normalizePostUrl, fallbackGroupName } from './lib/url-utils.js';
import {
  extractFacebookNavKey,
  hasReachedTargetGroup,
  isGroupPageUrl,
  isTabAtExpectedDestination,
  isTransientScriptError,
  isTabClosedError,
  planJobRecovery,
} from './lib/worker-recovery.js';
import {
  DEFAULT_SETTINGS,
  appendPostHistory,
  countPostsToday,
  getEffectiveDelays,
  migrateSettings,
} from './lib/safety.js';

const ALARM_NEXT_STEP = 'fb_autopost_next_step';
const ALARM_WATCHDOG = 'fb_autopost_watchdog';
const DONE_STATUSES = ['posted', 'pending_approval', 'dry_run', 'skipped', 'failed', 'unconfirmed'];
const ACTIVE_JOB_STATUSES = ['running', 'waiting_delay', 'paused'];
const AUTH_CODES = ['CHECKPOINT', 'NOT_LOGGED_IN', 'RATE_LIMITED'];

let delayTimer = null;
let isProcessingStep = false;
let isRecovering = false;
const connectedPanels = new Set();
// Runs that were allowed to click Post: these must never be retried automatically
const submittedRuns = new Set();

function makeEmptyJob() {
  return {
    id: null,
    status: 'idle', // idle | running | waiting_delay | paused | completed | stopped
    queue: [],
    presets: [],
    currentIndex: 0,
    workerTabId: null,
    workerWindowId: null,
    startedAt: null,
    finishedAt: null,
    nextRunAt: null,
    resumeNotBefore: null,
    pauseReason: null,
    templateText: '',
    firstCommentText: '',
    imageCount: 0,
    dryRun: false,
    settings: { ...DEFAULT_SETTINGS },
  };
}

// Open Side Panel when clicking the extension toolbar icon
chrome.runtime.onInstalled.addListener(async () => {
  try {
    if (chrome.sidePanel?.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch (err) {
    console.warn('setPanelBehavior failed:', err);
  }

  const stored = await chrome.storage.local.get([
    'settings',
    'job',
    'groups',
    'groupProfiles',
    'campaigns',
    'templates',
    'logs',
  ]);
  const initData = { settings: migrateSettings(stored.settings) };
  if (!stored.job) initData.job = makeEmptyJob();
  if (!stored.groups) initData.groups = [];
  if (!stored.groupProfiles) initData.groupProfiles = [];
  if (!stored.campaigns) initData.campaigns = [];
  if (!stored.templates) initData.templates = [];
  if (!stored.logs) initData.logs = [];
  await chrome.storage.local.set(initData);
});

chrome.runtime.onStartup.addListener(async () => {
  try {
    if (chrome.sidePanel?.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch {
    // Ignore on older browsers
  }
  recoverInterruptedJob('startup').catch(() => {});
});

// Keepalive port from Side Panel
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'panel-keepalive') {
    connectedPanels.add(port);
    port.onDisconnect.addListener(() => {
      connectedPanels.delete(port);
    });
    // Also recover if SW slept while panel was closed
    recoverInterruptedJob('panel_connect').catch(() => {});
  }
});

// Backup alarm & watchdog listener so MV3 worker sleep / closing Side Panel never freezes the queue
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NEXT_STEP || alarm.name === ALARM_WATCHDOG) {
    await recoverInterruptedJob(alarm.name);
  }
});

async function startWatchdogAlarm() {
  try {
    await chrome.alarms.create(ALARM_WATCHDOG, { periodInMinutes: 0.5 });
  } catch {
    // Fallback for older Chrome versions requiring >= 1 minute
    await chrome.alarms.create(ALARM_WATCHDOG, { periodInMinutes: 1 }).catch(() => {});
  }
}

function stopWatchdogAlarm() {
  chrome.alarms.clear(ALARM_WATCHDOG).catch(() => {});
}

// ==========================================
// STATE: every read-modify-write goes through one lock, always on fresh data
// ==========================================
let stateLock = Promise.resolve();
function withStateLock(fn) {
  const run = stateLock.then(fn, fn);
  stateLock = run.catch(() => {});
  return run;
}

async function getJob() {
  const { job } = await chrome.storage.local.get('job');
  return job || makeEmptyJob();
}

/**
 * Change the stored job atomically. Return false from fn to leave it untouched
 * (mutateJob then resolves to null). Do not call other locked helpers inside fn.
 */
function mutateJob(fn) {
  return withStateLock(async () => {
    const job = await getJob();
    if ((await fn(job)) === false) return null;
    await chrome.storage.local.set({ job });
    broadcastState({ type: 'JOB_UPDATED', job });
    return job;
  });
}

/** The queue item of this run, or null if the queue moved on, paused, stopped, or was replaced. */
function getLiveItem(job, run) {
  if (job.id !== run.jobId || job.status !== 'running' || job.currentIndex !== run.index) return null;
  const item = job.queue[run.index];
  return item?.status === 'posting' && item.runId === run.runId ? item : null;
}

function mutateLiveItem(run, fn) {
  return mutateJob((job) => {
    const item = getLiveItem(job, run);
    if (!item) return false;
    return fn(item, job);
  });
}

function addLog(level, text, meta = null) {
  return withStateLock(async () => {
    const { logs = [] } = await chrome.storage.local.get('logs');
    const entry = {
      id: crypto.randomUUID(),
      time: Date.now(),
      level,
      text,
      ...(meta ? { meta } : {}),
    };
    const updated = [entry, ...logs].slice(0, 150);
    await chrome.storage.local.set({ logs: updated });
    broadcastState({ type: 'LOGS_UPDATED', logs: updated });
  });
}

function broadcastState(payload) {
  for (const port of connectedPanels) {
    try {
      port.postMessage(payload);
    } catch {
      connectedPanels.delete(port);
    }
  }
}

function notifyUser(title, message) {
  try {
    chrome.notifications
      ?.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title,
        message,
      })
      ?.catch?.(() => {});
  } catch {
    // Notifications are optional
  }
}

// ==========================================
// TIMERS & RECOVERY
// ==========================================
function clearPendingTimers(stopWatchdog = false) {
  if (delayTimer) {
    clearTimeout(delayTimer);
    delayTimer = null;
  }
  chrome.alarms.clear(ALARM_NEXT_STEP).catch(() => {});
  if (stopWatchdog) {
    stopWatchdogAlarm();
  }
}

function armDelayTimer(nextRunAt) {
  clearPendingTimers(false);
  chrome.alarms.create(ALARM_NEXT_STEP, { when: nextRunAt }).catch(() => {});
  delayTimer = setTimeout(async () => {
    delayTimer = null;
    chrome.alarms.clear(ALARM_NEXT_STEP).catch(() => {});
    const resumed = await mutateJob((job) => {
      if (job.status !== 'waiting_delay' || job.nextRunAt !== nextRunAt) return false;
      job.status = 'running';
      job.nextRunAt = null;
    });
    if (resumed) processNextGroup();
  }, Math.max(500, nextRunAt - Date.now()));
}

async function recoverInterruptedJob(source = 'watchdog') {
  if (isRecovering) return;
  isRecovering = true;
  try {
    let plan = { action: 'none' };
    let markedItem = null;
    await mutateJob((job) => {
      plan = planJobRecovery(job, {
        isProcessingStep,
        hasDelayTimer: Boolean(delayTimer),
        now: Date.now(),
      });
      const curr = job.queue?.[job.currentIndex];

      if (plan.action === 'resume_delay_now') {
        job.status = 'running';
        job.nextRunAt = null;
      } else if (plan.action === 'retry_current') {
        curr.status = 'pending';
        curr.stepPhase = null;
        curr.message = 'Melanjutkan ulang setelah pemulihan ekstensi...';
      } else if (plan.action === 'mark_unconfirmed_and_continue') {
        curr.status = 'unconfirmed';
        curr.stepPhase = null;
        curr.message = plan.reason;
        curr.postedAt = Date.now();
        job.currentIndex++;
        markedItem = { ...curr };
      } else {
        return false;
      }
    });

    const job = await getJob();
    if (plan.action === 'none') {
      if (!['running', 'waiting_delay'].includes(job.status)) stopWatchdogAlarm();
      return;
    }

    await startWatchdogAlarm();
    if (plan.action === 'rearm_delay') {
      armDelayTimer(job.nextRunAt || Date.now() + plan.remainingMs);
      return;
    }
    if (markedItem) {
      await reportItemResult(markedItem, {
        status: 'unconfirmed',
        level: 'warn',
        logText: `Perlu dicek di "${markedItem.name}": ${plan.reason}`,
        errorMsg: plan.reason,
      });
      await proceedOrFinish(job.id);
      return;
    }
    if (plan.action === 'retry_current') {
      await addLog('info', `Pemulihan otomatis (${source}): ${plan.reason}`);
    }
    processNextGroup();
  } finally {
    isRecovering = false;
  }
}

/** Continue whatever the stored job says should happen next (after resume or skip). */
async function driveJob() {
  const job = await getJob();
  if (job.status === 'waiting_delay') {
    await startWatchdogAlarm();
    armDelayTimer(job.nextRunAt || Date.now());
  } else if (job.status === 'running') {
    await startWatchdogAlarm();
    if (job.queue[job.currentIndex]?.status === 'posting') {
      // Left over from a worker restart; recovery decides whether a retry is safe
      await recoverInterruptedJob('resume');
    } else {
      processNextGroup();
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  const lo = Math.max(3, Math.min(min, max));
  const hi = Math.max(lo, max);
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

function pickDelayMs(settings) {
  const { minDelaySec, maxDelaySec } = getEffectiveDelays(settings);
  return randomInt(minDelaySec, maxDelaySec) * 1000;
}

// Only used for freshly opened tabs, so any group page is the (possibly redirected) target
function isFreshTabReady(url, targetUrl) {
  return !targetUrl || isTabAtExpectedDestination(url, targetUrl) || isGroupPageUrl(url);
}

async function waitForTabComplete(tabId, timeoutMs = 35000, targetUrl = '') {
  const existing = await chrome.tabs.get(tabId).catch(() => null);
  if (!existing) throw new Error('Tab browser ditutup sebelum selesai memuat.');
  if (
    existing.status === 'complete' &&
    existing.url &&
    existing.url.includes('facebook.com') &&
    isFreshTabReady(existing.url, targetUrl)
  ) {
    return existing;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poller);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      fn(val);
    };

    const timer = setTimeout(() => finish(resolve, null), timeoutMs);

    function onUpdated(updatedTabId, info, tab) {
      if (updatedTabId === tabId && info.status === 'complete') {
        if (isFreshTabReady(tab?.url || '', targetUrl)) {
          finish(resolve, tab);
        }
      }
    }

    function onRemoved(removedTabId) {
      if (removedTabId === tabId) {
        finish(reject, new Error('Tab posting ditutup secara manual.'));
      }
    }

    const poller = setInterval(async () => {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t) {
        finish(reject, new Error('Tab posting ditutup secara manual.'));
        return;
      }
      if (t.status === 'complete' && isFreshTabReady(t.url || '', targetUrl)) {
        finish(resolve, t);
      }
    }, 1000);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
}

async function protectWorkerTab(tabId) {
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch {
    // Ignore if browser does not support autoDiscardable
  }
}

async function ensureWindowNotMinimized(windowId, { focus = false } = {}) {
  if (!windowId) return false;
  const win = await chrome.windows.get(windowId).catch(() => null);
  if (!win) return false;

  if (win.state === 'minimized') {
    await chrome.windows.update(windowId, { state: 'normal', focused: focus }).catch(() => {});
    await sleep(300);
  } else if (focus && !win.focused) {
    await chrome.windows.update(windowId, { focused: true }).catch(() => {});
  }
  return true;
}

async function findBestNormalWindowId() {
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  if (!wins || wins.length === 0) return null;
  const focusedVisible = wins.find((w) => w.focused && w.state !== 'minimized');
  if (focusedVisible) return focusedVisible.id;
  const anyVisible = wins.find((w) => w.state !== 'minimized');
  if (anyVisible) return anyVisible.id;
  return wins[0].id;
}

async function navigateTabAndWaitComplete(tabId, url, timeoutMs = 40000) {
  const beforeTab = await chrome.tabs.get(tabId).catch(() => null);
  if (!beforeTab) throw new Error('Tab posting ditutup secara manual.');

  const beforeKey = extractFacebookNavKey(beforeTab.url || '');
  const targetKey = extractFacebookNavKey(url);
  const navigatingToDifferentKey = Boolean(beforeKey && targetKey && beforeKey !== targetKey);

  return new Promise((resolve, reject) => {
    let settled = false;
    let sawLoading = false;
    const startedAt = Date.now();

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poller);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      fn(val);
    };

    const timer = setTimeout(() => finish(resolve, null), timeoutMs);

    function shouldAcceptComplete(tab) {
      if (!tab || tab.status !== 'complete') return false;
      const elapsed = Date.now() - startedAt;
      const atDest = isTabAtExpectedDestination(tab.url || '', url);
      if (sawLoading && (atDest || elapsed > 2500)) return true;
      if (!navigatingToDifferentKey && atDest && elapsed > 1200) return true;
      if (atDest && elapsed > 2000) return true;
      return false;
    }

    function onUpdated(updatedTabId, info, tab) {
      if (updatedTabId !== tabId) return;
      if (info.status === 'loading') {
        sawLoading = true;
        return;
      }
      if (info.status === 'complete' && shouldAcceptComplete(tab)) {
        finish(resolve, tab);
      }
    }

    function onRemoved(removedTabId) {
      if (removedTabId === tabId) {
        finish(reject, new Error('Tab posting ditutup secara manual.'));
      }
    }

    const poller = setInterval(async () => {
      const current = await chrome.tabs.get(tabId).catch(() => null);
      if (!current) {
        finish(reject, new Error('Tab posting ditutup secara manual.'));
        return;
      }
      if (current.status === 'loading') {
        sawLoading = true;
        return;
      }
      if (shouldAcceptComplete(current)) {
        finish(resolve, current);
      }
    }, 900);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs
      .update(tabId, { url, active: true, autoDiscardable: false })
      .catch((err) => finish(reject, err));
  });
}

async function openOrReuseWorkerTabAndLoad(job, url, timeoutMs = 40000) {
  const useDedicated = job.settings?.dedicatedWindow !== false;

  // 1. Reuse existing worker tab if still open
  if (job.workerTabId) {
    const existingTab = await chrome.tabs.get(job.workerTabId).catch(() => null);
    if (existingTab) {
      await ensureWindowNotMinimized(existingTab.windowId, { focus: false });
      await navigateTabAndWaitComplete(existingTab.id, url, timeoutMs);
      return {
        tabId: existingTab.id,
        windowId: existingTab.windowId,
        beforeUrl: existingTab.url || '',
      };
    }
  }

  // 2. Dedicated worker window mode: reuse workerWindowId if alive, else create a clean dedicated window
  if (useDedicated) {
    if (job.workerWindowId) {
      const existingWin = await chrome.windows.get(job.workerWindowId).catch(() => null);
      if (existingWin && existingWin.type === 'normal') {
        await ensureWindowNotMinimized(existingWin.id, { focus: false });
        const createdTab = await chrome.tabs.create({
          windowId: existingWin.id,
          url,
          active: true,
        });
        await protectWorkerTab(createdTab.id);
        await waitForTabComplete(createdTab.id, timeoutMs, url);
        return { tabId: createdTab.id, windowId: existingWin.id };
      }
    }

    const createdWin = await chrome.windows.create({
      url,
      type: 'normal',
      width: 1040,
      height: 820,
      focused: true,
    });
    const createdTabId = createdWin?.tabs?.[0]?.id;
    if (!createdTabId) {
      throw new Error('Gagal membuat jendela khusus worker untuk posting.');
    }
    await protectWorkerTab(createdTabId);
    await waitForTabComplete(createdTabId, timeoutMs, url);
    return { tabId: createdTabId, windowId: createdWin.id };
  }

  // 3. Shared window mode: pick an existing normal window (avoiding popup/DevTools) or create one if none exist
  const targetWinId = await findBestNormalWindowId();
  if (targetWinId) {
    await ensureWindowNotMinimized(targetWinId, { focus: false });
    const createdTab = await chrome.tabs.create({
      windowId: targetWinId,
      url,
      active: true,
    });
    await protectWorkerTab(createdTab.id);
    await waitForTabComplete(createdTab.id, timeoutMs, url);
    return { tabId: createdTab.id, windowId: targetWinId };
  }

  const fallbackWin = await chrome.windows.create({
    url,
    type: 'normal',
    width: 1040,
    height: 820,
    focused: true,
  });
  const fallbackTabId = fallbackWin?.tabs?.[0]?.id;
  if (!fallbackTabId) {
    throw new Error('Tidak ada jendela Chrome yang tersedia untuk membuka Facebook.');
  }
  await protectWorkerTab(fallbackTabId);
  await waitForTabComplete(fallbackTabId, timeoutMs, url);
  return { tabId: fallbackTabId, windowId: fallbackWin.id };
}

async function tryFallbackFirstComment(tabId, { groupUrl, postUrl, text, firstComment }) {
  const cleanPostUrl = normalizePostUrl(postUrl);
  let targetUrl = cleanPostUrl;
  let isPermalinkPage = Boolean(cleanPostUrl);

  if (!targetUrl && groupUrl) {
    try {
      const parsed = new URL(groupUrl);
      parsed.searchParams.set('sorting_setting', 'CHRONOLOGICAL');
      targetUrl = parsed.toString();
      isPermalinkPage = false;
    } catch {
      return null;
    }
  }

  if (!targetUrl) return null;

  try {
    await navigateTabAndWaitComplete(tabId, targetUrl, 30000);
    await sleep(2400);

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/fb-poster.js'],
    });

    const execResults = await chrome.scripting.executeScript({
      target: { tabId },
      func: (payload) => {
        if (typeof window.__FB_AUTOPOST_COMMENT__ !== 'function') {
          return { ok: false, reason: 'Skrip komentar fallback tidak termuat.' };
        }
        return window.__FB_AUTOPOST_COMMENT__(payload);
      },
      args: [{ text, firstComment, isPermalinkPage, postUrl: cleanPostUrl || '' }],
    });

    return execResults?.[0]?.result || null;
  } catch (err) {
    return { ok: false, reason: err?.message || 'Fallback komentar gagal dijalankan.' };
  }
}

function updateStoredGroupStatus(groupId, status, errorMsg = null, extra = {}) {
  return withStateLock(async () => {
    const { groups = [] } = await chrome.storage.local.get('groups');
    const idx = groups.findIndex((g) => g.id === groupId);
    if (idx === -1) return;
    const prev = groups[idx];
    const isSent = status === 'posted' || status === 'pending_approval';
    groups[idx] = {
      ...prev,
      lastStatus: status,
      lastPostedAt: isSent ? Date.now() : prev.lastPostedAt,
      lastError: errorMsg,
      lastPostUrl:
        extra.postUrl !== undefined ? extra.postUrl : isSent ? prev.lastPostUrl || null : null,
      lastPreviewText:
        extra.previewText !== undefined ? extra.previewText : prev.lastPreviewText || '',
    };
    await chrome.storage.local.set({ groups });
    broadcastState({ type: 'GROUPS_UPDATED', groups });
  });
}

async function reportItemResult(item, { status, level, logText, errorMsg = null, postUrl = null }) {
  const previewText = item.previewText || '';
  await updateStoredGroupStatus(item.id, status, errorMsg, { postUrl, previewText });
  await addLog(level, logText, {
    groupId: item.id,
    groupName: item.name,
    url: item.url,
    postUrl,
    previewText,
    status,
  });
}

async function finishJob(jobId, finalStatus = 'completed') {
  let closingTabId = null;
  const job = await mutateJob((j) => {
    if (j.id !== jobId) return false;
    j.status = finalStatus;
    j.nextRunAt = null;
    j.resumeNotBefore = null;
    j.finishedAt = Date.now();
    // Keep the tab while a click on Post may still be uploading
    const stillSubmitting = isProcessingStep && j.queue.some((q) => q.stepPhase === 'submitting');
    if (j.settings?.autoCloseTab && !stillSubmitting) {
      closingTabId = j.workerTabId;
      j.workerTabId = null;
      j.workerWindowId = null;
    }
  });
  if (!job) return;
  clearPendingTimers(true);

  const count = (...statuses) => job.queue.filter((q) => statuses.includes(q.status)).length;
  const posted = count('posted', 'pending_approval', 'dry_run');
  const unconfirmed = count('unconfirmed');
  const failed = count('failed');
  const unconfirmedNote = unconfirmed > 0 ? `, Perlu Dicek: ${unconfirmed}` : '';

  if (finalStatus === 'completed') {
    const summary = `Berhasil: ${posted}${unconfirmedNote}, Gagal: ${failed} dari ${job.queue.length} postingan.`;
    await addLog('success', `Selesai! ${summary}`);
    notifyUser('Antrean selesai', summary);
  } else {
    await addLog('warn', `Proses dihentikan. Selesai: ${posted}${unconfirmedNote}, Gagal: ${failed}.`);
  }

  if (closingTabId) {
    chrome.tabs.remove(closingTabId).catch(() => {});
  }
}

/** After an item is settled: wait for the safety delay, or finish the queue. */
async function proceedOrFinish(jobId) {
  let isFinished = false;
  let delayMs = 0;
  const job = await mutateJob((j) => {
    if (j.id !== jobId || j.status !== 'running') return false;
    if (j.currentIndex >= j.queue.length) {
      isFinished = true;
      return false;
    }
    delayMs = pickDelayMs(j.settings);
    j.status = 'waiting_delay';
    j.nextRunAt = Date.now() + delayMs;
  });

  if (isFinished) {
    await finishJob(jobId, 'completed');
  } else if (job) {
    await startWatchdogAlarm();
    armDelayTimer(job.nextRunAt);
    await addLog('info', `Menunggu jeda aman ${Math.round(delayMs / 1000)} detik sebelum lanjut ke grup berikutnya...`);
  }
}

// ==========================================
// QUEUE STEP
// ==========================================
async function processNextGroup() {
  if (isProcessingStep) return;
  isProcessingStep = true;
  // Extension API calls keep the MV3 worker awake during a long upload
  const keepAwake = setInterval(() => chrome.storage.local.get('job').catch(() => {}), 20000);
  let stepFailed = false;
  try {
    await runNextStep();
  } catch (err) {
    stepFailed = true;
    console.error('Queue step failed:', err);
  } finally {
    clearInterval(keepAwake);
    isProcessingStep = false;
  }

  // The queue may have moved on (skip, or stop + new queue) while this step was busy.
  // After an unexpected error, leave it to the watchdog instead of looping.
  if (!stepFailed) {
    const job = await getJob();
    if (job.status === 'running' && job.queue[job.currentIndex]?.status === 'pending') {
      processNextGroup();
    }
  }
}

/** Reserve the next pending item. Returns null when there is nothing to run now. */
async function claimNextItem() {
  let run = null;
  let finishedJobId = null;
  let limitReason = null;

  const job = await mutateJob(async (j) => {
    if (j.status !== 'running') return false;
    if (!j.id) j.id = crypto.randomUUID(); // queue created by an older version

    while (j.currentIndex < j.queue.length && DONE_STATUSES.includes(j.queue[j.currentIndex].status)) {
      j.currentIndex++;
    }
    if (j.currentIndex >= j.queue.length) {
      finishedJobId = j.id;
      return;
    }

    const item = j.queue[j.currentIndex];
    if (item.status !== 'pending') return false;

    if (!j.dryRun) {
      const { settings, postHistory } = await chrome.storage.local.get(['settings', 'postHistory']);
      const { dailyLimit } = migrateSettings(settings);
      if (dailyLimit > 0 && countPostsToday(postHistory) >= dailyLimit) {
        limitReason = `Batas harian ${dailyLimit} postingan tercapai. Klik Lanjutkan besok, atau ubah/matikan batasnya di tab Atur.`;
        j.status = 'paused';
        j.pauseReason = limitReason;
        return;
      }
    }

    item.status = 'posting';
    item.stepPhase = 'navigating';
    item.runId = crypto.randomUUID();
    item.startedAt = Date.now();
    item.message = 'Membuka halaman grup...';
    j.pauseReason = null;
    run = { jobId: j.id, index: j.currentIndex, runId: item.runId, item: { ...item } };
  });

  if (finishedJobId) await finishJob(finishedJobId, 'completed');
  if (limitReason) {
    clearPendingTimers(true);
    await addLog('warn', limitReason);
    notifyUser('Antrean dijeda', limitReason);
  }
  return run ? { run, job } : null;
}

/** Put an interrupted, not-yet-submitted item back so it can run again after resume. */
async function releaseRun(run) {
  await mutateJob((job) => {
    const item = job.id === run.jobId ? job.queue[run.index] : null;
    if (item?.status !== 'posting' || item.runId !== run.runId) return false;
    item.status = 'pending';
    item.stepPhase = null;
    item.message = 'Menunggu dilanjutkan';
  });
}

async function openWorkerAtGroup(run, job) {
  let opened;
  try {
    opened = await openOrReuseWorkerTabAndLoad(job, run.item.url, 40000);
  } catch (err) {
    if (!isTabClosedError(err?.message)) throw err;
    // Worker tab/window was closed by the user mid-navigation: recreate it once
    await addLog('warn', `Tab/window worker sempat tertutup — membuka tab baru otomatis untuk "${run.item.name}"...`);
    opened = await openOrReuseWorkerTabAndLoad(
      { ...job, workerTabId: null, workerWindowId: null },
      run.item.url,
      40000
    );
  }

  await mutateJob((j) => {
    if (j.id !== run.jobId) return false;
    j.workerTabId = opened.tabId;
    j.workerWindowId = opened.windowId;
  });

  const tab = await chrome.tabs.get(opened.tabId).catch(() => null);
  const reached = hasReachedTargetGroup({
    tabUrl: tab?.url || '',
    targetUrl: run.item.url,
    beforeUrl: opened.beforeUrl,
    knownUrl: job.resolvedUrls?.[run.item.url],
    isComplete: tab?.status === 'complete',
  });
  if (!reached) {
    throw new Error('Halaman grup tidak berhasil dimuat, jadi posting dibatalkan agar tidak salah grup.');
  }
  if (isGroupPageUrl(tab.url)) {
    await mutateJob((j) => {
      if (j.id !== run.jobId) return false;
      j.resolvedUrls = { ...j.resolvedUrls, [run.item.url]: tab.url };
    });
  }
  return opened;
}

async function runNextStep() {
  const claimed = await claimNextItem();
  if (!claimed) return;
  const { run, job } = claimed;
  const preset = job.presets?.[run.item.presetIndex || 0] || {
    templateText: job.templateText,
    firstCommentText: job.firstCommentText,
  };

  await startWatchdogAlarm();
  await addLog('info', `[${run.index + 1}/${job.queue.length}] Membuka grup "${run.item.name}"...`);

  // 1. Open the group page
  let worker;
  try {
    worker = await openWorkerAtGroup(run, job);
  } catch (err) {
    await settleRun(run, {
      ok: false,
      code: 'NAVIGATION_FAILED',
      message: err?.message || 'Gagal membuka halaman grup.',
    });
    return;
  }
  if (!getLiveItem(await getJob(), run)) return releaseRun(run);

  // Give Facebook SPA a brief moment to hydrate DOM
  await sleep(2600);
  await ensureWindowNotMinimized(worker.windowId, { focus: false });

  // 2. Prepare content from the snapshot taken when the queue started
  const text = spin(preset.templateText || '', { groupName: run.item.name });
  const firstComment = preset.firstCommentText
    ? spin(preset.firstCommentText, { groupName: run.item.name })
    : '';
  const images = preset.mediaKey ? await getJobMedia(preset.mediaKey) : await getAllImages();
  if (!images || (preset.mediaKey && images.length !== preset.imageCount)) {
    await settleRun(run, {
      ok: false,
      code: 'MEDIA_MISSING',
      message: 'Foto untuk antrean ini tidak lengkap, jadi posting dibatalkan.',
    });
    return;
  }

  run.item.previewText = text;
  const live = await mutateLiveItem(run, (item, j) => {
    item.previewText = text;
    item.stepPhase = 'executing';
    item.message = j.dryRun
      ? 'Mengisi form (Mode Uji Coba)...'
      : firstComment
      ? 'Mengisi teks, media & menyiapkan komentar pertama...'
      : 'Mengisi teks & mengunggah media...';
  });
  if (!live) return releaseRun(run);

  // 3. Fill the composer and post
  const result = await executePoster(run, worker.tabId, {
    text,
    firstComment,
    images: images.map(({ name, type, dataUrl }) => ({ name, type, dataUrl })),
    dryRun: Boolean(job.dryRun),
  });

  if (result.code === 'SUBMIT_DENIED' && !getLiveItem(await getJob(), run)) {
    return releaseRun(run);
  }

  // 4. Post is up but the comment is not: look for the post on its own page or the newest feed
  if (
    result.ok &&
    result.status === 'posted' &&
    result.commentStatus === 'failed' &&
    result.commentFailCode === 'POST_NOT_FOUND' &&
    firstComment &&
    (await mutateLiveItem(run, (item) => {
      item.message = 'Mencari postingan di feed terbaru untuk memasang komentar pertama...';
    }))
  ) {
    const fallback = await tryFallbackFirstComment(worker.tabId, {
      groupUrl: run.item.url,
      postUrl: result.postUrl,
      text,
      firstComment,
    });
    result.postUrl = fallback?.postUrl || result.postUrl || null;
    if (fallback?.ok) {
      result.commentStatus = 'commented';
      result.message = 'Postingan berhasil diterbitkan + komentar pertama ditambahkan.';
    } else if (fallback?.reason) {
      result.commentReason = fallback.reason;
      result.message = `Postingan terbit, tetapi komentar pertama gagal: ${fallback.reason}`;
    }
  }

  await settleRun(run, result);
}

async function injectPoster(tabId, payload) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content/fb-poster.js'] });
  const execResults = await chrome.scripting.executeScript({
    target: { tabId },
    func: (data) => {
      if (typeof window.__FB_AUTOPOST_RUN__ !== 'function') {
        return {
          ok: false,
          code: 'SCRIPT_NOT_LOADED',
          message: 'Skrip otomatisasi tidak termuat di halaman Facebook.',
        };
      }
      return window.__FB_AUTOPOST_RUN__(data);
    },
    args: [payload],
  });
  return (
    execResults?.[0]?.result || {
      ok: false,
      code: 'EMPTY_RESULT',
      message: 'Tidak ada respons dari halaman Facebook.',
    }
  );
}

/** Run the page script, retrying once only while the Post button was certainly not clicked. */
async function executePoster(run, tabId, content) {
  for (let attempt = 0; ; attempt++) {
    let result;
    try {
      result = await injectPoster(tabId, {
        ...content,
        jobId: run.jobId,
        index: run.index,
        runId: run.runId,
      });
    } catch (err) {
      const message = err?.message || 'Gagal menjalankan skrip pada tab Facebook.';
      result = {
        ok: false,
        code: isTabClosedError(message) ? 'TAB_CLOSED' : 'EXECUTION_ERROR',
        message,
      };
    }

    const isHidden = result.code === 'TAB_HIDDEN';
    const canRetry =
      !result.ok &&
      attempt === 0 &&
      !submittedRuns.has(run.runId) &&
      (isHidden || isTransientScriptError(result.code) || isTransientScriptError(result.message));
    if (!canRetry) return result;

    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return { ok: false, code: 'TAB_CLOSED', message: 'Tab posting ditutup secara manual.' };
    if (isHidden) {
      await ensureWindowNotMinimized(tab.windowId, { focus: true });
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    }
    await sleep(2200);

    // A new run id revokes the first attempt, in case its script is still alive
    const nextRunId = crypto.randomUUID();
    const renewed =
      !submittedRuns.has(run.runId) &&
      (await mutateLiveItem(run, (item) => {
        if (item.stepPhase === 'submitting') return false;
        item.runId = nextRunId;
      }));
    if (!renewed) return result;
    run.runId = nextRunId;
  }
}

/** Last gate before the page script clicks Post. */
async function confirmSubmit({ jobId, index, runId }) {
  const granted = await mutateLiveItem({ jobId, index, runId }, async (item, job) => {
    if (job.dryRun || item.stepPhase !== 'executing') return false;
    item.stepPhase = 'submitting';
    const { postHistory } = await chrome.storage.local.get('postHistory');
    await chrome.storage.local.set({
      postHistory: appendPostHistory(postHistory, { t: Date.now(), groupId: item.id }),
    });
    submittedRuns.add(runId);
  });
  return Boolean(granted);
}

/** Record the outcome on the item that was actually processed, then move the queue on. */
async function settleRun(run, result) {
  const wasSubmitted = submittedRuns.delete(run.runId);
  const isAuthIssue = !result.ok && AUTH_CODES.includes(result.code);
  let status;
  let message = result.message || '';

  if (result.ok) {
    status = result.status || 'posted';
    message = message || 'Berhasil diposting.';
  } else if (result.status === 'unconfirmed' || (wasSubmitted && result.code !== 'FB_POST_ERROR')) {
    status = 'unconfirmed';
    if (result.status !== 'unconfirmed') {
      message = `Tombol Posting sudah diklik, tetapi hasilnya belum pasti (${message}). Klik "Cek" untuk memastikan.`;
    }
  } else if (isAuthIssue) {
    status = 'pending';
  } else {
    status = 'failed';
    message = message || 'Gagal memposting ke grup ini.';
  }

  const postUrl = result.ok ? normalizePostUrl(result.postUrl) || result.postUrl || null : null;
  let pauseReason = null;
  let isIgnored = false;
  let total = 0;

  await mutateJob((job) => {
    if (job.id !== run.jobId) return false; // queue was replaced; still reported below
    const item = job.queue[run.index];
    if (!item || item.runId !== run.runId) return false;
    if (item.status === 'skipped' && !wasSubmitted) {
      isIgnored = true;
      return false;
    }
    total = job.queue.length;

    item.status = status;
    item.stepPhase = null;
    item.message = message;
    item.postUrl = postUrl;
    item.durationMs = Math.max(0, Date.now() - run.item.startedAt);
    if (result.ok || status === 'unconfirmed') item.postedAt = Date.now();
    if (status !== 'pending' && job.currentIndex === run.index) job.currentIndex++;

    if (result.code === 'TAB_CLOSED') {
      job.workerTabId = null;
    }

    if (isAuthIssue) pauseReason = result.message;
    else if (job.settings?.pauseOnError && ['failed', 'unconfirmed'].includes(status)) {
      pauseReason = `Dijeda karena "${item.name}": ${message}`;
    }
    if (pauseReason && job.status === 'running') {
      job.status = 'paused';
      job.pauseReason = pauseReason;
    } else {
      pauseReason = null;
    }
    if (job.status === 'paused' && wasSubmitted) {
      job.resumeNotBefore = Date.now() + pickDelayMs(job.settings);
    }
  });
  if (isIgnored) return;

  const { name } = run.item;
  if (status === 'pending') {
    await addLog('warn', `Belum diposting di "${name}": ${message}`);
  } else {
    const position = total ? `[${run.index + 1}/${total}] ` : '';
    const label = {
      dry_run: 'Uji coba sukses (form terisi, tidak dikirim).',
      pending_approval: 'Terkirim (menunggu persetujuan admin).',
    }[status];
    const isCommentFailed = result.commentStatus === 'failed';
    await reportItemResult(run.item, {
      status,
      level: result.ok ? (isCommentFailed ? 'warn' : 'success') : status === 'failed' ? 'error' : 'warn',
      logText: result.ok
        ? `${position}"${name}" — ${label || message}`
        : `${status === 'failed' ? 'Gagal' : 'Perlu dicek'} di "${name}": ${message}`,
      errorMsg: result.ok ? null : message,
      postUrl,
    });
  }

  if (pauseReason) {
    clearPendingTimers(true);
    await addLog('warn', `Antrean dijeda otomatis: ${pauseReason}`);
    notifyUser('Antrean dijeda', pauseReason);
    return;
  }
  await proceedOrFinish(run.jobId);
}

// ==========================================
// USER COMMANDS
// ==========================================
async function startJob(msg) {
  const { groups = [], settings: storedSettings } = await chrome.storage.local.get(['groups', 'settings']);
  const current = await getJob();
  if (ACTIVE_JOB_STATUSES.includes(current.status)) {
    return { ok: false, message: 'Masih ada antrean aktif. Hentikan dulu sebelum memulai yang baru.' };
  }

  const groupById = new Map(groups.map((g) => [g.id, g]));
  const jobId = crypto.randomUUID();
  const presets = [];
  const media = [];
  const queue = [];

  for (const input of msg.presets || []) {
    const label = input.name ? ` pada preset "${input.name}"` : '';
    const targets = [...new Set(input.groupIds || [])].map((id) => groupById.get(id)).filter(Boolean);
    if (targets.length === 0) {
      return { ok: false, message: `Pilih minimal 1 grup Facebook${label} terlebih dahulu.` };
    }

    const images = input.campaignId
      ? await getCampaignImages(input.campaignId)
      : input.mediaKey
      ? await getJobMedia(input.mediaKey)
      : await getAllImages();
    if (!images) {
      return { ok: false, message: 'Foto antrean lama sudah tidak tersedia. Mulai antrean baru dari tab Tulis.' };
    }
    if (input.campaignId && input.imageCount > 0 && images.length === 0) {
      return { ok: false, message: `Foto${label} tidak ditemukan. Buka preset itu, unggah ulang fotonya, lalu klik Perbarui.` };
    }
    const templateText = String(input.templateText || '');
    if (!templateText.trim() && images.length === 0) {
      return { ok: false, message: `Isi teks postingan atau unggah minimal 1 gambar${label}.` };
    }

    const presetIndex = presets.length;
    const mediaKey = `${jobId}:${presetIndex}`;
    media.push({ key: mediaKey, images });
    presets.push({
      name: String(input.name || ''),
      templateText,
      firstCommentText: String(input.firstCommentText || ''),
      mediaKey,
      imageCount: images.length,
    });
    for (const g of targets) {
      queue.push({
        id: g.id,
        name: g.name,
        slug: g.slug,
        url: g.url,
        presetIndex,
        status: 'pending',
        stepPhase: null,
        runId: null,
        message: 'Menunggu antrean',
        previewText: '',
        postUrl: null,
        postedAt: null,
        startedAt: null,
        durationMs: null,
      });
    }
  }
  if (queue.length === 0) {
    return { ok: false, message: 'Pilih minimal 1 grup Facebook terlebih dahulu.' };
  }

  await replaceJobMedia(media);
  const settings = migrateSettings({ ...storedSettings, ...(msg.settings || {}) });
  clearPendingTimers(true);

  const job = await mutateJob((j) => {
    if (ACTIVE_JOB_STATUSES.includes(j.status)) return false;
    for (const key of Object.keys(j)) delete j[key];
    Object.assign(j, makeEmptyJob(), {
      id: jobId,
      status: 'running',
      queue,
      presets,
      startedAt: Date.now(),
      templateText: presets[0].templateText,
      firstCommentText: presets[0].firstCommentText,
      imageCount: Math.max(...presets.map((p) => p.imageCount)),
      dryRun: Boolean(settings.dryRun),
      settings: { ...settings, ...getEffectiveDelays(settings) },
    });
  });
  if (!job) return { ok: false, message: 'Masih ada antrean aktif.' };

  await startWatchdogAlarm();
  const presetNote = presets.length > 1 ? ` dari ${presets.length} preset` : '';
  await addLog('info', `Memulai ${job.dryRun ? '[UJI COBA] ' : ''}auto-post: ${queue.length} postingan${presetNote}.`);
  processNextGroup();
  return { ok: true, job };
}

async function pauseJob() {
  const job = await mutateJob((j) => {
    if (!['running', 'waiting_delay'].includes(j.status)) return false;
    j.resumeNotBefore = j.status === 'waiting_delay' ? j.nextRunAt : null;
    j.status = 'paused';
    j.nextRunAt = null;
    j.pauseReason = 'Dijeda secara manual oleh pengguna.';
  });
  if (job) {
    clearPendingTimers(true);
    await addLog('warn', 'Antrean posting dijeda oleh pengguna.');
  }
}

/** Leave the paused state without cutting the remaining safety delay short. */
function setResumed(job) {
  const notBefore = Number(job.resumeNotBefore || 0);
  if (notBefore > Date.now()) {
    job.status = 'waiting_delay';
    job.nextRunAt = notBefore;
  } else {
    job.status = 'running';
    job.nextRunAt = null;
  }
  job.resumeNotBefore = null;
  job.pauseReason = null;
}

async function resumeJob() {
  const job = await mutateJob((j) => {
    if (j.status !== 'paused') return false;
    setResumed(j);
  });
  if (job) {
    await addLog('info', 'Melanjutkan antrean posting...');
    await driveJob();
  }
}

/** Cancel an item; if Post was already clicked, the real result is recorded later. */
function cancelItem(item, message) {
  if (item.status === 'posting' && item.stepPhase === 'submitting') {
    item.status = 'unconfirmed';
    item.message = 'Tombol Posting sudah terlanjur diklik; menunggu hasilnya.';
  } else if (['pending', 'posting'].includes(item.status)) {
    item.status = 'skipped';
    item.stepPhase = null;
    item.message = message;
  }
}

/** Skip the current group, or every remaining group of the current preset. */
async function skipItems({ wholePreset = false } = {}) {
  let label = '';
  const job = await mutateJob((j) => {
    const curr = j.queue[j.currentIndex];
    if (!ACTIVE_JOB_STATUSES.includes(j.status) || !curr) return false;
    const presetIndex = curr.presetIndex || 0;
    label = wholePreset
      ? `Preset "${j.presets?.[presetIndex]?.name || presetIndex + 1}" dilewati, lanjut ke preset berikutnya.`
      : `Grup "${curr.name}" dilewati.`;
    do {
      cancelItem(j.queue[j.currentIndex], 'Dilewati manual');
      j.currentIndex++;
    } while (
      wholePreset &&
      j.currentIndex < j.queue.length &&
      (j.queue[j.currentIndex].presetIndex || 0) === presetIndex
    );
    if (j.status === 'paused') setResumed(j);
    if (j.currentIndex >= j.queue.length) {
      j.status = 'running'; // nothing left to wait for
      j.nextRunAt = null;
    }
  });
  if (job) {
    if (job.status === 'running') clearPendingTimers(false);
    await addLog('warn', label);
    await driveJob();
  }
}

async function stopJob() {
  let jobId = null;
  await mutateJob((j) => {
    if (!ACTIVE_JOB_STATUSES.includes(j.status)) return false;
    j.id = j.id || crypto.randomUUID();
    jobId = j.id;
    for (const item of j.queue) cancelItem(item, 'Dibatalkan');
    j.status = 'stopped';
  });
  if (jobId !== null) await finishJob(jobId, 'stopped');
}

async function scanMyFacebookGroups() {
  const targetUrl = 'https://www.facebook.com/groups/joins/';
  const tab = await chrome.tabs.create({ url: targetUrl, active: true });

  await waitForTabComplete(tab.id, 30000);
  await sleep(2500);

  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ['content/fb-scanner.js'],
  });

  const execResults = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      if (typeof window.__FB_AUTOPOST_SCAN_GROUPS__ !== 'function') {
        return { ok: false, message: 'Scanner gagal dimuat.' };
      }
      return window.__FB_AUTOPOST_SCAN_GROUPS__();
    },
  });

  const scanRes = execResults?.[0]?.result;
  if (!scanRes || !scanRes.ok) {
    return {
      ok: false,
      requiresLogin: Boolean(scanRes?.requiresLogin),
      message: scanRes?.message || 'Gagal memindai daftar grup Facebook.',
    };
  }

  let addedCount = 0;
  const groups = await withStateLock(async () => {
    const { groups = [] } = await chrome.storage.local.get('groups');
    const existingSlugs = new Set(groups.map((g) => g.slug.toLowerCase()));

    for (const found of scanRes.groups || []) {
      const norm = normalizeGroupUrl(found.url);
      if (!norm) continue;
      const key = norm.slug.toLowerCase();
      if (existingSlugs.has(key)) continue;
      existingSlugs.add(key);

      groups.push({
        id: crypto.randomUUID(),
        name: (found.name || '').trim() || fallbackGroupName(norm.slug),
        slug: norm.slug,
        url: norm.url,
        selected: false, // the user picks targets explicitly
        lastStatus: null,
        lastPostedAt: null,
        lastError: null,
      });
      addedCount++;
    }

    await chrome.storage.local.set({ groups });
    broadcastState({ type: 'GROUPS_UPDATED', groups });
    return groups;
  });
  await addLog('success', `Scan grup selesai: ditemukan ${scanRes.groups.length} grup, ${addedCount} grup baru ditambahkan.`);

  return {
    ok: true,
    totalFound: scanRes.groups.length,
    addedCount,
    groups,
  };
}

async function checkPostInFacebook(req = {}) {
  const {
    groupId = '',
    queueIndex = -1,
    logId = '',
    url = '',
    postUrl = '',
    previewText = '',
    groupName = 'Grup Facebook',
    status = '',
  } = req;

  const cleanDirectPostUrl = normalizePostUrl(postUrl);
  const isPendingLink =
    Boolean(postUrl) && /\/groups\/[^/]+\/(my_posted_content|pending_posts)/i.test(postUrl);

  // If we already have the exact post permalink (or pending content link), open it immediately
  if (cleanDirectPostUrl && status === 'posted') {
    await chrome.tabs.create({ url: cleanDirectPostUrl, active: true });
    return {
      ok: true,
      openedDirect: true,
      found: true,
      status: 'posted',
      postUrl: cleanDirectPostUrl,
      message: `Membuka postingan di "${groupName}".`,
    };
  }

  if (isPendingLink && status === 'pending_approval') {
    await chrome.tabs.create({ url: postUrl, active: true });
    return {
      ok: true,
      openedDirect: true,
      found: true,
      status: 'pending_approval',
      postUrl,
      message: `Membuka daftar postingan tertunda di "${groupName}".`,
    };
  }

  const targetUrl = cleanDirectPostUrl || url;
  if (!targetUrl) {
    return { ok: false, message: 'URL grup tidak tersedia untuk dicek.' };
  }

  const tab = await chrome.tabs.create({ url: targetUrl, active: true });
  try {
    await waitForTabComplete(tab.id, 30000);
    await sleep(2000);

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/fb-poster.js'],
    });

    const execResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (payload) => {
        if (typeof window.__FB_AUTOPOST_VERIFY__ !== 'function') {
          return { ok: false, message: 'Skrip verifikasi tidak termuat.' };
        }
        return window.__FB_AUTOPOST_VERIFY__(payload);
      },
      args: [{ text: previewText || '' }],
    });

    const verifyRes = execResults?.[0]?.result;
    if (!verifyRes || !verifyRes.ok) {
      return {
        ok: false,
        message: verifyRes?.message || 'Tab grup dibuka; silakan cek postingan secara manual.',
      };
    }

    if (verifyRes.found) {
      const foundPostUrl = normalizePostUrl(verifyRes.postUrl) || verifyRes.postUrl || null;
      const verifiedStatus = verifyRes.status || 'posted';

      // Update current job queue item if present
      await mutateJob((job) => {
        const queue = job.queue || [];
        const byIndex = Number.isInteger(queueIndex) ? queue[queueIndex] : null;
        const queueItem =
          byIndex && (!groupId || byIndex.id === groupId)
            ? byIndex
            : groupId
            ? queue.findLast((q) => q.id === groupId && !['pending', 'posting'].includes(q.status))
            : null;
        if (!queueItem || ['pending', 'posting'].includes(queueItem.status)) return false;
        queueItem.status = verifiedStatus;
        queueItem.postUrl = foundPostUrl || queueItem.postUrl || null;
        queueItem.message = verifyRes.message;
      });

      // Update stored group status
      if (groupId) {
        await updateStoredGroupStatus(groupId, verifiedStatus, null, {
          postUrl: foundPostUrl,
        });
      }

      // Update log entry meta if invoked from a log row
      if (logId) {
        await withStateLock(async () => {
          const { logs = [] } = await chrome.storage.local.get('logs');
          const entry = logs.find((l) => l.id === logId);
          if (!entry?.meta) return;
          entry.meta.status = verifiedStatus;
          entry.meta.postUrl = foundPostUrl || entry.meta.postUrl || null;
          await chrome.storage.local.set({ logs });
          broadcastState({ type: 'LOGS_UPDATED', logs });
        });
      }

      await addLog('success', `Cek "${groupName}": ${verifyRes.message}`, {
        groupId,
        groupName,
        url,
        postUrl: foundPostUrl,
        previewText,
        status: verifiedStatus,
      });

      return {
        ok: true,
        found: true,
        status: verifiedStatus,
        postUrl: foundPostUrl,
        message: verifyRes.message,
      };
    }

    // Not found in top feed; update unconfirmed message if applicable
    if (status === 'unconfirmed') {
      await mutateJob((job) => {
        const item = Number.isInteger(queueIndex) ? job.queue?.[queueIndex] : null;
        if (item?.status !== 'unconfirmed' || (groupId && item.id !== groupId)) return false;
        item.message = verifyRes.message;
      });
    }

    return {
      ok: true,
      found: false,
      status: 'not_found',
      postUrl: null,
      message: verifyRes.message,
    };
  } catch (err) {
    return {
      ok: false,
      message: err?.message || 'Tab grup dibuka, tetapi verifikasi otomatis gagal dijalankan.',
    };
  }
}

// Runtime message API for Side Panel
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    // Page scripts on Facebook may only ask for permission to submit
    const isFromWebPage = /^https?:/i.test(sender?.url || '');
    if (isFromWebPage !== (msg?.type === 'CONFIRM_SUBMIT')) {
      sendResponse({ ok: false, allow: false, message: 'Perintah tidak diizinkan.' });
      return;
    }

    switch (msg?.type) {
      case 'CONFIRM_SUBMIT': {
        sendResponse({ allow: await confirmSubmit(msg) });
        return;
      }

      case 'START_JOB': {
        sendResponse(await startJob(msg));
        return;
      }

      case 'PAUSE_JOB': {
        await pauseJob();
        sendResponse({ ok: true });
        return;
      }

      case 'RESUME_JOB': {
        await resumeJob();
        sendResponse({ ok: true });
        return;
      }

      case 'SKIP_CURRENT': {
        await skipItems();
        sendResponse({ ok: true });
        return;
      }

      case 'SKIP_PRESET': {
        await skipItems({ wholePreset: true });
        sendResponse({ ok: true });
        return;
      }

      case 'STOP_JOB': {
        await stopJob();
        sendResponse({ ok: true });
        return;
      }

      case 'SCAN_MY_GROUPS': {
        const res = await scanMyFacebookGroups();
        sendResponse(res);
        return;
      }

      case 'CHECK_POST': {
        const res = await checkPostInFacebook(msg);
        sendResponse(res);
        return;
      }

      case 'CLEAR_LOGS': {
        await withStateLock(() => chrome.storage.local.set({ logs: [] }));
        broadcastState({ type: 'LOGS_UPDATED', logs: [] });
        sendResponse({ ok: true });
        return;
      }

      case 'GET_STATE': {
        recoverInterruptedJob('get_state').catch(() => {});
        const state = await chrome.storage.local.get(['job', 'logs', 'groups', 'settings']);
        sendResponse({ ok: true, ...state });
        return;
      }

      default:
        sendResponse({ ok: false, message: 'Unknown command' });
    }
  })().catch((err) => {
    console.error('Background handler error:', err);
    sendResponse({ ok: false, message: err?.message || 'Internal error' });
  });

  return true; // keep async response channel open
});

// Check for any active job interrupted by an MV3 service-worker restart
recoverInterruptedJob('sw_boot').catch(() => {});
