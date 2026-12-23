/**
 * Pure ETA (Estimated Time of Completion) calculator & Indonesian formatters
 * for pre-launch estimation and live adaptive job progress.
 */

const DONE_STATUSES = new Set([
  'posted',
  'pending_approval',
  'dry_run',
  'failed',
  'skipped',
  'unconfirmed',
]);

/**
 * Estimate average execution duration (seconds) for a single group post,
 * excluding the inter-group safety delay.
 */
export function estimateSingleGroupExecSec({
  imageCount = 0,
  hasFirstComment = false,
  dryRun = false,
  observedDurationsSec = [],
} = {}) {
  const validObserved = (observedDurationsSec || [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n >= 2 && n <= 120);

  if (validObserved.length > 0) {
    const recent = validObserved.slice(-5);
    const avg = recent.reduce((acc, v) => acc + v, 0) / recent.length;
    return Math.round(avg);
  }

  if (dryRun) {
    return 9 + (imageCount > 0 ? Math.min(imageCount * 2 + 2, 10) : 0);
  }

  const base = 11;
  const imageOverhead = imageCount > 0 ? Math.min(imageCount * 2 + 4, 16) : 0;
  const commentOverhead = hasFirstComment ? 7 : 0;
  return base + imageOverhead + commentOverhead;
}

/**
 * Estimate total duration & completion timestamp before a job starts.
 */
export function estimatePreLaunch({
  groupCount = 0,
  minDelaySec = 20,
  maxDelaySec = 45,
  imageCount = 0,
  hasFirstComment = false,
  dryRun = false,
  now = Date.now(),
} = {}) {
  const count = Math.max(0, Math.floor(Number(groupCount) || 0));
  if (count === 0) {
    return {
      minSec: 0,
      maxSec: 0,
      avgSec: 0,
      estimatedFinishAt: null,
    };
  }

  const loDelay = Math.max(3, Number(minDelaySec) || 20);
  const hiDelay = Math.max(loDelay, Number(maxDelaySec) || loDelay);
  const avgDelay = (loDelay + hiDelay) / 2;

  const execSec = estimateSingleGroupExecSec({ imageCount, hasFirstComment, dryRun });
  const delaySlots = Math.max(0, count - 1);

  const minSec = Math.round(count * Math.max(5, execSec - 3) + delaySlots * loDelay);
  const maxSec = Math.round(count * (execSec + 5) + delaySlots * hiDelay);
  const avgSec = Math.round(count * execSec + delaySlots * avgDelay);

  return {
    minSec,
    maxSec,
    avgSec,
    estimatedFinishAt: now + avgSec * 1000,
  };
}

/**
 * Compute live remaining duration & estimated completion timestamp for an active job.
 */
export function estimateLiveJobEta(job, now = Date.now()) {
  if (!job || !Array.isArray(job.queue) || job.queue.length === 0) {
    return {
      remainingCount: 0,
      doneCount: 0,
      totalCount: 0,
      remainingSec: 0,
      estimatedFinishAt: null,
      perGroupExecSec: 0,
    };
  }

  const totalCount = job.queue.length;
  const doneItems = job.queue.filter((item) => DONE_STATUSES.has(item.status));
  const doneCount = doneItems.length;
  const remainingCount = Math.max(0, totalCount - doneCount);

  if (remainingCount === 0 || job.status === 'completed' || job.status === 'stopped') {
    return {
      remainingCount: 0,
      doneCount,
      totalCount,
      remainingSec: 0,
      estimatedFinishAt: job.finishedAt || null,
      perGroupExecSec: 0,
    };
  }

  const observedDurationsSec = doneItems
    .map((item) => (typeof item.durationMs === 'number' ? item.durationMs / 1000 : null))
    .filter((sec) => sec !== null && Number.isFinite(sec) && sec >= 2);

  const perGroupExecSec = estimateSingleGroupExecSec({
    imageCount: job.imageCount || 0,
    hasFirstComment: Boolean(job.firstCommentText && job.firstCommentText.trim()),
    dryRun: Boolean(job.dryRun),
    observedDurationsSec,
  });

  const loDelay = Math.max(3, Number(job.settings?.minDelaySec ?? 20));
  const hiDelay = Math.max(loDelay, Number(job.settings?.maxDelaySec ?? 45));
  const avgDelaySec = (loDelay + hiDelay) / 2;

  let remainingSec = 0;

  if (job.status === 'waiting_delay') {
    const currentDelayRem = Math.max(0, ((job.nextRunAt || now) - now) / 1000);
    const futureDelays = Math.max(0, remainingCount - 1) * avgDelaySec;
    const futureExecs = remainingCount * perGroupExecSec;
    remainingSec = currentDelayRem + futureDelays + futureExecs;
  } else {
    const activeItem = job.queue[job.currentIndex];
    const isCurrentlyPosting = job.status === 'running' && activeItem?.status === 'posting';
    let currentExecRem = perGroupExecSec;

    if (isCurrentlyPosting && typeof activeItem.startedAt === 'number') {
      const elapsedSec = Math.max(0, (now - activeItem.startedAt) / 1000);
      currentExecRem = Math.max(2, perGroupExecSec - elapsedSec);
    }

    const otherRemaining = Math.max(0, remainingCount - 1);
    remainingSec = currentExecRem + otherRemaining * (perGroupExecSec + avgDelaySec);
  }

  const roundedSec = Math.max(1, Math.round(remainingSec));
  return {
    remainingCount,
    doneCount,
    totalCount,
    remainingSec: roundedSec,
    estimatedFinishAt: job.status === 'paused' ? null : now + roundedSec * 1000,
    perGroupExecSec,
  };
}

/**
 * Format duration in concise Indonesian (e.g. "45 dtk", "4 mnt 15 dtk", "1 jam 12 mnt").
 */
export function formatDurationId(totalSeconds) {
  const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (sec < 60) {
    return `${sec} dtk`;
  }
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const remSec = sec % 60;

  if (hours > 0) {
    return mins > 0 ? `${hours} jam ${mins} mnt` : `${hours} jam`;
  }
  return remSec > 0 ? `${mins} mnt ${remSec} dtk` : `${mins} mnt`;
}

/**
 * Format estimated finish clock time as "HH:MM" (adding " (+1 hr)" if next day).
 */
export function formatFinishClock(timestampMs, nowMs = Date.now()) {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '—';
  const target = new Date(timestampMs);
  const now = new Date(nowMs);
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');

  const isDifferentDay =
    target.getFullYear() !== now.getFullYear() ||
    target.getMonth() !== now.getMonth() ||
    target.getDate() !== now.getDate();

  return isDifferentDay ? `${hh}:${mm} (+1 hr)` : `${hh}:${mm}`;
}
