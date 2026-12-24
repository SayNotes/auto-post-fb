/**
 * Build an ordered chain of presets that run one after another in a single queue.
 */
import { resolveCampaignGroupSelection } from './campaigns.js';
import { validateSpintax } from './spintax.js';

/**
 * The other presets in running order: those after the active one, then on from the top
 * of the list. Each preset appears once, so the starting point does not matter.
 */
export function getFollowingCampaigns(campaigns, activeCampaignId) {
  const list = campaigns || [];
  const idx = list.findIndex((c) => c.id === activeCampaignId);
  return idx === -1 ? list : [...list.slice(idx + 1), ...list.slice(0, idx)];
}

/** Swap a preset with the one that runs before it. */
export function moveCampaignEarlier(campaigns, activeCampaignId, campaignId) {
  const following = getFollowingCampaigns(campaigns, activeCampaignId);
  const pos = following.findIndex((c) => c.id === campaignId);
  if (pos < 1) return campaigns;
  const a = following[pos - 1];
  const b = following[pos];
  return campaigns.map((c) => (c === a ? b : c === b ? a : c));
}

/** Recognize which saved preset the composer content came from. */
export function findCampaignByDraft(campaigns, text, firstComment = '') {
  if (!String(text || '').trim()) return null;
  const matches = (campaigns || []).filter((c) => c.text === text);
  return matches.find((c) => (c.firstComment || '') === firstComment) || matches[0] || null;
}

/**
 * First entry is what is currently in the composer; the other saved presets are appended
 * with their own text, comment, photos, and groups. Unusable presets are listed in
 * `skipped` together with the reason.
 */
export function buildPresetChain({
  current,
  campaigns = [],
  activeCampaignId = '',
  enabled = false,
  excludedIds = [],
  groups = [],
  profiles = [],
}) {
  const presets = [{ ...current, campaignId: null }];
  const skipped = [];
  if (!enabled) return { presets, skipped };

  const excluded = new Set(excludedIds);
  const currentGroupIds = new Set(current.groupIds || []);
  for (const camp of getFollowingCampaigns(campaigns, activeCampaignId)) {
    if (excluded.has(camp.id)) continue;
    const templateText = camp.text || '';
    const firstCommentText =
      camp.enableFirstComment && String(camp.firstComment || '').trim() ? camp.firstComment : '';
    const groupIds = resolveCampaignGroupSelection(camp, groups, profiles)
      .groups.filter((g) => g.selected)
      .map((g) => g.id);

    let reason = '';
    if (groupIds.length === 0) reason = 'tidak punya grup';
    else if (!templateText.trim() && !(camp.imageCount > 0)) reason = 'isinya kosong';
    else if (!validateSpintax(templateText).valid || !validateSpintax(firstCommentText).valid) {
      reason = 'format Spintax salah';
    } else if (
      templateText.trim() &&
      templateText === current.templateText &&
      groupIds.every((id) => currentGroupIds.has(id))
    ) {
      reason = 'sama dengan postingan pertama';
    }
    if (reason) {
      skipped.push({ campaignId: camp.id, name: camp.name, reason });
      continue;
    }
    presets.push({
      name: camp.name,
      campaignId: camp.id,
      templateText,
      firstCommentText,
      groupIds,
      imageCount: camp.imageCount || 0,
    });
  }
  return { presets, skipped };
}

/** Number of groups that would receive more than one post from this chain. */
export function countRepeatedGroups(presets) {
  const seen = new Map();
  for (const p of presets || []) {
    for (const id of new Set(p.groupIds || [])) seen.set(id, (seen.get(id) || 0) + 1);
  }
  return [...seen.values()].filter((n) => n > 1).length;
}

/** Regroup failed queue items by the preset they belong to, for a retry. */
export function buildRetryPresets(job) {
  const byPreset = new Map();
  for (const item of job?.queue || []) {
    if (item.status !== 'failed') continue;
    const idx = item.presetIndex || 0;
    if (!byPreset.has(idx)) byPreset.set(idx, []);
    byPreset.get(idx).push(item.id);
  }
  return [...byPreset.entries()].map(([idx, groupIds]) => {
    const src = job.presets?.[idx];
    return {
      name: src?.name || '',
      campaignId: null,
      mediaKey: src?.mediaKey || '',
      templateText: src?.templateText ?? job.templateText ?? '',
      firstCommentText: src?.firstCommentText ?? job.firstCommentText ?? '',
      groupIds,
    };
  });
}
