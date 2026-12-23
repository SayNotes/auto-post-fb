/**
 * Facebook Group URL normalization & bulk import parser.
 */

const RESERVED_GROUP_SLUGS = new Set([
  'feed',
  'joins',
  'discover',
  'notifications',
  'create',
  'search',
  'categories',
  'browse',
  'requests',
  'your_groups',
]);

/**
 * Normalize a Facebook group URL or raw group ID into canonical desktop URL:
 * https://www.facebook.com/groups/<slug-or-id>/
 *
 * Returns null if input is not a valid Facebook group URL/ID.
 */
export function normalizeGroupUrl(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Accept pure numeric group ID (e.g. "123456789012345")
  if (/^\d{5,25}$/.test(trimmed)) {
    return {
      slug: trimmed,
      url: `https://www.facebook.com/groups/${trimmed}/`,
    };
  }

  // Accept shorthand "groups/mygroup" or "/groups/mygroup"
  let candidate = trimmed;
  if (/^\/?groups\/[^/\s?#]+/i.test(candidate)) {
    candidate = `https://www.facebook.com/${candidate.replace(/^\/+/, '')}`;
  } else if (!/^https?:\/\//i.test(candidate) && /(?:^|\.)facebook\.com\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isFacebookHost =
    host === 'facebook.com' ||
    host === 'www.facebook.com' ||
    host === 'm.facebook.com' ||
    host === 'web.facebook.com' ||
    host === 'mbasic.facebook.com';

  if (!isFacebookHost) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  const groupsIdx = segments.findIndex((s) => s.toLowerCase() === 'groups');
  if (groupsIdx === -1 || !segments[groupsIdx + 1]) return null;

  const slug = decodeURIComponent(segments[groupsIdx + 1]).trim();
  if (!slug || RESERVED_GROUP_SLUGS.has(slug.toLowerCase())) return null;

  // Reject clearly invalid slug characters
  if (/[\s<>"{}|\\^`]/.test(slug)) return null;

  return {
    slug,
    url: `https://www.facebook.com/groups/${encodeURIComponent(slug)}/`,
  };
}

/**
 * Normalize a Facebook group post / permalink URL and strip noisy tracking query params.
 * Returns canonical URL string or null if not a valid Facebook post permalink.
 */
export function normalizePostUrl(rawHref, baseUrl = 'https://www.facebook.com') {
  if (!rawHref || typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed === '#' || trimmed.startsWith('javascript:')) return null;

  let parsed;
  try {
    parsed = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isFacebookHost =
    host === 'facebook.com' ||
    host === 'www.facebook.com' ||
    host === 'm.facebook.com' ||
    host === 'web.facebook.com' ||
    host === 'mbasic.facebook.com';
  if (!isFacebookHost) return null;

  // Reject comment-only deep links unless needed
  if (parsed.searchParams.has('comment_id') || parsed.searchParams.has('reply_comment_id')) {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  const groupsIdx = segments.findIndex((s) => s.toLowerCase() === 'groups');

  if (groupsIdx !== -1 && segments[groupsIdx + 1]) {
    const slug = decodeURIComponent(segments[groupsIdx + 1]).trim();
    if (!slug || RESERVED_GROUP_SLUGS.has(slug.toLowerCase())) return null;

    const kind = (segments[groupsIdx + 2] || '').toLowerCase();
    const postId = segments[groupsIdx + 3] ? decodeURIComponent(segments[groupsIdx + 3]).trim() : '';

    if ((kind === 'posts' || kind === 'permalink') && postId && /^[A-Za-z0-9._-]+$/.test(postId)) {
      return `https://www.facebook.com/groups/${encodeURIComponent(slug)}/${kind}/${encodeURIComponent(postId)}/`;
    }

    const multi = parsed.searchParams.get('multi_permalinks');
    if (multi && /^[A-Za-z0-9._-]+$/.test(multi.trim())) {
      return `https://www.facebook.com/groups/${encodeURIComponent(slug)}/permalink/${encodeURIComponent(multi.trim())}/`;
    }
  }

  // Fallback for permalink.php?story_fbid=...&id=...
  if (parsed.pathname.toLowerCase() === '/permalink.php') {
    const storyFbid = parsed.searchParams.get('story_fbid');
    const id = parsed.searchParams.get('id');
    if (storyFbid && id) {
      return `https://www.facebook.com/permalink.php?story_fbid=${encodeURIComponent(storyFbid)}&id=${encodeURIComponent(id)}`;
    }
  }

  return null;
}

/**
 * Derive a readable fallback name from a group slug if no display name was provided.
 */
export function fallbackGroupName(slug) {
  if (!slug) return 'Grup Facebook';
  if (/^\d+$/.test(slug)) {
    return `Grup #${slug}`;
  }
  return slug
    .replace(/[-_.]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/**
 * Parse multi-line bulk group input.
 * Supported formats per line:
 *   - https://www.facebook.com/groups/123456789
 *   - Nama Grup | https://www.facebook.com/groups/123456789
 *   - https://www.facebook.com/groups/123456789 | Nama Grup
 *   - 123456789012345
 */
export function parseBulkGroups(rawText) {
  const valid = [];
  const invalid = [];
  const seenSlugs = new Set();

  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    let name = '';
    let urlPart = line;

    if (line.includes('|')) {
      const parts = line.split('|').map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        const firstNorm = normalizeGroupUrl(parts[0]);
        const secondNorm = normalizeGroupUrl(parts[1]);
        if (secondNorm) {
          name = parts[0];
          urlPart = parts[1];
        } else if (firstNorm) {
          urlPart = parts[0];
          name = parts.slice(1).join(' | ');
        }
      }
    } else if (line.includes('\t')) {
      const parts = line.split('\t').map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        if (normalizeGroupUrl(parts[1])) {
          name = parts[0];
          urlPart = parts[1];
        } else if (normalizeGroupUrl(parts[0])) {
          urlPart = parts[0];
          name = parts[1];
        }
      }
    }

    const norm = normalizeGroupUrl(urlPart);
    if (!norm) {
      invalid.push(line);
      continue;
    }

    const slugKey = norm.slug.toLowerCase();
    if (seenSlugs.has(slugKey)) continue;
    seenSlugs.add(slugKey);

    valid.push({
      slug: norm.slug,
      url: norm.url,
      name: name || fallbackGroupName(norm.slug),
    });
  }

  return { valid, invalid };
}
