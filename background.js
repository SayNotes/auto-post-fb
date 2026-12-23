import { spin } from './lib/spintax.js';
import { getAllImages } from './lib/media-db.js';
import { normalizeGroupUrl, normalizePostUrl, fallbackGroupName } from './lib/url-utils.js';
import {
  extractFacebookNavKey,
  isTabAtExpectedDestination,
  isTransientScriptError,
  isTabClosedError,
  planJobRecovery,
} from './lib/worker-recovery.js';

const ALARM_NEXT_STEP = 'fb_autopost_next_step';
const ALARM_WATCHDOG = 'fb_autopost_watchdog';
const DEFAULT_SETTINGS = {
  minDelaySec: 20,
  maxDelaySec: 45,
  dryRun: false,
  dedicatedWindow: true,
  autoCloseTab: false,
  pauseOnError: false,
};

let delayTimer = null;
let isProcessingStep = false;
let isRecovering = false;
const connectedPanels = new Set();

function makeEmptyJob() {
  return {
    status: 'idle', // idle | running | waiting_delay | paused | completed | stopped
    queue: [],
    currentIndex: 0,
    workerTabId: null,
    workerWindowId: null,
    startedAt: null,
    finishedAt: null,
    nextRunAt: null,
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
  const initData = {};
  if (!stored.settings) initData.settings = { ...DEFAULT_SETTINGS };
  if (!stored.job) initData.job = makeEmptyJob();
  if (!stored.groups) initData.groups = [];
  if (!stored.groupProfiles) initData.groupProfiles = [];
  if (!stored.campaigns) initData.campaigns = [];
  if (!stored.templates) initData.templates = [];
  if (!stored.logs) initData.logs = [];
  if (Object.keys(initData).length > 0) {
    await chrome.storage.local.set(initData);
  }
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

function armDelayTimer(delayMs, nextRunAt) {
  if (delayTimer) {
    clearTimeout(delayTimer);
    delayTimer = null;
  }
  chrome.alarms.create(ALARM_NEXT_STEP, { when: nextRunAt }).catch(() => {});
  delayTimer = setTimeout(async () => {
    delayTimer = null;
    chrome.alarms.clear(ALARM_NEXT_STEP).catch(() => {});
    const latest = await getJob();
    if (latest.status === 'waiting_delay') {
      latest.status = 'running';
      latest.nextRunAt = null;
      await saveJob(latest);
      processNextGroup();
    }
  }, Math.max(500, delayMs));
}

async function recoverInterruptedJob(source = 'watchdog') {
  if (isRecovering) return;
  isRecovering = true;
  try {
    const job = await getJob();
    const plan = planJobRecovery(job, {
      isProcessingStep,
      hasDelayTimer: Boolean(delayTimer),
      now: Date.now(),
    });

    if (plan.action === 'none') {
      if (!['running', 'waiting_delay'].includes(job.status)) {
        stopWatchdogAlarm();
      }
      return;
    }

    if (plan.action === 'resume_delay_now') {
      job.status = 'running';
      job.nextRunAt = null;
      await saveJob(job);
      processNextGroup();
      return;
    }

    if (plan.action === 'rearm_delay') {
      await startWatchdogAlarm();
      armDelayTimer(plan.remainingMs, job.nextRunAt || Date.now() + plan.remainingMs);
      return;
    }

    if (plan.action === 'retry_current') {
      const curr = job.queue[job.currentIndex];
      if (curr) {
        curr.status = 'pending';
        curr.stepPhase = null;
        curr.message = 'Melanjutkan ulang setelah pemulihan ekstensi...';
      }
      await saveJob(job);
      await addLog('info', `Pemulihan otomatis (${source}): ${plan.reason}`);
      processNextGroup();
      return;
    }

    if (plan.action === 'mark_unconfirmed_and_continue') {
      const curr = job.queue[job.currentIndex];
      if (curr) {
        curr.status = 'unconfirmed';
        curr.stepPhase = null;
        curr.message = plan.reason;
        curr.postedAt = Date.now();
        await updateStoredGroupStatus(curr.id, 'unconfirmed', plan.reason, {
          postUrl: null,
          previewText: curr.previewText || '',
        });
        await addLog('warn', `Perlu dicek di "${curr.name}": ${plan.reason}`, {
          groupId: curr.id,
          groupName: curr.name,
          url: curr.url,
          postUrl: null,
          previewText: curr.previewText || '',
          status: 'unconfirmed',
        });
      }
      job.currentIndex++;
      await saveJob(job);
      await proceedOrFinish(job);
      return;
    }

    if (plan.action === 'continue_running') {
      await startWatchdogAlarm();
      processNextGroup();
    }
  } finally {
    isRecovering = false;
  }
}

async function getJob() {
  const { job } = await chrome.storage.local.get('job');
  return job || makeEmptyJob();
}

async function saveJob(job) {
  await chrome.storage.local.set({ job });
  broadcastState({ type: 'JOB_UPDATED', job });
}

async function addLog(level, text, meta = null) {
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  const lo = Math.max(3, Math.min(min, max));
  const hi = Math.max(lo, max);
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

async function waitForTabComplete(tabId, timeoutMs = 35000, targetUrl = '') {
  const existing = await chrome.tabs.get(tabId).catch(() => null);
  if (!existing) throw new Error('Tab browser ditutup sebelum selesai memuat.');
  if (
    existing.status === 'complete' &&
    existing.url &&
    existing.url.includes('facebook.com') &&
    (!targetUrl || isTabAtExpectedDestination(existing.url, targetUrl))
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
        if (!targetUrl || isTabAtExpectedDestination(tab?.url || '', targetUrl)) {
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
      if (t.status === 'complete' && (!targetUrl || isTabAtExpectedDestination(t.url, targetUrl))) {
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
      return { tabId: existingTab.id, windowId: existingTab.windowId };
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
      args: [{ text, firstComment, isPermalinkPage }],
    });

    return execResults?.[0]?.result || null;
  } catch (err) {
    return { ok: false, reason: err?.message || 'Fallback komentar gagal dijalankan.' };
  }
}

async function updateStoredGroupStatus(groupId, status, errorMsg = null, extra = {}) {
  const { groups = [] } = await chrome.storage.local.get('groups');
  const idx = groups.findIndex((g) => g.id === groupId);
  if (idx === -1) return;
  const prev = groups[idx];
  const nextPostUrl =
    extra.postUrl !== undefined
      ? extra.postUrl
      : status === 'posted' || status === 'pending_approval'
      ? prev.lastPostUrl || null
      : null;
  groups[idx] = {
    ...prev,
    lastStatus: status,
    lastPostedAt:
      status === 'posted' || status === 'pending_approval' ? Date.now() : prev.lastPostedAt,
    lastError: errorMsg,
    lastPostUrl: nextPostUrl,
    lastPreviewText:
      extra.previewText !== undefined ? extra.previewText : prev.lastPreviewText || '',
  };
  await chrome.storage.local.set({ groups });
  broadcastState({ type: 'GROUPS_UPDATED', groups });
}

async function scheduleNextDelay(job) {
  clearPendingTimers(false);
  await startWatchdogAlarm();

  const minSec = Number(job.settings?.minDelaySec ?? DEFAULT_SETTINGS.minDelaySec);
  const maxSec = Number(job.settings?.maxDelaySec ?? DEFAULT_SETTINGS.maxDelaySec);
  const delaySec = randomInt(minSec, maxSec);
  const delayMs = delaySec * 1000;

  job.status = 'waiting_delay';
  job.nextRunAt = Date.now() + delayMs;
  await saveJob(job);
  await addLog('info', `Menunggu jeda aman ${delaySec} detik sebelum lanjut ke grup berikutnya...`);

  // Backup alarm + exact timer
  armDelayTimer(delayMs, job.nextRunAt);
}

async function finishJob(job, finalStatus = 'completed') {
  clearPendingTimers(true);
  job.status = finalStatus;
  job.nextRunAt = null;
  job.finishedAt = Date.now();
  const closingTabId = job.workerTabId;
  if (job.settings?.autoCloseTab) {
    job.workerTabId = null;
    job.workerWindowId = null;
  }
  await saveJob(job);

  const postedCount = job.queue.filter((q) =>
    ['posted', 'pending_approval', 'dry_run'].includes(q.status)
  ).length;
  const unconfirmedCount = job.queue.filter((q) => q.status === 'unconfirmed').length;
  const failedCount = job.queue.filter((q) => q.status === 'failed').length;
  const unconfirmedNote = unconfirmedCount > 0 ? `, Perlu Dicek: ${unconfirmedCount}` : '';

  if (finalStatus === 'completed') {
    await addLog(
      'success',
      `Selesai! Berhasil: ${postedCount}${unconfirmedNote}, Gagal: ${failedCount} dari ${job.queue.length} grup.`
    );
  } else {
    await addLog(
      'warn',
      `Proses dihentikan. Selesai: ${postedCount}${unconfirmedNote}, Gagal: ${failedCount}.`
    );
  }

  if (job.settings?.autoCloseTab && closingTabId) {
    chrome.tabs.remove(closingTabId).catch(() => {});
  }
}

async function processNextGroup() {
  if (isProcessingStep) return;
  isProcessingStep = true;

  try {
    let job = await getJob();
    if (job.status !== 'running') return;

    // Advance past already handled items
    while (
      job.currentIndex < job.queue.length &&
      ['posted', 'pending_approval', 'dry_run', 'skipped', 'failed', 'unconfirmed'].includes(
        job.queue[job.currentIndex].status
      )
    ) {
      job.currentIndex++;
    }

    if (job.currentIndex >= job.queue.length) {
      await finishJob(job, 'completed');
      return;
    }

    const item = job.queue[job.currentIndex];
    const stepStartedAt = Date.now();
    item.status = 'posting';
    item.stepPhase = 'navigating';
    item.startedAt = stepStartedAt;
    item.message = 'Membuka halaman grup...';
    job.pauseReason = null;
    await startWatchdogAlarm();
    await saveJob(job);
    await addLog('info', `[${job.currentIndex + 1}/${job.queue.length}] Membuka grup "${item.name}"...`);

    // 1. Open or navigate worker tab cleanly (race-free + auto-recover if tab/window was closed)
    let tabId;
    try {
      const opened = await openOrReuseWorkerTabAndLoad(job, item.url, 40000);
      tabId = opened.tabId;
      job.workerTabId = opened.tabId;
      job.workerWindowId = opened.windowId;
      await saveJob(job);
    } catch (navErr) {
      const firstMsg = navErr?.message || 'Gagal membuka halaman grup.';
      // If user closed the old worker tab/window mid-navigation, seamlessly recreate once in a fresh window/tab
      if (isTabClosedError(firstMsg)) {
        job.workerTabId = null;
        job.workerWindowId = null;
        await saveJob(job);
        try {
          await addLog('warn', `Tab/window worker sempat tertutup — membuka tab baru otomatis untuk "${item.name}"...`);
          const reopened = await openOrReuseWorkerTabAndLoad(job, item.url, 40000);
          tabId = reopened.tabId;
          job.workerTabId = reopened.tabId;
          job.workerWindowId = reopened.windowId;
          await saveJob(job);
        } catch (retryNavErr) {
          const msg = retryNavErr?.message || firstMsg;
          item.status = 'failed';
          item.stepPhase = null;
          item.message = msg;
          item.durationMs = Math.max(0, Date.now() - stepStartedAt);
          await saveJob(job);
          await updateStoredGroupStatus(item.id, 'failed', msg, { postUrl: null });
          await addLog('error', `Gagal di "${item.name}": ${msg}`, {
            groupId: item.id,
            groupName: item.name,
            url: item.url,
            postUrl: null,
            previewText: item.previewText || '',
            status: 'failed',
          });
          job.currentIndex++;
          await saveJob(job);
          await proceedOrFinish(job);
          return;
        }
      } else {
        item.status = 'failed';
        item.stepPhase = null;
        item.message = firstMsg;
        item.durationMs = Math.max(0, Date.now() - stepStartedAt);
        await saveJob(job);
        await updateStoredGroupStatus(item.id, 'failed', firstMsg, { postUrl: null });
        await addLog('error', `Gagal di "${item.name}": ${firstMsg}`, {
          groupId: item.id,
          groupName: item.name,
          url: item.url,
          postUrl: null,
          previewText: item.previewText || '',
          status: 'failed',
        });
        job.currentIndex++;
        await saveJob(job);
        await proceedOrFinish(job);
        return;
      }
    }

    // Re-check if user paused/stopped while page was loading
    job = await getJob();
    if (job.status !== 'running') return;

    // Give Facebook SPA a brief moment to hydrate DOM (slightly longer when many windows are open)
    await sleep(2600);

    // Ensure worker window wasn't minimized during hydration
    if (job.workerWindowId) {
      await ensureWindowNotMinimized(job.workerWindowId, { focus: false });
    }

    // 2. Prepare spun text, first comment & images
    const spunText = spin(job.templateText || '', { groupName: item.name });
    const spunFirstComment = job.firstCommentText
      ? spin(job.firstCommentText, { groupName: item.name })
      : '';
    const images = await getAllImages();
    const imagePayload = images.map((img) => ({
      name: img.name,
      type: img.type,
      dataUrl: img.dataUrl,
    }));

    const currentItem = job.queue[job.currentIndex];
    currentItem.previewText = spunText;
    currentItem.stepPhase = 'executing';
    currentItem.message = job.dryRun
      ? 'Mengisi form (Mode Uji Coba)...'
      : spunFirstComment
      ? 'Mengisi teks, media & menyiapkan komentar pertama...'
      : 'Mengisi teks & mengunggah media...';
    await saveJob(job);

    // 3. Inject poster script and execute (with 1 automatic retry for transient frame/SPA redirect errors)
    const runPosterScriptOnce = async () => {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content/fb-poster.js'],
      });

      const execResults = await chrome.scripting.executeScript({
        target: { tabId },
        func: (payload) => {
          if (typeof window.__FB_AUTOPOST_RUN__ !== 'function') {
            return {
              ok: false,
              code: 'SCRIPT_NOT_LOADED',
              message: 'Skrip otomatisasi tidak termuat di halaman Facebook.',
            };
          }
          return window.__FB_AUTOPOST_RUN__(payload);
        },
        args: [
          {
            text: spunText,
            firstComment: spunFirstComment,
            images: imagePayload,
            dryRun: Boolean(job.dryRun),
          },
        ],
      });

      return (
        execResults?.[0]?.result || {
          ok: false,
          code: 'EMPTY_RESULT',
          message: 'Tidak ada respons dari halaman Facebook.',
        }
      );
    };

    let result;
    try {
      result = await runPosterScriptOnce();
      if (!result.ok && result.code === 'TAB_HIDDEN') {
        const stillThere = await chrome.tabs.get(tabId).catch(() => null);
        if (stillThere) {
          await ensureWindowNotMinimized(stillThere.windowId, { focus: true });
          await chrome.tabs.update(tabId, { active: true }).catch(() => {});
          await sleep(1800);
          result = await runPosterScriptOnce();
        }
      } else if (!result.ok && isTransientScriptError(result.code || result.message)) {
        await sleep(2200);
        const stillThere = await chrome.tabs.get(tabId).catch(() => null);
        if (stillThere) {
          result = await runPosterScriptOnce();
        }
      }
    } catch (execErr) {
      const errMsg = execErr?.message || 'Gagal menjalankan skrip pada tab Facebook.';
      if (isTransientScriptError(errMsg)) {
        await sleep(2200);
        const stillThere = await chrome.tabs.get(tabId).catch(() => null);
        if (stillThere) {
          try {
            result = await runPosterScriptOnce();
          } catch (retryErr) {
            result = {
              ok: false,
              code: 'EXECUTION_ERROR',
              message: retryErr?.message || errMsg,
            };
          }
        } else {
          result = { ok: false, code: 'TAB_CLOSED', message: 'Tab posting ditutup secara manual.' };
        }
      } else {
        result = {
          ok: false,
          code: isTabClosedError(errMsg) ? 'TAB_CLOSED' : 'EXECUTION_ERROR',
          message: errMsg,
        };
      }
    }

    // Re-fetch job in case user stopped mid-execution
    job = await getJob();
    if (job.status === 'stopped') return;

    // Clear stale worker tab reference if tab/window was closed during execution
    if (!result.ok && (result.code === 'TAB_CLOSED' || isTabClosedError(result.message))) {
      job.workerTabId = null;
      const winAlive = job.workerWindowId
        ? await chrome.windows.get(job.workerWindowId).catch(() => null)
        : null;
      if (!winAlive) job.workerWindowId = null;
    }

    const targetItem = job.queue[job.currentIndex];
    if (targetItem) targetItem.stepPhase = null;
    const stepDurationMs = Math.max(0, Date.now() - (targetItem?.startedAt || stepStartedAt));

    // 4. Process result
    if (result.ok) {
      // Fallback: if post succeeded but wasn't visible on default group feed, retry comment on permalink or chronological feed
      if (
        result.status === 'posted' &&
        result.commentStatus === 'failed' &&
        result.commentFailCode === 'POST_NOT_FOUND' &&
        spunFirstComment &&
        job.status === 'running'
      ) {
        targetItem.message = 'Mencari postingan di feed terbaru untuk memasang komentar pertama...';
        await saveJob(job);

        const fallbackRes = await tryFallbackFirstComment(tabId, {
          groupUrl: targetItem.url,
          postUrl: result.postUrl,
          text: spunText,
          firstComment: spunFirstComment,
        });

        job = await getJob();
        if (job.status === 'stopped') return;

        if (fallbackRes?.ok) {
          result.commentStatus = 'commented';
          result.commentFailCode = null;
          result.commentReason = null;
          result.postUrl = fallbackRes.postUrl || result.postUrl || null;
          result.message = 'Postingan berhasil diterbitkan + komentar pertama ditambahkan.';
        } else if (fallbackRes?.reason) {
          result.postUrl = fallbackRes.postUrl || result.postUrl || null;
          result.commentReason = fallbackRes.reason;
          result.message = `Postingan terbit, tetapi komentar pertama gagal: ${fallbackRes.reason}`;
        }
      }

      const normalizedPostUrl = normalizePostUrl(result.postUrl) || result.postUrl || null;
      const refreshedTarget = job.queue[job.currentIndex];
      refreshedTarget.status = result.status || 'posted';
      refreshedTarget.message = result.message || 'Berhasil diposting.';
      refreshedTarget.postUrl = normalizedPostUrl;
      refreshedTarget.postedAt = Date.now();
      refreshedTarget.durationMs = Math.max(0, Date.now() - (refreshedTarget?.startedAt || stepStartedAt));
      await updateStoredGroupStatus(refreshedTarget.id, refreshedTarget.status, null, {
        postUrl: normalizedPostUrl,
        previewText: refreshedTarget.previewText || '',
      });

      const label =
        refreshedTarget.status === 'pending_approval'
          ? result.commentStatus === 'skipped_pending'
            ? 'Terkirim (menunggu admin — komen pertama dilewati)'
            : 'Terkirim (menunggu persetujuan admin)'
          : refreshedTarget.status === 'dry_run'
          ? 'Uji coba sukses (form terisi, tidak dikirim)'
          : result.commentStatus === 'commented'
          ? 'Berhasil diposting + komentar pertama terpasang'
          : result.commentStatus === 'failed'
          ? `Postingan terbit (komentar pertama gagal${result.commentReason ? `: ${result.commentReason}` : ''})`
          : 'Berhasil diposting';
      await addLog(
        result.commentStatus === 'failed' ? 'warn' : 'success',
        `[${job.currentIndex + 1}/${job.queue.length}] "${refreshedTarget.name}" — ${label}.`,
        {
          groupId: refreshedTarget.id,
          groupName: refreshedTarget.name,
          url: refreshedTarget.url,
          postUrl: normalizedPostUrl,
          previewText: refreshedTarget.previewText || '',
          status: refreshedTarget.status,
        }
      );

      job.currentIndex++;
      await saveJob(job);
      await proceedOrFinish(job);
    } else if (['CHECKPOINT', 'NOT_LOGGED_IN', 'RATE_LIMITED'].includes(result.code)) {
      // Safety pause: let user solve login/checkpoint manually
      clearPendingTimers(true);
      targetItem.status = 'pending';
      targetItem.message = result.message;
      job.status = 'paused';
      job.pauseReason = result.message;
      await saveJob(job);
      await addLog('warn', `Antrean dijeda otomatis di "${targetItem.name}": ${result.message}`);
    } else if (result.code === 'SUBMIT_UNCONFIRMED' || result.status === 'unconfirmed') {
      targetItem.status = 'unconfirmed';
      targetItem.message =
        result.message || 'Konfirmasi belum terdeteksi setelah klik Posting. Klik "Cek" untuk memastikan.';
      targetItem.postUrl = null;
      targetItem.postedAt = Date.now();
      targetItem.durationMs = stepDurationMs;
      await updateStoredGroupStatus(targetItem.id, 'unconfirmed', targetItem.message, {
        postUrl: null,
        previewText: targetItem.previewText || '',
      });
      await addLog('warn', `Perlu dicek di "${targetItem.name}": ${targetItem.message}`, {
        groupId: targetItem.id,
        groupName: targetItem.name,
        url: targetItem.url,
        postUrl: null,
        previewText: targetItem.previewText || '',
        status: 'unconfirmed',
      });

      if (job.settings?.pauseOnError) {
        clearPendingTimers(true);
        job.status = 'paused';
        job.pauseReason = `Dijeda karena status belum terkonfirmasi pada "${targetItem.name}".`;
        job.currentIndex++;
        await saveJob(job);
      } else {
        job.currentIndex++;
        await saveJob(job);
        await proceedOrFinish(job);
      }
    } else {
      targetItem.status = 'failed';
      targetItem.message = result.message || 'Gagal memposting ke grup ini.';
      targetItem.postUrl = null;
      targetItem.durationMs = stepDurationMs;
      await updateStoredGroupStatus(targetItem.id, 'failed', targetItem.message, {
        postUrl: null,
        previewText: targetItem.previewText || '',
      });
      await addLog('error', `Gagal di "${targetItem.name}": ${targetItem.message}`, {
        groupId: targetItem.id,
        groupName: targetItem.name,
        url: targetItem.url,
        postUrl: null,
        previewText: targetItem.previewText || '',
        status: 'failed',
      });

      if (job.settings?.pauseOnError) {
        clearPendingTimers(true);
        job.status = 'paused';
        job.pauseReason = `Dijeda karena error pada "${targetItem.name}": ${targetItem.message}`;
        job.currentIndex++;
        await saveJob(job);
      } else {
        job.currentIndex++;
        await saveJob(job);
        await proceedOrFinish(job);
      }
    }
  } finally {
    isProcessingStep = false;
  }
}

async function proceedOrFinish(job) {
  if (job.status !== 'running') return;
  if (job.currentIndex >= job.queue.length) {
    await finishJob(job, 'completed');
  } else {
    await scheduleNextDelay(job);
  }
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

  const { groups = [] } = await chrome.storage.local.get('groups');
  const existingSlugs = new Set(groups.map((g) => g.slug.toLowerCase()));
  let addedCount = 0;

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
      selected: true,
      lastStatus: null,
      lastPostedAt: null,
      lastError: null,
    });
    addedCount++;
  }

  await chrome.storage.local.set({ groups });
  broadcastState({ type: 'GROUPS_UPDATED', groups });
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
      const job = await getJob();
      let queueItem = null;
      if (
        Number.isInteger(queueIndex) &&
        queueIndex >= 0 &&
        queueIndex < (job.queue || []).length &&
        (!groupId || job.queue[queueIndex].id === groupId)
      ) {
        queueItem = job.queue[queueIndex];
      } else if (groupId && Array.isArray(job.queue)) {
        for (let i = job.queue.length - 1; i >= 0; i--) {
          if (job.queue[i].id === groupId) {
            queueItem = job.queue[i];
            break;
          }
        }
      }

      if (queueItem) {
        queueItem.status = verifiedStatus;
        queueItem.postUrl = foundPostUrl || queueItem.postUrl || null;
        queueItem.message = verifyRes.message;
        await saveJob(job);
      }

      // Update stored group status
      if (groupId) {
        await updateStoredGroupStatus(groupId, verifiedStatus, null, {
          postUrl: foundPostUrl,
        });
      }

      // Update log entry meta if invoked from a log row
      if (logId) {
        const { logs = [] } = await chrome.storage.local.get('logs');
        const logIdx = logs.findIndex((l) => l.id === logId);
        if (logIdx !== -1 && logs[logIdx].meta) {
          logs[logIdx] = {
            ...logs[logIdx],
            meta: {
              ...logs[logIdx].meta,
              status: verifiedStatus,
              postUrl: foundPostUrl || logs[logIdx].meta.postUrl || null,
            },
          };
          await chrome.storage.local.set({ logs });
          broadcastState({ type: 'LOGS_UPDATED', logs });
        }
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
      const job = await getJob();
      if (
        Number.isInteger(queueIndex) &&
        queueIndex >= 0 &&
        queueIndex < (job.queue || []).length &&
        (!groupId || job.queue[queueIndex].id === groupId)
      ) {
        job.queue[queueIndex].message = verifyRes.message;
        await saveJob(job);
      }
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
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'START_JOB': {
        clearPendingTimers(true);
        const { groups = [] } = await chrome.storage.local.get('groups');
        const selectedIds = new Set(msg.groupIds || []);
        const targetGroups = groups.filter((g) => selectedIds.has(g.id));

        const images = await getAllImages();
        const templateText = String(msg.templateText || '');
        const firstCommentText = String(msg.firstCommentText || '');

        if (targetGroups.length === 0) {
          sendResponse({ ok: false, message: 'Pilih minimal 1 grup Facebook terlebih dahulu.' });
          return;
        }
        if (!templateText.trim() && images.length === 0) {
          sendResponse({ ok: false, message: 'Isi teks postingan atau unggah minimal 1 gambar.' });
          return;
        }

        const settings = { ...DEFAULT_SETTINGS, ...(msg.settings || {}) };
        const job = {
          status: 'running',
          queue: targetGroups.map((g) => ({
            id: g.id,
            name: g.name,
            slug: g.slug,
            url: g.url,
            status: 'pending',
            stepPhase: null,
            message: 'Menunggu antrean',
            previewText: '',
            postUrl: null,
            postedAt: null,
            startedAt: null,
            durationMs: null,
          })),
          currentIndex: 0,
          workerTabId: null,
          workerWindowId: null,
          startedAt: Date.now(),
          finishedAt: null,
          nextRunAt: null,
          pauseReason: null,
          templateText,
          firstCommentText,
          imageCount: images.length,
          dryRun: Boolean(settings.dryRun),
          settings,
        };

        await saveJob(job);
        await startWatchdogAlarm();
        const commentNote = firstCommentText.trim() ? ' + auto komen pertama' : '';
        const winNote = settings.dedicatedWindow !== false ? ', window khusus' : '';
        await addLog(
          'info',
          `Memulai ${job.dryRun ? '[UJI COBA] ' : ''}auto-post ke ${job.queue.length} grup (${images.length} gambar${commentNote}${winNote}).`
        );

        processNextGroup();
        sendResponse({ ok: true, job });
        return;
      }

      case 'PAUSE_JOB': {
        clearPendingTimers(true);
        const job = await getJob();
        if (['running', 'waiting_delay'].includes(job.status)) {
          job.status = 'paused';
          job.nextRunAt = null;
          job.pauseReason = 'Dijeda secara manual oleh pengguna.';
          await saveJob(job);
          await addLog('warn', 'Antrean posting dijeda oleh pengguna.');
        }
        sendResponse({ ok: true, job });
        return;
      }

      case 'RESUME_JOB': {
        const job = await getJob();
        if (job.status === 'paused') {
          job.status = 'running';
          job.pauseReason = null;
          await saveJob(job);
          await startWatchdogAlarm();
          await addLog('info', 'Melanjutkan antrean posting...');
          processNextGroup();
        }
        sendResponse({ ok: true, job });
        return;
      }

      case 'SKIP_CURRENT': {
        clearPendingTimers(false);
        const job = await getJob();
        if (['running', 'waiting_delay', 'paused'].includes(job.status)) {
          const curr = job.queue[job.currentIndex];
          if (curr && ['pending', 'posting'].includes(curr.status)) {
            curr.status = 'skipped';
            curr.stepPhase = null;
            curr.message = 'Dilewati manual';
            job.currentIndex++;
          }
          job.status = 'running';
          job.nextRunAt = null;
          job.pauseReason = null;
          await saveJob(job);
          await startWatchdogAlarm();
          await addLog('warn', `Grup "${curr?.name || '-'}" dilewati.`);
          processNextGroup();
        }
        sendResponse({ ok: true, job });
        return;
      }

      case 'STOP_JOB': {
        const job = await getJob();
        if (['running', 'waiting_delay', 'paused'].includes(job.status)) {
          for (let i = job.currentIndex; i < job.queue.length; i++) {
            if (['pending', 'posting'].includes(job.queue[i].status)) {
              job.queue[i].status = 'skipped';
              job.queue[i].message = 'Dibatalkan';
            }
          }
          await finishJob(job, 'stopped');
        }
        sendResponse({ ok: true, job });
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
        await chrome.storage.local.set({ logs: [] });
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
