/**
 * Pure helpers for Campaign Presets (Text + Auto First Comment + Photos + Group Profile/Selection).
 */

/**
 * Create a campaign preset metadata record (images are stored separately in IndexedDB).
 */
export function createCampaignPreset(
  {
    name,
    text = '',
    enableFirstComment = false,
    firstComment = '',
    profileId = '',
    groups = [],
    imageCount = 0,
  },
  idFactory = () => crypto.randomUUID()
) {
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    return { ok: false, error: 'Nama kampanye tidak boleh kosong.' };
  }

  const cleanText = String(text || '');
  const cleanComment = String(firstComment || '');
  if (!cleanText.trim() && Number(imageCount) <= 0) {
    return { ok: false, error: 'Isi teks postingan atau unggah foto sebelum menyimpan kampanye.' };
  }

  const selectedGroupIds = Array.from(
    new Set((groups || []).filter((g) => g.selected).map((g) => g.id))
  );

  return {
    ok: true,
    campaign: {
      id: idFactory(),
      name: cleanName,
      text: cleanText,
      enableFirstComment: Boolean(enableFirstComment && cleanComment.trim()),
      firstComment: cleanComment,
      profileId: profileId || '',
      groupIds: selectedGroupIds,
      imageCount: Math.max(0, Number(imageCount) || 0),
      updatedAt: Date.now(),
    },
  };
}

/**
 * Update an existing campaign preset in-place while preserving its id and name.
 */
export function updateCampaignPreset(
  campaigns,
  campaignId,
  {
    text = '',
    enableFirstComment = false,
    firstComment = '',
    profileId = '',
    groups = [],
    imageCount = 0,
  }
) {
  const cleanText = String(text || '');
  const cleanComment = String(firstComment || '');
  if (!cleanText.trim() && Number(imageCount) <= 0) {
    return { ok: false, error: 'Isi teks postingan atau unggah foto untuk memperbarui kampanye.' };
  }

  const selectedGroupIds = Array.from(
    new Set((groups || []).filter((g) => g.selected).map((g) => g.id))
  );

  let found = false;
  const updated = (campaigns || []).map((c) => {
    if (c.id !== campaignId) return c;
    found = true;
    return {
      ...c,
      text: cleanText,
      enableFirstComment: Boolean(enableFirstComment && cleanComment.trim()),
      firstComment: cleanComment,
      profileId: profileId || '',
      groupIds: selectedGroupIds,
      imageCount: Math.max(0, Number(imageCount) || 0),
      updatedAt: Date.now(),
    };
  });

  if (!found) {
    return { ok: false, error: 'Kampanye tidak ditemukan.' };
  }

  return { ok: true, campaigns: updated };
}

/**
 * Resolve which groups should be selected when loading a campaign preset.
 * Prefers the linked Group Profile if it still exists; otherwise falls back to saved groupIds.
 */
export function resolveCampaignGroupSelection(campaign, groups, profiles) {
  if (!campaign) {
    return { groups: groups || [], activeProfileId: '', matchedCount: 0 };
  }

  const linkedProfile = campaign.profileId
    ? (profiles || []).find((p) => p.id === campaign.profileId)
    : null;

  const targetIds = linkedProfile
    ? linkedProfile.groupIds || []
    : campaign.groupIds || [];

  // If campaign had neither a linked profile nor saved groups (e.g. migrated text-only template),
  // keep the user's current group selection untouched.
  if (!linkedProfile && targetIds.length === 0) {
    const currentSelected = (groups || []).filter((g) => g.selected).length;
    return {
      groups: groups || [],
      activeProfileId: '',
      matchedCount: currentSelected,
      keptExistingSelection: true,
    };
  }

  const targetSet = new Set(targetIds);
  let matchedCount = 0;
  const updatedGroups = (groups || []).map((g) => {
    const selected = targetSet.has(g.id);
    if (selected) matchedCount++;
    return { ...g, selected };
  });

  return {
    groups: updatedGroups,
    activeProfileId: linkedProfile ? linkedProfile.id : '',
    matchedCount,
    keptExistingSelection: false,
  };
}

/**
 * Migrate legacy text-only `templates` into `campaigns` seamlessly once.
 */
export function migrateLegacyTemplates(existingCampaigns = [], legacyTemplates = []) {
  const campaigns = [...(existingCampaigns || [])];
  const existingIds = new Set(campaigns.map((c) => c.id));

  for (const tpl of legacyTemplates || []) {
    if (!tpl || !tpl.id || existingIds.has(tpl.id)) continue;
    campaigns.push({
      id: tpl.id,
      name: tpl.name || 'Template Lama',
      text: tpl.content || '',
      enableFirstComment: false,
      firstComment: '',
      profileId: '',
      groupIds: [],
      imageCount: 0,
      updatedAt: tpl.updatedAt || Date.now(),
    });
    existingIds.add(tpl.id);
  }

  return campaigns;
}

/**
 * Format compact label for campaign select options, e.g. "Promo Kopi (3 foto / 8 grup)".
 */
export function formatCampaignOptionLabel(campaign, groups = [], profiles = []) {
  const parts = [];
  if (campaign.imageCount > 0) {
    parts.push(`${campaign.imageCount} foto`);
  }
  if (campaign.enableFirstComment && campaign.firstComment?.trim()) {
    parts.push('+komen');
  }

  const validGroupSet = new Set((groups || []).map((g) => g.id));
  const linkedProfile = campaign.profileId
    ? (profiles || []).find((p) => p.id === campaign.profileId)
    : null;

  if (linkedProfile) {
    const count = (linkedProfile.groupIds || []).filter((id) => validGroupSet.has(id)).length;
    parts.push(`${linkedProfile.name}: ${count} grup`);
  } else if (campaign.groupIds && campaign.groupIds.length > 0) {
    const count = campaign.groupIds.filter((id) => validGroupSet.has(id)).length;
    parts.push(`${count} grup`);
  }

  return parts.length > 0 ? `${campaign.name} (${parts.join(' / ')})` : campaign.name;
}
