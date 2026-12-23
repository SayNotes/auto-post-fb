import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  spin,
  validateSpintax,
  countCombinations,
  generatePreviews,
} from '../lib/spintax.js';
import {
  normalizeGroupUrl,
  normalizePostUrl,
  parseBulkGroups,
  fallbackGroupName,
} from '../lib/url-utils.js';
import {
  createGroupProfile,
  applyGroupProfile,
  updateGroupProfileSelection,
  pruneProfilesByGroups,
  findMatchingProfileId,
  countValidGroupsInProfile,
} from '../lib/group-profiles.js';
import {
  createCampaignPreset,
  updateCampaignPreset,
  resolveCampaignGroupSelection,
  migrateLegacyTemplates,
  formatCampaignOptionLabel,
} from '../lib/campaigns.js';
import {
  estimateSingleGroupExecSec,
  estimatePreLaunch,
  estimateLiveJobEta,
  formatDurationId,
  formatFinishClock,
} from '../lib/eta.js';
import {
  extractFacebookNavKey,
  isTabAtExpectedDestination,
  isTransientScriptError,
  isTabClosedError,
  planJobRecovery,
} from '../lib/worker-recovery.js';
import {
  BACKUP_FORMAT,
  buildFullBackupPayload,
  parseFullBackupPayload,
} from '../lib/backup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

test('spintax: validates balanced and unbalanced braces while ignoring {{placeholders}}', () => {
  assert.equal(validateSpintax('{Halo|Hai} {{grup}}!').valid, true);
  assert.equal(validateSpintax('{A|{B|C}} {{tanggal}} {{acak}}').valid, true);
  assert.equal(validateSpintax('{Halo|Hai {{grup}}').valid, false);
  assert.equal(validateSpintax('Halo|Hai}').valid, false);
});

test('spintax: resolves nested spintax deterministically with custom randomFn', () => {
  const firstChoice = spin('{Halo|{Hai|Permisi}} {kak|bro}!', {}, () => 0);
  assert.equal(firstChoice, 'Halo kak!');

  const lastChoice = spin('{Halo|{Hai|Permisi}} {kak|bro}!', {}, () => 0.999);
  assert.equal(lastChoice, 'Permisi bro!');
});

test('spintax: substitutes dynamic placeholders safely even if group name has braces or pipes', () => {
  const fixedDate = new Date(2026, 11, 14, 7, 5); // 14 Des 2026, 07:05
  const out = spin(
    '{Halo|Hai} anggota {{grup}} ({{tanggal}} {{jam}}) #{{acak}}',
    { groupName: 'Jual Beli {Murah|Cepat}', now: fixedDate },
    () => 0
  );
  assert.equal(out, 'Halo anggota Jual Beli {Murah|Cepat} (14 Des 2026 07:05) #AAAA');
});

test('spintax: counts combinations accurately including nested groups', () => {
  assert.equal(countCombinations('Halo dunia'), 1);
  assert.equal(countCombinations('{A|B|C} {1|2}'), 6);
  assert.equal(countCombinations('{A|{B|C}} {X|Y}'), 6); // (1 + 2) * 2
  assert.equal(countCombinations('{{grup}} {A|B}'), 2);
});

test('spintax: generates requested number of previews', () => {
  const previews = generatePreviews('{A|B|C|D} {1|2|3|4}', 3, { groupName: 'Tes' });
  assert.equal(previews.length, 3);
  for (const p of previews) {
    assert.match(p, /^[A-D] [1-4]$/);
  }
});

test('url-utils: normalizes various Facebook group URL shapes and numeric IDs', () => {
  assert.deepEqual(normalizeGroupUrl('https://m.facebook.com/groups/123456789/?ref=share'), {
    slug: '123456789',
    url: 'https://www.facebook.com/groups/123456789/',
  });

  assert.deepEqual(normalizeGroupUrl('web.facebook.com/groups/komunitas.js/posts/999'), {
    slug: 'komunitas.js',
    url: 'https://www.facebook.com/groups/komunitas.js/',
  });

  assert.deepEqual(normalizeGroupUrl('9876543210123'), {
    slug: '9876543210123',
    url: 'https://www.facebook.com/groups/9876543210123/',
  });

  assert.equal(normalizeGroupUrl('https://www.facebook.com/groups/joins/'), null);
  assert.equal(normalizeGroupUrl('https://www.facebook.com/groups/feed/'), null);
  assert.equal(normalizeGroupUrl('https://example.com/groups/12345'), null);
});

test('url-utils: normalizes Facebook group post permalinks and strips tracking/comment links', () => {
  assert.equal(
    normalizePostUrl(
      'https://www.facebook.com/groups/123456789/posts/987654321/?__cft__[0]=abc&__tn__=%2CO'
    ),
    'https://www.facebook.com/groups/123456789/posts/987654321/'
  );

  assert.equal(
    normalizePostUrl('/groups/komunitas.js/permalink/pfbid02AbC123/?ref=share'),
    'https://www.facebook.com/groups/komunitas.js/permalink/pfbid02AbC123/'
  );

  assert.equal(
    normalizePostUrl('https://m.facebook.com/groups/123456/?multi_permalinks=777888999&ref=notif'),
    'https://www.facebook.com/groups/123456/permalink/777888999/'
  );

  assert.equal(
    normalizePostUrl('https://www.facebook.com/permalink.php?story_fbid=111&id=222&ref=share'),
    'https://www.facebook.com/permalink.php?story_fbid=111&id=222'
  );

  // Comment deep links and non-post links must be rejected
  assert.equal(
    normalizePostUrl('https://www.facebook.com/groups/123456/posts/987654/?comment_id=555'),
    null
  );
  assert.equal(normalizePostUrl('https://www.facebook.com/groups/123456/user/999/'), null);
  assert.equal(normalizePostUrl('https://example.com/groups/123456/posts/987654/'), null);
});

test('url-utils: parses bulk lines with optional names and deduplicates', () => {
  const raw = [
    'https://www.facebook.com/groups/111222333/',
    'Komunitas Bandung | https://m.facebook.com/groups/bandung-dev',
    'https://web.facebook.com/groups/111222333/?ref=bookmarks', // duplicate
    'bukan-link-valid',
    'https://facebook.com/groups/jakarta_jb | Jual Beli Jakarta',
  ].join('\n');

  const { valid, invalid } = parseBulkGroups(raw);
  assert.equal(valid.length, 3);
  assert.equal(invalid.length, 1);
  assert.equal(valid[0].name, fallbackGroupName('111222333'));
  assert.equal(valid[1].name, 'Komunitas Bandung');
  assert.equal(valid[2].name, 'Jual Beli Jakarta');
});

test('manifest.json is valid MV3 and all referenced files & icons exist', () => {
  const manifestPath = path.join(rootDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(fs.existsSync(path.join(rootDir, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(rootDir, manifest.side_panel.default_path)));

  for (const iconPath of Object.values(manifest.icons)) {
    const full = path.join(rootDir, iconPath);
    assert.ok(fs.existsSync(full), `Missing icon: ${iconPath}`);
    const header = fs.readFileSync(full).subarray(0, 8);
    assert.deepEqual(header, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), `${iconPath} must be valid PNG`);
  }
});

test('group-profiles: creates, applies, updates, matches, and prunes profiles cleanly', () => {
  const sampleGroups = [
    { id: 'g1', name: 'Jual Beli Jakarta', selected: true },
    { id: 'g2', name: 'Properti Bandung', selected: false },
    { id: 'g3', name: 'Jual Beli Depok', selected: true },
  ];

  // Validation
  assert.equal(createGroupProfile('', sampleGroups).ok, false);
  assert.equal(
    createGroupProfile('Kosong', sampleGroups.map((g) => ({ ...g, selected: false }))).ok,
    false
  );

  // Create profile from selected groups (g1, g3)
  const created = createGroupProfile('Jual Beli Jabodetabek', sampleGroups, () => 'prof-1');
  assert.equal(created.ok, true);
  assert.deepEqual(created.profile.groupIds, ['g1', 'g3']);

  const profiles = [created.profile];
  assert.equal(findMatchingProfileId(profiles, sampleGroups), 'prof-1');

  // Apply profile to groups where only g2 was selected
  const resetGroups = sampleGroups.map((g) => ({ ...g, selected: g.id === 'g2' }));
  const applied = applyGroupProfile(resetGroups, created.profile);
  assert.equal(applied.matchedCount, 2);
  assert.deepEqual(
    applied.groups.filter((g) => g.selected).map((g) => g.id),
    ['g1', 'g3']
  );

  // Update profile to include g2 as well
  const allSelected = sampleGroups.map((g) => ({ ...g, selected: true }));
  const updated = updateGroupProfileSelection(profiles, 'prof-1', allSelected);
  assert.equal(updated.ok, true);
  assert.equal(updated.count, 3);

  // Prune when g3 is deleted
  const remainingGroups = allSelected.filter((g) => g.id !== 'g3');
  const pruned = pruneProfilesByGroups(updated.profiles, remainingGroups);
  assert.deepEqual(pruned[0].groupIds, ['g1', 'g2']);
  assert.equal(countValidGroupsInProfile(pruned[0], remainingGroups), 2);
});

test('campaigns: creates, updates, resolves profile/group selection, migrates legacy templates, and formats labels', () => {
  const groups = [
    { id: 'g1', name: 'Grup Kopi', selected: true },
    { id: 'g2', name: 'Grup Kuliner', selected: false },
    { id: 'g3', name: 'Grup Bisnis', selected: true },
  ];
  const profiles = [
    { id: 'p1', name: 'Kuliner', groupIds: ['g1', 'g2'] },
  ];

  // Validation
  assert.equal(createCampaignPreset({ name: '', text: 'Halo', groups }).ok, false);
  assert.equal(createCampaignPreset({ name: 'Kosong', text: '   ', imageCount: 0, groups }).ok, false);

  // Create campaign with photos, first comment, and linked profile
  const created = createCampaignPreset(
    {
      name: 'Promo Kopi',
      text: '{Halo|Hai} pecinta kopi!',
      enableFirstComment: true,
      firstComment: 'Order: https://wa.me/628123',
      profileId: 'p1',
      groups,
      imageCount: 3,
    },
    () => 'camp-1'
  );
  assert.equal(created.ok, true);
  assert.equal(created.campaign.enableFirstComment, true);
  assert.equal(created.campaign.imageCount, 3);
  assert.deepEqual(created.campaign.groupIds, ['g1', 'g3']);

  // Label formatting
  const label = formatCampaignOptionLabel(created.campaign, groups, profiles);
  assert.equal(label, 'Promo Kopi (3 foto / +komen / Kuliner: 2 grup)');

  // Resolve selection prefers linked profile p1 (g1, g2)
  const resolvedProfile = resolveCampaignGroupSelection(created.campaign, groups, profiles);
  assert.equal(resolvedProfile.activeProfileId, 'p1');
  assert.equal(resolvedProfile.matchedCount, 2);
  assert.deepEqual(
    resolvedProfile.groups.filter((g) => g.selected).map((g) => g.id),
    ['g1', 'g2']
  );

  // If profile p1 was deleted, falls back cleanly to snapshot groupIds (g1, g3)
  const resolvedFallback = resolveCampaignGroupSelection(created.campaign, groups, []);
  assert.equal(resolvedFallback.activeProfileId, '');
  assert.deepEqual(
    resolvedFallback.groups.filter((g) => g.selected).map((g) => g.id),
    ['g1', 'g3']
  );

  // Update campaign
  const updated = updateCampaignPreset([created.campaign], 'camp-1', {
    text: 'Promo Baru',
    enableFirstComment: false,
    firstComment: '',
    profileId: '',
    groups,
    imageCount: 1,
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.campaigns[0].text, 'Promo Baru');
  assert.equal(updated.campaigns[0].enableFirstComment, false);
  assert.equal(updated.campaigns[0].imageCount, 1);

  // Legacy template migration
  const migrated = migrateLegacyTemplates(updated.campaigns, [
    { id: 'old-1', name: 'Template Lama', content: 'Isi lama', updatedAt: 100 },
  ]);
  assert.equal(migrated.length, 2);
  assert.equal(migrated[1].text, 'Isi lama');
  const keepSel = resolveCampaignGroupSelection(migrated[1], groups, profiles);
  assert.equal(keepSel.keptExistingSelection, true);
});

test('eta: calculates pre-launch estimate, adaptive live ETA, and Indonesian formatting', () => {
  const fixedNow = new Date(2026, 11, 15, 11, 0, 0).getTime();

  // Pre-launch empty
  const zero = estimatePreLaunch({ groupCount: 0, now: fixedNow });
  assert.equal(zero.avgSec, 0);
  assert.equal(zero.estimatedFinishAt, null);

  // Pre-launch 5 groups, 20-40s delay (avg 30s), text-only (11s exec): 5*11 + 4*30 = 175s
  const pre = estimatePreLaunch({
    groupCount: 5,
    minDelaySec: 20,
    maxDelaySec: 40,
    imageCount: 0,
    hasFirstComment: false,
    dryRun: false,
    now: fixedNow,
  });
  assert.equal(pre.avgSec, 175);
  assert.equal(formatDurationId(pre.avgSec), '2 mnt 55 dtk');
  assert.equal(formatFinishClock(pre.estimatedFinishAt, fixedNow), '11:02');

  // Adaptive per-group execution uses recent observed durations
  assert.equal(
    estimateSingleGroupExecSec({ observedDurationsSec: [14, 16, 15] }),
    15
  );

  // Live job waiting_delay: 2 remaining, 10s delay left, 1 future delay (30s), 2*15s exec = 70s
  const liveWaiting = estimateLiveJobEta(
    {
      status: 'waiting_delay',
      currentIndex: 1,
      nextRunAt: fixedNow + 10_000,
      settings: { minDelaySec: 20, maxDelaySec: 40 },
      queue: [
        { status: 'posted', durationMs: 15_000 },
        { status: 'pending' },
        { status: 'pending' },
      ],
    },
    fixedNow
  );
  assert.equal(liveWaiting.remainingCount, 2);
  assert.equal(liveWaiting.remainingSec, 70);
  assert.equal(formatDurationId(liveWaiting.remainingSec), '1 mnt 10 dtk');

  // Paused job keeps remainingSec but omits finish clock
  const livePaused = estimateLiveJobEta(
    {
      status: 'paused',
      currentIndex: 1,
      settings: { minDelaySec: 20, maxDelaySec: 40 },
      queue: [
        { status: 'posted', durationMs: 15_000 },
        { status: 'pending' },
      ],
    },
    fixedNow
  );
  assert.equal(livePaused.remainingSec, 15);
  assert.equal(livePaused.estimatedFinishAt, null);

  // Cross-midnight formatting
  const lateNight = new Date(2026, 11, 15, 23, 55, 0).getTime();
  assert.equal(formatFinishClock(lateNight + 10 * 60_000, lateNight), '00:05 (+1 hr)');
  assert.equal(formatDurationId(3720), '1 jam 2 mnt');
});

// ==========================================
// AUTO-COMMENT DOM & HELPER TESTS (fb-poster.js)
// ==========================================
function createMockDomEnv() {
  class MockElement {
    constructor(tag, attrs = {}, text = '', rect = { top: 0, left: 0, width: 500, height: 120 }) {
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this._text = text;
      this.rect = { ...rect };
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.style = {};
      this.listeners = new Map();
      this.clickCount = 0;
    }

    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentElement = null;
      child.isConnected = false;
      return child;
    }

    get innerText() {
      if (this.children.length === 0) return this._text;
      return [this._text, ...this.children.map((c) => c.innerText)].filter(Boolean).join('\n');
    }

    set innerText(val) {
      this._text = String(val || '');
    }

    get id() {
      return this.attrs.id || '';
    }

    get href() {
      return this.attrs.href || '';
    }

    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    }

    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name);
    }

    setAttribute(name, val) {
      this.attrs[name] = String(val);
    }

    getBoundingClientRect() {
      return this.rect;
    }

    scrollIntoView() {}

    focus() {
      doc.activeElement = this;
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    dispatchEvent(evt) {
      const list = this.listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
      return !evt.defaultPrevented;
    }

    click() {
      this.clickCount++;
      this.dispatchEvent({ type: 'click', target: this });
    }

    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }

    matches(selectorList) {
      return selectorList.split(',').some((sel) => matchSimpleSelector(this, sel.trim()));
    }

    closest(selectorList) {
      let cur = this;
      while (cur) {
        if (cur.matches(selectorList)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    querySelectorAll(selectorList) {
      const selectors = selectorList.split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (selectors.some((sel) => matchComplexSelector(child, sel, this))) {
            out.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return out;
    }

    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    }
  }

  function matchSimpleSelector(el, sel) {
    if (!sel || !el) return false;
    let rest = sel;

    // Optional tag prefix
    const tagMatch = rest.match(/^[a-zA-Z0-9]+/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }

    // Optional #id
    const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch) {
      if (el.id !== idMatch[1]) return false;
      rest = rest.replace(idMatch[0], '');
    }

    // Attribute selectors [attr], [attr="val"], [attr*="val" i]
    const attrRegex = /\[([a-zA-Z0-9_-]+)(?:([*^]?)=["']([^"']*)["'](?:\s*i)?)?\]/g;
    let m;
    while ((m = attrRegex.exec(rest)) !== null) {
      const [, attrName, op, expected] = m;
      const actual = el.getAttribute(attrName);
      if (actual === null) return false;
      if (op === '') {
        if (actual !== expected) return false;
      } else if (op === '*') {
        if (!actual.toLowerCase().includes(expected.toLowerCase())) return false;
      } else if (op === '^') {
        if (!actual.toLowerCase().startsWith(expected.toLowerCase())) return false;
      }
    }
    return true;
  }

  function matchComplexSelector(el, sel, root) {
    const parts = sel.split(/\s+/).filter(Boolean);
    if (parts.length === 1) return matchSimpleSelector(el, parts[0]);
    if (!matchSimpleSelector(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    let idx = parts.length - 2;
    while (cur && idx >= 0) {
      if (matchSimpleSelector(cur, parts[idx])) {
        idx--;
      }
      if (cur === root) break;
      cur = cur.parentElement;
    }
    return idx < 0;
  }

  const body = new MockElement('body', {}, '', { top: 0, left: 0, width: 1200, height: 900 });
  const doc = {
    body,
    activeElement: body,
    querySelectorAll: (s) => body.querySelectorAll(s),
    querySelector: (s) => body.querySelector(s),
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    execCommand: () => false,
    dispatchEvent: () => true,
  };

  class MockEvent {
    constructor(type, opts = {}) {
      this.type = type;
      Object.assign(this, opts);
      this.defaultPrevented = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  class MockDataTransfer {
    constructor() {
      this.map = new Map();
    }
    setData(k, v) {
      this.map.set(k, v);
    }
    getData(k) {
      return this.map.get(k) || '';
    }
  }

  const win = {
    document: doc,
    location: {
      origin: 'https://www.facebook.com',
      href: 'https://www.facebook.com/groups/123456/',
      pathname: '/groups/123456/',
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    scrollTo() {},
    scrollBy() {},
    PointerEvent: MockEvent,
    MouseEvent: MockEvent,
    KeyboardEvent: MockEvent,
    InputEvent: MockEvent,
    ClipboardEvent: MockEvent,
    Event: MockEvent,
    DataTransfer: MockDataTransfer,
    URL,
    setTimeout,
    clearTimeout,
  };
  win.window = win;

  const posterSource = fs.readFileSync(path.join(rootDir, 'content', 'fb-poster.js'), 'utf8');
  vm.runInNewContext(posterSource, win);

  return {
    MockElement,
    doc,
    win,
    helpers: win.__FB_AUTOPOST_INTERNALS__,
  };
}

test('fb-poster auto-comment: strips zero-width chars and matches emoji-prefixed posts in modern FB feed', () => {
  const { MockElement, doc, helpers } = createMockDomEnv();

  // Zero-width space handling
  assert.equal(helpers.normalizeText('\u200B\uFEFF  '), '');
  assert.equal(
    helpers.normalizeForMatch('🔥 Promo spesial! Ready stok kak 👉 WA sekarang'),
    'promo spesial ready stok kak wa sekarang'
  );

  // Modern Facebook feed: div[role="feed"] > div[aria-posinset] (NO role="article" on post; role="article" only on comment!)
  const feed = doc.body.appendChild(new MockElement('div', { role: 'feed' }, '', { top: 200, left: 0, width: 600, height: 800 }));

  const oldPost = feed.appendChild(
    new MockElement('div', { 'aria-posinset': '1' }, 'Postingan lama dari member lain kemarin', { top: 220, left: 0, width: 600, height: 200 })
  );
  oldPost.appendChild(new MockElement('div', { role: 'button', 'aria-label': 'Beri komentar' }, 'Komentari', { top: 400, left: 0, width: 100, height: 32 }));
  oldPost.appendChild(new MockElement('div', { role: 'article', 'aria-label': 'Komentar oleh Budi' }, 'Mantap gan', { top: 440, left: 0, width: 500, height: 60 }));

  const beforeSnapshot = helpers.captureFeedSnapshot();
  assert.equal(beforeSnapshot.elements.size, 1);

  // New post appears at top of feed — emojis stripped by FB into <img> so innerText has NO emojis!
  const newPost = new MockElement(
    'div',
    { 'aria-posinset': '1' },
    'SayNote\nObfuscatedTime\n Promo spesial! Ready stok kak  WA sekarang',
    { top: 100, left: 0, width: 600, height: 220 }
  );
  newPost.appendChild(
    new MockElement('a', { href: '/groups/123456/posts/99887766/' }, '1m', { top: 110, left: 0, width: 40, height: 16 })
  );
  newPost.appendChild(
    new MockElement('div', { role: 'button', 'aria-label': 'Beri komentar' }, 'Komentar', { top: 290, left: 0, width: 100, height: 32 })
  );
  feed.children.unshift(newPost);
  newPost.parentElement = feed;

  const found = helpers.findNewlyPublishedPost('🔥 Promo spesial! Ready stok kak 👉 WA sekarang', beforeSnapshot);
  assert.equal(found, newPost);

  // Also test image-only post (empty postedText + obfuscated timestamp) detected via beforeSnapshot.elements
  const foundImageOnly = helpers.findNewlyPublishedPost('', beforeSnapshot);
  assert.equal(foundImageOnly, newPost);
});

test('fb-poster auto-comment: submit button ignores Avatar/GIF/Sticker/Profile buttons and clicks real Komentari submit', () => {
  const { MockElement, doc, helpers } = createMockDomEnv();

  const form = doc.body.appendChild(new MockElement('form'));
  const switcher = form.appendChild(
    new MockElement('div', { role: 'button', 'aria-label': 'Komentari sebagai Toko Kopi' }, '', { top: 10, left: 0, width: 32, height: 32 })
  );
  const commentBox = form.appendChild(
    new MockElement('div', { contenteditable: 'true', role: 'textbox', 'aria-label': 'Tulis komentar...' }, 'Order via WA: https://wa.me/62812', { top: 10, left: 40, width: 300, height: 40 })
  );
  const avatarBtn = form.appendChild(
    new MockElement('div', { role: 'button', 'aria-label': 'Komentari dengan avatar' }, '', { top: 55, left: 40, width: 28, height: 28 })
  );
  const gifBtn = form.appendChild(
    new MockElement('div', { role: 'button', 'aria-label': 'Komentari dengan GIF' }, '', { top: 55, left: 72, width: 28, height: 28 })
  );
  const stickerBtn = form.appendChild(
    new MockElement('div', { role: 'button', 'aria-label': 'Komentari dengan stiker' }, '', { top: 55, left: 104, width: 28, height: 28 })
  );
  const realSubmit = form.appendChild(
    new MockElement('div', { role: 'button', 'aria-label': 'Komentari' }, '', { top: 55, left: 320, width: 28, height: 28 })
  );

  const chosen = helpers.findCommentSubmitButton(commentBox);
  assert.equal(chosen, realSubmit);
  assert.notEqual(chosen, switcher);
  assert.notEqual(chosen, avatarBtn);
  assert.notEqual(chosen, gifBtn);
  assert.notEqual(chosen, stickerBtn);

  // Also works when #focused-state-composer-submit IS the button itself (not just wrapper)
  realSubmit.setAttribute('aria-label', 'Kirim');
  const focusedDirect = form.appendChild(
    new MockElement('div', { id: 'focused-state-composer-submit', role: 'button', 'aria-label': 'Komentari' }, '', { top: 55, left: 350, width: 28, height: 28 })
  );
  assert.equal(helpers.findCommentSubmitButton(commentBox), focusedDirect);
});

test('fb-poster auto-comment: posts comment cleanly when clicking Comment opens a modal dialog', async () => {
  const { MockElement, doc, helpers } = createMockDomEnv();

  const feed = doc.body.appendChild(new MockElement('div', { role: 'feed' }, '', { top: 100, left: 0, width: 600, height: 600 }));
  const article = feed.appendChild(
    new MockElement('div', { 'aria-posinset': '1' }, 'Promo kopi hari ini mantap', { top: 120, left: 0, width: 600, height: 220 })
  );
  article.appendChild(
    new MockElement('a', { href: '/groups/123456/posts/555444333/' }, 'Baru saja', { top: 130, left: 0, width: 50, height: 16 })
  );
  const commentTrigger = article.appendChild(
    new MockElement('div', { role: 'button', 'aria-label': 'Beri komentar' }, 'Komentar', { top: 300, left: 0, width: 100, height: 32 })
  );

  let modalSubmitClicked = false;
  let dialogClosed = false;

  // Clicking "Beri komentar" opens a Facebook post modal dialog (NOT an inline textbox!)
  commentTrigger.addEventListener('click', () => {
    const dialog = doc.body.appendChild(
      new MockElement('div', { role: 'dialog' }, 'Postingan SayNote', { top: 50, left: 100, width: 680, height: 700 })
    );
    const closeBtn = dialog.appendChild(
      new MockElement('div', { role: 'button', 'aria-label': 'Tutup' }, '', { top: 60, left: 740, width: 32, height: 32 })
    );
    closeBtn.addEventListener('click', () => {
      dialogClosed = true;
      doc.body.removeChild(dialog);
    });

    const form = dialog.appendChild(new MockElement('form'));
    const commentBox = form.appendChild(
      new MockElement('div', { contenteditable: 'true', role: 'textbox', 'aria-label': 'Tulis komentar publik...' }, '\u200B', { top: 640, left: 140, width: 500, height: 40 })
    );
    const submitBtn = form.appendChild(
      new MockElement('div', { id: 'focused-state-composer-submit', role: 'button', 'aria-label': 'Komentari', 'aria-disabled': 'true' }, '', { top: 650, left: 650, width: 28, height: 28 })
    );

    // Simulate Facebook Lexical handling paste -> sets text & enables submit button
    commentBox.addEventListener('paste', (e) => {
      const pasted = e.clipboardData?.getData('text/plain') || '';
      commentBox.innerText = pasted;
      submitBtn.setAttribute('aria-disabled', 'false');
    });

    // Simulate submitting comment -> clears box and appends comment article inside dialog
    submitBtn.addEventListener('click', () => {
      modalSubmitClicked = true;
      dialog.appendChild(
        new MockElement('div', { role: 'article', 'aria-label': 'Komentar oleh SayNote' }, commentBox.innerText, { top: 500, left: 140, width: 500, height: 50 })
      );
      commentBox.innerText = '\u200B'; // Lexical leaves ZWSP after clear!
    });
  });

  const res = await helpers.postFirstComment(
    'Promo kopi hari ini mantap',
    '👉 Order cepat: https://wa.me/628123456',
    article,
    null
  );

  assert.equal(res.ok, true);
  assert.equal(modalSubmitClicked, true);
  assert.equal(dialogClosed, true);
  assert.equal(res.postUrl, 'https://www.facebook.com/groups/123456/posts/555444333/');
});

test('fb-poster auto-comment: captures post URL from Facebook toast alert', () => {
  const { MockElement, doc, helpers } = createMockDomEnv();

  const toast = doc.body.appendChild(
    new MockElement('div', { role: 'alert' }, 'Postingan Anda telah dibagikan', { top: 800, left: 20, width: 320, height: 56 })
  );
  toast.appendChild(
    new MockElement('a', { href: 'https://www.facebook.com/groups/123456/posts/777666555/?ref=toast' }, 'Lihat postingan', { top: 815, left: 220, width: 100, height: 24 })
  );

  assert.equal(
    helpers.findToastPostUrl(new Set()),
    'https://www.facebook.com/groups/123456/posts/777666555/'
  );
});

// ==========================================
// WORKER RECOVERY & MULTI-WINDOW NAV TESTS
// ==========================================
test('worker-recovery: matches Facebook destination URLs and distinguishes different groups', () => {
  assert.equal(
    extractFacebookNavKey('https://www.facebook.com/groups/123456/'),
    '/groups/123456||'
  );
  assert.equal(
    isTabAtExpectedDestination(
      'https://www.facebook.com/groups/123456/?ref=direct',
      'https://www.facebook.com/groups/123456/'
    ),
    true
  );
  // Different group must NOT satisfy destination (prevents waitForTabComplete race condition!)
  assert.equal(
    isTabAtExpectedDestination(
      'https://www.facebook.com/groups/111111/',
      'https://www.facebook.com/groups/222222/'
    ),
    false
  );
  // Auth/checkpoint redirects should immediately satisfy wait so login/checkpoint is detected cleanly
  assert.equal(
    isTabAtExpectedDestination(
      'https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2Fgroups%2F222222%2F',
      'https://www.facebook.com/groups/222222/'
    ),
    true
  );
});

test('worker-recovery: classifies transient script errors vs closed tab errors', () => {
  assert.equal(isTransientScriptError('Frame with ID 0 was removed.'), true);
  assert.equal(isTransientScriptError('Cannot access contents of url'), true);
  assert.equal(isTransientScriptError('SCRIPT_NOT_LOADED'), true);
  assert.equal(isTransientScriptError('No tab with id: 42.'), false);

  assert.equal(isTabClosedError('No tab with id: 42.'), true);
  assert.equal(isTabClosedError('Tab posting ditutup secara manual.'), true);
  assert.equal(isTabClosedError('No window with id: 9.'), true);
  assert.equal(isTabClosedError('Kotak tulis tidak ditemukan'), false);
});

test('worker-recovery: plans safe MV3 service-worker recovery across all job states', () => {
  const now = 1_700_000_000_000;

  // 1. Expired waiting_delay resumes immediately
  assert.deepEqual(
    planJobRecovery(
      { status: 'waiting_delay', nextRunAt: now - 2000, currentIndex: 1, queue: [{}, {}] },
      { isProcessingStep: false, hasDelayTimer: false, now }
    ),
    { action: 'resume_delay_now' }
  );

  // 2. Future waiting_delay without in-memory timer (SW restarted) re-arms timer
  assert.deepEqual(
    planJobRecovery(
      { status: 'waiting_delay', nextRunAt: now + 15_000, currentIndex: 1, queue: [{}, {}] },
      { isProcessingStep: false, hasDelayTimer: false, now }
    ),
    { action: 'rearm_delay', remainingMs: 15_000 }
  );

  // 3. Running job interrupted during navigation retries safely
  const retryPlan = planJobRecovery(
    {
      status: 'running',
      currentIndex: 0,
      queue: [{ status: 'posting', stepPhase: 'navigating' }],
    },
    { isProcessingStep: false, now }
  );
  assert.equal(retryPlan.action, 'retry_current');

  // 4. Running job interrupted mid-execution marks unconfirmed (avoids double post) and continues
  const unconfirmedPlan = planJobRecovery(
    {
      status: 'running',
      currentIndex: 0,
      queue: [{ status: 'posting', stepPhase: 'executing' }],
    },
    { isProcessingStep: false, now }
  );
  assert.equal(unconfirmedPlan.action, 'mark_unconfirmed_and_continue');

  // 5. Active in-memory processing does nothing
  assert.deepEqual(
    planJobRecovery(
      { status: 'running', currentIndex: 0, queue: [{ status: 'posting', stepPhase: 'executing' }] },
      { isProcessingStep: true, now }
    ),
    { action: 'none' }
  );
});

// ==========================================
// FULL BACKUP & RESTORE TESTS
// ==========================================
test('backup: round-trips settings, draft text/comment, images, groups, profiles, and campaigns cleanly', () => {
  const sampleImg = {
    id: 'img-1',
    name: 'poster.png',
    type: 'image/png',
    size: 1234,
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    order: 0,
  };

  const payload = buildFullBackupPayload({
    settings: { minDelaySec: 25, maxDelaySec: 50, dedicatedWindow: true, dryRun: false },
    draftText: '{Halo|Hai} grup {{grup}}!',
    draftFirstComment: 'Order via WA: https://wa.me/62812',
    draftEnableFirstComment: true,
    groups: [
      { id: 'g1', name: 'Genshin JB', slug: '327284939353127', url: 'https://www.facebook.com/groups/327284939353127/', selected: true },
      { id: 'g2', name: 'Forum GI', slug: 'forumgi', url: 'https://www.facebook.com/groups/forumgi/', selected: false },
    ],
    groupProfiles: [{ id: 'p1', name: 'Genshin', groupIds: ['g1', 'g-missing'] }],
    campaigns: [
      {
        id: 'c1',
        name: 'Joki Genshin',
        text: 'Rawat akun',
        enableFirstComment: true,
        firstComment: 'DM ya',
        profileId: 'p1',
        groupIds: ['g1'],
        imageCount: 1,
      },
    ],
    draftImages: [sampleImg, { id: 'bad', dataUrl: 'javascript:alert(1)' }],
    campaignImages: { c1: [sampleImg] },
    exportedAt: 1700000000000,
  });

  assert.equal(payload.format, BACKUP_FORMAT);
  assert.equal(payload.draft.images.length, 1);

  const parsed = parseFullBackupPayload(JSON.stringify(payload), {
    minDelaySec: 20,
    maxDelaySec: 45,
    dedicatedWindow: true,
    dryRun: false,
    autoCloseTab: false,
    pauseOnError: false,
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.groupCount, 2);
  assert.equal(parsed.summary.draftImageCount, 1);
  assert.equal(parsed.summary.campaignCount, 1);
  assert.equal(parsed.summary.campaignImageTotal, 1);
  assert.equal(parsed.data.settings.minDelaySec, 25);
  assert.equal(parsed.data.draftText, '{Halo|Hai} grup {{grup}}!');
  assert.equal(parsed.data.draftEnableFirstComment, true);
  assert.deepEqual(parsed.data.groupProfiles[0].groupIds, ['g1']);
  assert.equal(parsed.data.campaigns[0].profileId, 'p1');
  assert.equal(parsed.data.campaignImages.c1.length, 1);

  // Rejects invalid/unrelated JSON files
  assert.equal(parseFullBackupPayload('not-json').ok, false);
  assert.equal(parseFullBackupPayload({ version: 2, groups: [] }).ok, false);
});
