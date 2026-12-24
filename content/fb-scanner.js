(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const RESERVED = new Set([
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

  function collectCurrentGroups(map = new Map()) {
    const anchors = Array.from(document.querySelectorAll('a[href*="/groups/"]'));

    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      let urlObj;
      try {
        urlObj = new URL(href, location.origin);
      } catch {
        continue;
      }

      const segments = urlObj.pathname.split('/').filter(Boolean);
      const idx = segments.findIndex((s) => s.toLowerCase() === 'groups');
      if (idx === -1 || !segments[idx + 1]) continue;

      // Skip direct post/permalink/member links
      if (segments.length > idx + 2) {
        const sub = segments[idx + 2].toLowerCase();
        if (['posts', 'permalink', 'members', 'media', 'files', 'events', 'about'].includes(sub)) {
          continue;
        }
      }

      const slug = decodeURIComponent(segments[idx + 1]).trim();
      if (!slug || RESERVED.has(slug.toLowerCase())) continue;

      const canonicalUrl = `https://www.facebook.com/groups/${encodeURIComponent(slug)}/`;

      // Extract clean group name
      const rawText = (a.innerText || a.getAttribute('aria-label') || '').trim();
      const firstLine = rawText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !/^(lihat grup|view group|kunjungi|visit|terakhir aktif|last active)/i.test(line))[0] || '';

      const key = slug.toLowerCase();
      const prev = map.get(key);
      if (!prev || (!prev.name && firstLine) || (firstLine.length > prev.name.length && firstLine.length <= 120)) {
        map.set(key, {
          slug,
          url: canonicalUrl,
          name: firstLine.slice(0, 120),
        });
      }
    }

    return map;
  }

  window.__FB_AUTOPOST_SCAN_GROUPS__ = async function scanGroups() {
    const path = location.pathname.toLowerCase();
    if (path.startsWith('/login') || document.querySelector('#loginform, form[action*="/login"]')) {
      return {
        ok: false,
        requiresLogin: true,
        message: 'Anda belum login ke Facebook. Silakan login terlebih dahulu lalu klik Scan Grup lagi.',
      };
    }

    // Scroll progressively to trigger lazy-loading of joined groups
    // and keep every round's result in case Facebook removes off-screen rows.
    const found = new Map();
    let lastCount = 0;
    let stagnantRounds = 0;
    const deadline = Date.now() + 120000;

    while (Date.now() < deadline) {
      collectCurrentGroups(found);
      if (found.size === lastCount) {
        stagnantRounds++;
        if (stagnantRounds >= 4) break;
      } else {
        stagnantRounds = 0;
        lastCount = found.size;
      }

      window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
      await sleep(1100);
    }

    window.scrollTo({ top: 0, behavior: 'instant' });

    const finalGroups = Array.from(collectCurrentGroups(found).values());
    if (finalGroups.length === 0) {
      return {
        ok: false,
        message: 'Tidak ada grup yang terdeteksi di halaman ini. Pastikan Anda sudah login dan tergabung minimal di 1 grup.',
      };
    }

    return {
      ok: true,
      groups: finalGroups,
    };
  };
})();
