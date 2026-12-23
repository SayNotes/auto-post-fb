/**
 * Pure helpers for managing saved Facebook Group Profiles (presets).
 * A profile stores a named set of group IDs for 1-click group selection.
 */

/**
 * Create a new group profile from currently selected groups.
 */
export function createGroupProfile(name, groups, idFactory = () => crypto.randomUUID()) {
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    return { ok: false, error: 'Nama profil grup tidak boleh kosong.' };
  }

  const selectedIds = (groups || []).filter((g) => g.selected).map((g) => g.id);
  if (selectedIds.length === 0) {
    return { ok: false, error: 'Centang minimal 1 grup sebelum menyimpan profil.' };
  }

  return {
    ok: true,
    profile: {
      id: idFactory(),
      name: cleanName,
      groupIds: Array.from(new Set(selectedIds)),
      updatedAt: Date.now(),
    },
  };
}

/**
 * Apply a profile's groupIds to the groups list (returns new groups array + applied count).
 */
export function applyGroupProfile(groups, profile) {
  if (!profile) {
    return { groups: groups || [], matchedCount: 0 };
  }

  const targetSet = new Set(profile.groupIds || []);
  let matchedCount = 0;

  const updated = (groups || []).map((g) => {
    const selected = targetSet.has(g.id);
    if (selected) matchedCount++;
    return { ...g, selected };
  });

  return { groups: updated, matchedCount };
}

/**
 * Update an existing profile with currently selected groups.
 */
export function updateGroupProfileSelection(profiles, profileId, groups) {
  const selectedIds = Array.from(
    new Set((groups || []).filter((g) => g.selected).map((g) => g.id))
  );
  if (selectedIds.length === 0) {
    return { ok: false, error: 'Centang minimal 1 grup untuk memperbarui profil.' };
  }

  let found = false;
  const updated = (profiles || []).map((p) => {
    if (p.id !== profileId) return p;
    found = true;
    return {
      ...p,
      groupIds: selectedIds,
      updatedAt: Date.now(),
    };
  });

  if (!found) {
    return { ok: false, error: 'Profil tidak ditemukan.' };
  }

  return { ok: true, profiles: updated, count: selectedIds.length };
}

/**
 * Remove deleted group IDs from all profiles so saved counts stay accurate.
 */
export function pruneProfilesByGroups(profiles, groups) {
  const validIds = new Set((groups || []).map((g) => g.id));
  return (profiles || []).map((p) => ({
    ...p,
    groupIds: (p.groupIds || []).filter((id) => validIds.has(id)),
  }));
}

/**
 * Return the profile ID whose groupIds exactly match the currently selected groups, or ''.
 */
export function findMatchingProfileId(profiles, groups) {
  const selectedIds = (groups || []).filter((g) => g.selected).map((g) => g.id);
  if (selectedIds.length === 0) return '';
  const selectedSet = new Set(selectedIds);

  for (const profile of profiles || []) {
    const ids = profile.groupIds || [];
    if (ids.length !== selectedSet.size) continue;
    if (ids.every((id) => selectedSet.has(id))) {
      return profile.id;
    }
  }
  return '';
}

/**
 * Count how many valid groups currently belong to a profile.
 */
export function countValidGroupsInProfile(profile, groups) {
  if (!profile) return 0;
  const validIds = new Set((groups || []).map((g) => g.id));
  return (profile.groupIds || []).filter((id) => validIds.has(id)).length;
}
