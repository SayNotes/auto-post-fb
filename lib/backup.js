/**
 * Full Backup & Restore serializer for moving FB Group AutoPost across laptops/browsers.
 * Bundles: settings, current draft text + first comment, draft images, groups,
 * group profiles, saved campaigns, and all campaign images into a single JSON file.
 */

export const BACKUP_FORMAT = 'fb-autopost-full-backup';
export const BACKUP_VERSION = 1;

function sanitizeImageList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((img) => img && typeof img.dataUrl === 'string' && img.dataUrl.startsWith('data:image/'))
    .map((img, idx) => ({
      id: typeof img.id === 'string' && img.id.trim() ? img.id : `img-${idx + 1}`,
      name: String(img.name || `image-${idx + 1}.png`),
      type: String(img.type || 'image/png'),
      size: Math.max(0, Number(img.size) || 0),
      dataUrl: img.dataUrl,
      order: Number.isFinite(Number(img.order)) ? Number(img.order) : idx,
    }));
}

/**
 * Build a portable JSON-serializable full backup object.
 */
export function buildFullBackupPayload({
  settings = {},
  draftText = '',
  draftFirstComment = '',
  draftEnableFirstComment = false,
  groups = [],
  groupProfiles = [],
  campaigns = [],
  draftImages = [],
  campaignImages = {},
  exportedAt = Date.now(),
} = {}) {
  const cleanCampaignImages = {};
  if (campaignImages && typeof campaignImages === 'object') {
    for (const [campId, imgs] of Object.entries(campaignImages)) {
      const sanitized = sanitizeImageList(imgs);
      if (sanitized.length > 0) {
        cleanCampaignImages[campId] = sanitized;
      }
    }
  }

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt,
    settings: { ...settings },
    draft: {
      text: String(draftText || ''),
      firstComment: String(draftFirstComment || ''),
      enableFirstComment: Boolean(draftEnableFirstComment),
      images: sanitizeImageList(draftImages),
    },
    groups: Array.isArray(groups)
      ? groups.map((g) => ({
          id: String(g.id || ''),
          name: String(g.name || ''),
          slug: String(g.slug || ''),
          url: String(g.url || ''),
          selected: Boolean(g.selected),
          lastStatus: g.lastStatus || null,
          lastPostedAt: g.lastPostedAt || null,
          lastError: g.lastError || null,
          lastPostUrl: g.lastPostUrl || null,
          lastPreviewText: g.lastPreviewText || '',
        }))
      : [],
    groupProfiles: Array.isArray(groupProfiles)
      ? groupProfiles.map((p) => ({
          id: String(p.id || ''),
          name: String(p.name || ''),
          groupIds: Array.isArray(p.groupIds) ? p.groupIds.map(String) : [],
          updatedAt: Number(p.updatedAt) || exportedAt,
        }))
      : [],
    campaigns: Array.isArray(campaigns)
      ? campaigns.map((c) => ({
          id: String(c.id || ''),
          name: String(c.name || ''),
          text: String(c.text || ''),
          enableFirstComment: Boolean(c.enableFirstComment),
          firstComment: String(c.firstComment || ''),
          profileId: String(c.profileId || ''),
          groupIds: Array.isArray(c.groupIds) ? c.groupIds.map(String) : [],
          imageCount: Math.max(0, Number(c.imageCount) || 0),
          updatedAt: Number(c.updatedAt) || exportedAt,
        }))
      : [],
    campaignImages: cleanCampaignImages,
  };
}

/**
 * Validate and parse a full backup JSON object or string.
 */
export function parseFullBackupPayload(raw, defaultSettings = {}, idFactory = () => crypto.randomUUID()) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'File backup bukan format JSON yang valid.' };
    }
  }

  if (!parsed || typeof parsed !== 'object' || parsed.format !== BACKUP_FORMAT) {
    return {
      ok: false,
      error: 'File ini bukan file Backup Lengkap FB AutoPost. Pastikan memilih file fb-autopost-backup-*.json.',
    };
  }

  const rawSettings = parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {};
  const minDelaySec = Math.max(5, Number(rawSettings.minDelaySec ?? defaultSettings.minDelaySec ?? 20) || 20);
  const maxDelaySec = Math.max(
    minDelaySec,
    Number(rawSettings.maxDelaySec ?? defaultSettings.maxDelaySec ?? 45) || minDelaySec
  );
  const settings = {
    ...defaultSettings,
    ...rawSettings,
    settingsVersion: rawSettings.settingsVersion,
    minDelaySec,
    maxDelaySec,
    dryRun: Boolean(rawSettings.dryRun ?? defaultSettings.dryRun ?? false),
    dedicatedWindow:
      rawSettings.dedicatedWindow !== undefined
        ? Boolean(rawSettings.dedicatedWindow)
        : defaultSettings.dedicatedWindow !== false,
    autoCloseTab: Boolean(rawSettings.autoCloseTab ?? defaultSettings.autoCloseTab ?? false),
    pauseOnError: Boolean(rawSettings.pauseOnError ?? defaultSettings.pauseOnError ?? false),
  };

  // Deduplicate groups by slug while preserving original IDs so profiles & campaigns remain linked
  const seenSlugs = new Set();
  const groups = [];
  for (const g of Array.isArray(parsed.groups) ? parsed.groups : []) {
    if (!g || !g.url || !g.slug) continue;
    const slugKey = String(g.slug).toLowerCase();
    if (seenSlugs.has(slugKey)) continue;
    seenSlugs.add(slugKey);
    groups.push({
      id: typeof g.id === 'string' && g.id.trim() ? g.id : idFactory(),
      name: String(g.name || g.slug).trim(),
      slug: String(g.slug).trim(),
      url: String(g.url).trim(),
      selected: Boolean(g.selected),
      lastStatus: g.lastStatus || null,
      lastPostedAt: g.lastPostedAt || null,
      lastError: g.lastError || null,
      lastPostUrl: g.lastPostUrl || null,
      lastPreviewText: String(g.lastPreviewText || ''),
    });
  }

  const validGroupIds = new Set(groups.map((g) => g.id));

  const groupProfiles = (Array.isArray(parsed.groupProfiles) ? parsed.groupProfiles : [])
    .filter((p) => p && String(p.name || '').trim())
    .map((p) => ({
      id: typeof p.id === 'string' && p.id.trim() ? p.id : idFactory(),
      name: String(p.name).trim(),
      groupIds: Array.from(
        new Set((Array.isArray(p.groupIds) ? p.groupIds : []).filter((id) => validGroupIds.has(id)))
      ),
      updatedAt: Number(p.updatedAt) || Date.now(),
    }));

  const validProfileIds = new Set(groupProfiles.map((p) => p.id));

  const rawCampImages =
    parsed.campaignImages && typeof parsed.campaignImages === 'object' ? parsed.campaignImages : {};
  const campaignImages = {};

  const campaigns = (Array.isArray(parsed.campaigns) ? parsed.campaigns : [])
    .filter((c) => c && String(c.name || '').trim())
    .map((c) => {
      const id = typeof c.id === 'string' && c.id.trim() ? c.id : idFactory();
      const imgs = sanitizeImageList(rawCampImages[id]);
      if (imgs.length > 0) {
        campaignImages[id] = imgs;
      }
      return {
        id,
        name: String(c.name).trim(),
        text: String(c.text || ''),
        enableFirstComment: Boolean(c.enableFirstComment && String(c.firstComment || '').trim()),
        firstComment: String(c.firstComment || ''),
        profileId: validProfileIds.has(c.profileId) ? c.profileId : '',
        groupIds: Array.from(
          new Set((Array.isArray(c.groupIds) ? c.groupIds : []).filter((gid) => validGroupIds.has(gid)))
        ),
        imageCount: imgs.length > 0 ? imgs.length : Math.max(0, Number(c.imageCount) || 0),
        updatedAt: Number(c.updatedAt) || Date.now(),
      };
    });

  const draftObj = parsed.draft && typeof parsed.draft === 'object' ? parsed.draft : {};
  const draftText = String(draftObj.text || '');
  const draftFirstComment = String(draftObj.firstComment || '');
  const draftEnableFirstComment = Boolean(draftObj.enableFirstComment);
  const draftImages = sanitizeImageList(draftObj.images);

  return {
    ok: true,
    data: {
      settings,
      draftText,
      draftFirstComment,
      draftEnableFirstComment,
      draftImages,
      groups,
      groupProfiles,
      campaigns,
      campaignImages,
    },
    summary: {
      groupCount: groups.length,
      profileCount: groupProfiles.length,
      campaignCount: campaigns.length,
      draftImageCount: draftImages.length,
      campaignImageTotal: Object.values(campaignImages).reduce((acc, arr) => acc + arr.length, 0),
    },
  };
}
