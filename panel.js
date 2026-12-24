import { validateSpintax, countCombinations, generatePreviews } from './lib/spintax.js';
import { parseBulkGroups } from './lib/url-utils.js';
import {
  getAllImages,
  addImages,
  replaceDraftImages,
  removeImage,
  clearImages,
  saveCampaignImages,
  getCampaignImages,
  deleteCampaignImages,
  getAllCampaignMedia,
  replaceAllCampaignMedia,
} from './lib/media-db.js';
import { buildFullBackupPayload, parseFullBackupPayload } from './lib/backup.js';
import {
  createGroupProfile,
  applyGroupProfile,
  updateGroupProfileSelection,
  pruneProfilesByGroups,
  findMatchingProfileId,
  countValidGroupsInProfile,
} from './lib/group-profiles.js';
import {
  createCampaignPreset,
  updateCampaignPreset,
  resolveCampaignGroupSelection,
  migrateLegacyTemplates,
  formatCampaignOptionLabel,
} from './lib/campaigns.js';
import {
  estimatePreLaunch,
  estimateLiveJobEta,
  formatDurationId,
  formatFinishClock,
} from './lib/eta.js';

import {
  DEFAULT_SETTINGS,
  GROUP_COOLDOWN_DAYS,
  countPostsToday,
  findRecentlyPostedGroups,
  getEffectiveDelays,
  migrateSettings,
  normalizeDailyLimit,
} from './lib/safety.js';
import {
  buildPresetChain,
  buildRetryPresets,
  countRepeatedGroups,
  findCampaignByDraft,
  getFollowingCampaigns,
  moveCampaignEarlier,
} from './lib/preset-chain.js';

let state = {
  groups: [],
  groupProfiles: [],
  activeProfileId: '',
  campaigns: [],
  activeCampaignId: '',
  images: [],
  settings: { ...DEFAULT_SETTINGS },
  job: null,
  logs: [],
  postHistory: [],
  presetChain: { enabled: false, excludedIds: [] },
  searchQuery: '',
};

let countdownInterval = null;
let preLaunchEtaInterval = null;
let toastTimer = null;
let draftSaveTimer = null;
let commentSaveTimer = null;

// Keepalive connection to MV3 background worker while panel is open (with auto-reconnect)
let keepalivePort = null;
function connectKeepalive() {
  try {
    keepalivePort = chrome.runtime.connect({ name: 'panel-keepalive' });
    keepalivePort.onMessage.addListener((msg) => {
      if (msg?.type === 'JOB_UPDATED') {
        state.job = msg.job;
        renderJobUI();
      } else if (msg?.type === 'LOGS_UPDATED') {
        state.logs = msg.logs || [];
        renderLogs();
      } else if (msg?.type === 'GROUPS_UPDATED') {
        state.groups = msg.groups || [];
        renderGroupProfiles();
        renderCampaigns();
        renderGroups();
        updateLaunchButton();
      }
    });
    keepalivePort.onDisconnect.addListener(() => {
      keepalivePort = null;
      setTimeout(connectKeepalive, 1000);
    });
  } catch {
    // Extension context invalidated on reload
  }
}
connectKeepalive();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.postHistory) {
    state.postHistory = changes.postHistory.newValue || [];
    renderDailySummary();
  }
});

// DOM Helpers
const $ = (id) => document.getElementById(id);

function showToast(message, type = 'info') {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${type !== 'info' ? `toast-${type}` : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, 4000);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  if (!bytes) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatClock(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
}

function switchTab(tabName) {
  document.querySelector('.app').dataset.tab = tabName;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
}

// ==========================================
// INITIALIZATION
// ==========================================
async function init() {
  const stored = await chrome.storage.local.get([
    'groups',
    'groupProfiles',
    'campaigns',
    'templates',
    'draftText',
    'draftFirstComment',
    'draftEnableFirstComment',
    'settings',
    'job',
    'logs',
    'postHistory',
    'presetChain',
    'activeCampaignId',
  ]);

  state.groups = stored.groups || [];
  state.groupProfiles = pruneProfilesByGroups(stored.groupProfiles || [], state.groups);
  state.activeProfileId = findMatchingProfileId(state.groupProfiles, state.groups);

  // Seamlessly migrate any legacy text-only templates into campaigns
  const legacyTemplates = stored.templates || [];
  state.campaigns = migrateLegacyTemplates(stored.campaigns || [], legacyTemplates);
  if (legacyTemplates.length > 0 && (!stored.campaigns || state.campaigns.length > stored.campaigns.length)) {
    await chrome.storage.local.set({ campaigns: state.campaigns });
  }

  state.settings = migrateSettings(stored.settings);
  state.postHistory = stored.postHistory || [];
  state.presetChain = { ...state.presetChain, ...(stored.presetChain || {}) };
  // The draft survives closing the panel, so remember which preset it belongs to
  state.activeCampaignId =
    stored.activeCampaignId ??
    findCampaignByDraft(state.campaigns, stored.draftText, stored.draftFirstComment)?.id ??
    '';
  state.job = stored.job || null;
  state.logs = stored.logs || [];
  state.images = await getAllImages();

  $('postText').value = stored.draftText || '';
  $('firstCommentText').value = stored.draftFirstComment || '';
  $('enableFirstComment').checked = Boolean(stored.draftEnableFirstComment);
  $('firstCommentBody').classList.toggle('hidden', !$('enableFirstComment').checked);

  syncSettingsInputs();
  renderCampaigns();
  renderSpintaxInfo();
  renderCommentSpintaxInfo();
  renderImages();
  renderGroupProfiles();
  renderGroups();
  renderJobUI();
  renderLogs();
  updateLaunchButton();
  renderPreLaunchEta();

  clearInterval(preLaunchEtaInterval);
  preLaunchEtaInterval = setInterval(renderPreLaunchEta, 15000);

  bindEvents();
}

function bindEvents() {
  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Open in full tab
  $('btnOpenFullTab').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') });
  });

  $('btnGoGroups').addEventListener('click', () => switchTab('groups'));

  // Post text + spintax
  $('postText').addEventListener('input', () => {
    renderSpintaxInfo();
    updateLaunchButton();
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => {
      chrome.storage.local.set({ draftText: $('postText').value });
    }, 250);
  });

  document.querySelectorAll('.chip[data-insert]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const token = chip.dataset.insert;
      const ta = $('postText');
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
      ta.focus();
      const pos = start + token.length;
      ta.setSelectionRange(pos, pos);
      ta.dispatchEvent(new Event('input'));
    });
  });

  $('btnRefreshPreview').addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    $('previewDetails').open = true;
    renderSpintaxInfo();
  });

  // Campaign Presets (Text + First Comment + Photos + Group Profile)
  $('btnToggleCampaignSave').addEventListener('click', openSaveCampaignForm);
  $('btnConfirmSaveCampaign').addEventListener('click', handleConfirmSaveCampaign);
  $('btnCancelSaveCampaign').addEventListener('click', closeSaveCampaignForm);
  $('newCampaignNameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleConfirmSaveCampaign();
    } else if (e.key === 'Escape') {
      closeSaveCampaignForm();
    }
  });
  $('campaignSelect').addEventListener('change', () => {
    handleSelectCampaign($('campaignSelect').value);
  });
  $('btnUpdateCampaign').addEventListener('click', handleUpdateCampaign);
  $('btnDeleteCampaign').addEventListener('click', handleDeleteCampaign);

  // Auto First Comment
  $('enableFirstComment').addEventListener('change', () => {
    const enabled = $('enableFirstComment').checked;
    $('firstCommentBody').classList.toggle('hidden', !enabled);
    chrome.storage.local.set({ draftEnableFirstComment: enabled });
    renderCommentSpintaxInfo();
    updateLaunchButton();
  });

  $('firstCommentText').addEventListener('input', () => {
    renderCommentSpintaxInfo();
    updateLaunchButton();
    clearTimeout(commentSaveTimer);
    commentSaveTimer = setTimeout(() => {
      chrome.storage.local.set({ draftFirstComment: $('firstCommentText').value });
    }, 250);
  });

  document.querySelectorAll('.comment-chip[data-comment-insert]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const token = chip.dataset.commentInsert;
      const ta = $('firstCommentText');
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
      ta.focus();
      const pos = start + token.length;
      ta.setSelectionRange(pos, pos);
      ta.dispatchEvent(new Event('input'));
    });
  });

  // Image upload & drag-drop
  $('imageInput').addEventListener('change', async (e) => {
    await handleFilesAdded(e.target.files);
    e.target.value = '';
  });

  const dropZone = $('dropZone');
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });
  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('dragover');
  });
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    if (e.dataTransfer?.files?.length) {
      await handleFilesAdded(e.dataTransfer.files);
    }
  });

  $('btnClearImages').addEventListener('click', async () => {
    await clearImages();
    state.images = [];
    renderImages();
    updateLaunchButton();
  });

  // Preset chain
  $('enablePresetChain').addEventListener('change', () => {
    state.presetChain.enabled = $('enablePresetChain').checked;
    savePresetChain();
  });

  // Quick dry-run toggle sync
  $('quickDryRun').addEventListener('change', () => {
    state.settings.dryRun = $('quickDryRun').checked;
    saveSettings();
    updateLaunchButton();
  });

  // Group profiles (Compose quick switcher + Groups tab manager)
  $('composeProfileSelect').addEventListener('change', () => {
    handleSelectGroupProfile($('composeProfileSelect').value);
  });
  $('groupProfileSelect').addEventListener('change', () => {
    handleSelectGroupProfile($('groupProfileSelect').value);
  });
  $('btnToggleProfileSave').addEventListener('click', openSaveProfileForm);
  $('btnConfirmSaveProfile').addEventListener('click', handleConfirmSaveProfile);
  $('btnCancelSaveProfile').addEventListener('click', closeSaveProfileForm);
  $('newProfileNameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleConfirmSaveProfile();
    } else if (e.key === 'Escape') {
      closeSaveProfileForm();
    }
  });
  $('btnUpdateProfile').addEventListener('click', handleUpdateGroupProfile);
  $('btnDeleteProfile').addEventListener('click', handleDeleteGroupProfile);

  // Groups tab actions
  $('btnScanGroups').addEventListener('click', handleScanGroups);
  $('btnToggleAddDrawer').addEventListener('click', () => {
    $('addGroupDrawer').classList.toggle('hidden');
  });
  $('btnCloseAddDrawer').addEventListener('click', () => {
    $('addGroupDrawer').classList.add('hidden');
  });
  $('btnImportBulk').addEventListener('click', handleBulkImport);
  $('btnExportJson').addEventListener('click', handleExportGroupsJson);
  $('importJsonInput').addEventListener('change', handleImportGroupsJson);

  $('groupSearch').addEventListener('input', (e) => {
    state.searchQuery = e.target.value.trim().toLowerCase();
    renderGroups();
  });

  $('btnSelectAll').addEventListener('click', () => setFilteredSelection(true));
  $('btnSelectNone').addEventListener('click', () => setFilteredSelection(false));
  $('btnSelectFailed').addEventListener('click', selectFailedGroupsOnly);
  $('btnDeleteAllGroups').addEventListener('click', deleteAllGroups);

  // Settings tab
  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.minDelaySec = Number(btn.dataset.min);
      state.settings.maxDelaySec = Number(btn.dataset.max);
      syncSettingsInputs();
      saveSettings();
      showToast(`Jeda diatur ke ${formatDelayRange()}.`, 'success');
    });
  });

  ['minDelayInput', 'maxDelayInput'].forEach((id) => {
    $(id).addEventListener('change', () => {
      let minVal = Math.max(5, Number($('minDelayInput').value) || DEFAULT_SETTINGS.minDelaySec);
      let maxVal = Math.max(minVal, Number($('maxDelayInput').value) || minVal);
      state.settings.minDelaySec = minVal;
      state.settings.maxDelaySec = maxVal;
      syncSettingsInputs();
      saveSettings();
    });
  });

  // The limit is optional: 0 in settings means it is switched off
  $('enableDailyLimit').addEventListener('change', () => {
    state.settings.dailyLimit = $('enableDailyLimit').checked
      ? normalizeDailyLimit($('dailyLimitInput').value) || DEFAULT_SETTINGS.dailyLimit
      : 0;
    syncSettingsInputs();
    saveSettings();
  });

  $('dailyLimitInput').addEventListener('change', () => {
    state.settings.dailyLimit = normalizeDailyLimit($('dailyLimitInput').value);
    syncSettingsInputs();
    saveSettings();
  });

  $('settingDedicatedWindow').addEventListener('change', () => {
    state.settings.dedicatedWindow = $('settingDedicatedWindow').checked;
    saveSettings();
  });

  $('settingPauseOnError').addEventListener('change', () => {
    state.settings.pauseOnError = $('settingPauseOnError').checked;
    saveSettings();
  });

  $('settingAutoCloseTab').addEventListener('change', () => {
    state.settings.autoCloseTab = $('settingAutoCloseTab').checked;
    saveSettings();
  });

  // Full Backup & Restore (for moving across laptops)
  $('btnExportFullBackup').addEventListener('click', handleExportFullBackup);
  $('importFullBackupInput').addEventListener('change', handleImportFullBackup);

  // Job Controls
  $('btnLaunchPost').addEventListener('click', handleLaunchPost);
  $('btnBannerPause').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'PAUSE_JOB' }));
  $('btnBannerResume').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'RESUME_JOB' }));
  $('btnBannerSkip').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'SKIP_CURRENT' }));
  $('btnBannerSkipPreset').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'SKIP_PRESET' }));
  $('btnBannerStop').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'STOP_JOB' }));
  $('btnRetryFailed').addEventListener('click', handleRetryFailed);
  $('btnClearLogs').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'CLEAR_LOGS' }));
}

// ==========================================
// SPINTAX & TEMPLATES
// ==========================================
function renderSpintaxInfo() {
  const text = $('postText').value;
  const check = validateSpintax(text);
  const errorEl = $('spintaxError');

  if (!check.valid) {
    errorEl.textContent = check.error;
    errorEl.classList.remove('hidden');
    $('comboBadge').textContent = 'Syntax salah';
    $('previewList').innerHTML = '<div class="empty-state">Perbaiki tanda kurung kurawal { } terlebih dahulu.</div>';
    return;
  }

  errorEl.classList.add('hidden');
  const combos = countCombinations(text);
  $('comboBadge').textContent =
    combos > 100000 ? '> 100.000 variasi' : `${combos.toLocaleString('id-ID')} variasi`;

  const sampleGroup = state.groups.find((g) => g.selected)?.name || 'Komunitas Jual Beli';
  const previews = generatePreviews(text, 3, { groupName: sampleGroup });

  if (previews.length === 0) {
    $('previewList').innerHTML = '<div class="empty-state">Ketik teks untuk melihat pratinjau variasi.</div>';
    return;
  }

  $('previewList').innerHTML = previews
    .map(
      (sample) => `<div class="preview-item">${escapeHtml(sample)}</div>`
    )
    .join('');
}

function renderCommentSpintaxInfo() {
  const errorEl = $('commentSpintaxError');
  if (!$('enableFirstComment').checked) {
    errorEl.classList.add('hidden');
    return true;
  }
  const text = $('firstCommentText').value;
  const check = validateSpintax(text);
  if (!check.valid) {
    errorEl.textContent = check.error;
    errorEl.classList.remove('hidden');
    return false;
  }
  errorEl.classList.add('hidden');
  return true;
}

// ==========================================
// CAMPAIGN PRESETS (TEXT + COMMENT + PHOTOS + PROFILE)
// ==========================================
function renderCampaigns() {
  const select = $('campaignSelect');
  select.innerHTML = '<option value="">Pilih preset...</option>';

  for (const camp of state.campaigns) {
    const opt = document.createElement('option');
    opt.value = camp.id;
    opt.textContent = formatCampaignOptionLabel(camp, state.groups, state.groupProfiles);
    select.appendChild(opt);
  }

  if (state.activeCampaignId && state.campaigns.some((c) => c.id === state.activeCampaignId)) {
    select.value = state.activeCampaignId;
  } else {
    select.value = '';
    state.activeCampaignId = '';
  }

  $('btnUpdateCampaign').classList.toggle('hidden', !select.value);
  $('btnDeleteCampaign').classList.toggle('hidden', !select.value);
  renderPresetChain();
}

function setActiveCampaign(campaignId) {
  state.activeCampaignId = campaignId;
  chrome.storage.local.set({ activeCampaignId: campaignId });
}

function savePresetChain() {
  chrome.storage.local.set({ presetChain: state.presetChain });
  renderPresetChain();
  updateLaunchButton();
}

function renderPresetChain() {
  const { enabled, excludedIds } = state.presetChain;
  $('enablePresetChain').checked = enabled;
  const list = $('presetChainList');
  list.classList.toggle('hidden', !enabled);
  list.textContent = '';
  if (!enabled) return;

  const following = getFollowingCampaigns(state.campaigns, state.activeCampaignId);
  if (following.length === 0) {
    list.innerHTML = '<div class="empty-state">Belum ada preset lain. Simpan dulu lewat "+ Simpan baru".</div>';
    return;
  }

  const { presets, skipped } = getPlannedChain();
  following.forEach((camp, idx) => {
    const planned = presets.findIndex((p) => p.campaignId === camp.id);
    const reason = skipped.find((s) => s.campaignId === camp.id)?.reason;

    const row = document.createElement('div');
    row.className = 'chain-item';
    const label = document.createElement('label');
    label.className = 'chain-label';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'group-checkbox';
    box.checked = !excludedIds.includes(camp.id);
    box.addEventListener('change', () => {
      const excluded = new Set(state.presetChain.excludedIds);
      if (box.checked) excluded.delete(camp.id);
      else excluded.add(camp.id);
      state.presetChain.excludedIds = [...excluded];
      savePresetChain();
    });
    const name = document.createElement('span');
    name.className = 'truncate';
    name.textContent = planned > 0 ? `${planned + 1}. ${camp.name}` : camp.name;
    label.append(box, name);

    const info = document.createElement('span');
    info.className = reason ? 'chain-info text-amber' : 'chain-info';
    info.textContent = reason
      ? reason
      : planned > 0
      ? `${presets[planned].groupIds.length} grup`
      : '';

    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'icon-btn chain-up';
    up.textContent = '↑';
    up.title = 'Jalankan lebih awal';
    up.setAttribute('aria-label', `Jalankan ${camp.name} lebih awal`);
    up.disabled = idx === 0;
    up.addEventListener('click', async () => {
      state.campaigns = moveCampaignEarlier(state.campaigns, state.activeCampaignId, camp.id);
      await chrome.storage.local.set({ campaigns: state.campaigns });
      renderCampaigns();
    });

    row.append(label, info, up);
    list.appendChild(row);
  });
}

/** What is in the composer now, followed by the enabled next presets. */
function getPlannedChain() {
  const active = state.campaigns.find((c) => c.id === state.activeCampaignId);
  const comment = $('enableFirstComment').checked ? $('firstCommentText').value : '';
  return buildPresetChain({
    current: {
      name: active?.name || 'Draf di tab Tulis',
      templateText: $('postText').value,
      firstCommentText: comment.trim() ? comment : '',
      groupIds: state.groups.filter((g) => g.selected).map((g) => g.id),
    },
    campaigns: state.campaigns,
    activeCampaignId: state.activeCampaignId,
    enabled: state.presetChain.enabled,
    excludedIds: state.presetChain.excludedIds,
    groups: state.groups,
    profiles: state.groupProfiles,
  });
}

function countPlannedPosts(presets) {
  return presets.reduce((sum, p) => sum + p.groupIds.length, 0);
}

function openSaveCampaignForm() {
  const text = $('postText').value.trim();
  if (!text && state.images.length === 0) {
    showToast('Tulis teks postingan atau unggah foto terlebih dahulu sebelum menyimpan kampanye.', 'warn');
    return;
  }
  $('saveCampaignForm').classList.remove('hidden');
  $('newCampaignNameInput').value = '';
  $('newCampaignNameInput').focus();
}

function closeSaveCampaignForm() {
  $('saveCampaignForm').classList.add('hidden');
  $('newCampaignNameInput').value = '';
}

async function handleConfirmSaveCampaign() {
  const name = $('newCampaignNameInput').value;
  const matchedProfileId =
    state.activeProfileId || findMatchingProfileId(state.groupProfiles, state.groups);

  const res = createCampaignPreset({
    name,
    text: $('postText').value,
    enableFirstComment: $('enableFirstComment').checked,
    firstComment: $('firstCommentText').value,
    profileId: matchedProfileId,
    groups: state.groups,
    imageCount: state.images.length,
  });

  if (!res.ok) {
    showToast(res.error, 'warn');
    return;
  }

  await saveCampaignImages(res.campaign.id, state.images);
  state.campaigns.push(res.campaign); // keeps presets in the order they were made
  setActiveCampaign(res.campaign.id);
  await chrome.storage.local.set({ campaigns: state.campaigns });

  renderCampaigns();
  closeSaveCampaignForm();
  showToast(
    `Kampanye "${res.campaign.name}" tersimpan (${res.campaign.imageCount} foto, ${res.campaign.groupIds.length} grup).`,
    'success'
  );
}

async function handleSelectCampaign(campaignId) {
  if (!campaignId) {
    setActiveCampaign('');
    renderCampaigns();
    updateLaunchButton();
    return;
  }

  const campaign = state.campaigns.find((c) => c.id === campaignId);
  if (!campaign) return;

  setActiveCampaign(campaign.id);

  // 1. Restore caption & first comment
  $('postText').value = campaign.text || '';
  $('firstCommentText').value = campaign.firstComment || '';
  const hasComment = Boolean(campaign.enableFirstComment && (campaign.firstComment || '').trim());
  $('enableFirstComment').checked = hasComment;
  $('firstCommentBody').classList.toggle('hidden', !hasComment);

  await chrome.storage.local.set({
    draftText: $('postText').value,
    draftFirstComment: $('firstCommentText').value,
    draftEnableFirstComment: hasComment,
  });

  // 2. Restore campaign photos into active draft
  const savedImages = await getCampaignImages(campaign.id);
  await replaceDraftImages(savedImages);
  state.images = await getAllImages();

  // 3. Restore group profile / group selection
  const resolved = resolveCampaignGroupSelection(campaign, state.groups, state.groupProfiles);
  state.groups = resolved.groups;
  state.activeProfileId = resolved.activeProfileId || findMatchingProfileId(state.groupProfiles, state.groups);
  await chrome.storage.local.set({ groups: state.groups });

  renderCampaigns();
  renderSpintaxInfo();
  renderCommentSpintaxInfo();
  renderImages();
  renderGroupProfiles();
  renderGroups();
  updateLaunchButton();

  const summaryParts = [];
  if (state.images.length > 0) summaryParts.push(`${state.images.length} foto`);
  if (hasComment) summaryParts.push('+komen pertama');
  summaryParts.push(`${resolved.matchedCount} grup aktif`);
  showToast(`Kampanye "${campaign.name}" dimuat (${summaryParts.join(', ')}).`, 'success');
}

async function handleUpdateCampaign() {
  const campaignId = $('campaignSelect').value;
  if (!campaignId) {
    showToast('Pilih kampanye yang ingin diperbarui terlebih dahulu.', 'warn');
    return;
  }

  const matchedProfileId =
    state.activeProfileId || findMatchingProfileId(state.groupProfiles, state.groups);

  const res = updateCampaignPreset(state.campaigns, campaignId, {
    text: $('postText').value,
    enableFirstComment: $('enableFirstComment').checked,
    firstComment: $('firstCommentText').value,
    profileId: matchedProfileId,
    groups: state.groups,
    imageCount: state.images.length,
  });

  if (!res.ok) {
    showToast(res.error, 'warn');
    return;
  }

  await saveCampaignImages(campaignId, state.images);
  state.campaigns = res.campaigns;
  await chrome.storage.local.set({ campaigns: state.campaigns });
  renderCampaigns();

  const updated = state.campaigns.find((c) => c.id === campaignId);
  showToast(`Kampanye "${updated?.name || ''}" berhasil diperbarui.`, 'success');
}

async function handleDeleteCampaign() {
  const campaignId = $('campaignSelect').value;
  if (!campaignId) {
    showToast('Pilih kampanye yang ingin dihapus terlebih dahulu.', 'warn');
    return;
  }

  const target = state.campaigns.find((c) => c.id === campaignId);
  if (!confirm(`Hapus kampanye "${target?.name || ''}" beserta fotonya?`)) return;
  state.campaigns = state.campaigns.filter((c) => c.id !== campaignId);
  if (state.activeCampaignId === campaignId) {
    setActiveCampaign('');
  }

  await deleteCampaignImages(campaignId);
  await chrome.storage.local.set({ campaigns: state.campaigns });
  renderCampaigns();
  showToast(`Kampanye "${target?.name || ''}" dihapus.`, 'info');
}

// ==========================================
// IMAGES (IndexedDB)
// ==========================================
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function handleFilesAdded(fileList) {
  const files = Array.from(fileList || []).filter((f) => f.type.startsWith('image/'));
  if (files.length === 0) {
    showToast('Hanya file gambar (JPG, PNG, WebP, GIF) yang didukung.', 'warn');
    return;
  }

  const maxImages = 10;
  const remaining = maxImages - state.images.length;
  if (remaining <= 0) {
    showToast(`Maksimal ${maxImages} gambar per postingan.`, 'warn');
    return;
  }

  const slice = files.slice(0, remaining);
  const prepared = [];
  for (const file of slice) {
    const dataUrl = await fileToDataUrl(file);
    prepared.push({
      id: crypto.randomUUID(),
      name: file.name,
      type: file.type,
      size: file.size,
      dataUrl,
    });
  }

  await addImages(prepared);
  state.images = await getAllImages();
  renderImages();
  updateLaunchButton();
  showToast(`${prepared.length} gambar ditambahkan.`, 'success');
}

function renderImages() {
  const totalBytes = state.images.reduce((acc, img) => acc + (img.size || 0), 0);
  $('imageSummary').textContent =
    state.images.length > 0
      ? `${state.images.length} foto (${formatBytes(totalBytes)})`
      : '0 foto';

  $('btnClearImages').classList.toggle('hidden', state.images.length === 0);
  const grid = $('imageGrid');
  grid.classList.toggle('hidden', state.images.length === 0);

  grid.innerHTML = state.images
    .map(
      (img) => `
      <div class="image-thumb" title="${escapeHtml(img.name)}">
        <img src="${img.dataUrl}" alt="${escapeHtml(img.name)}" />
        <button class="image-remove" type="button" data-remove-img="${img.id}" aria-label="Hapus gambar">&times;</button>
      </div>
    `
    )
    .join('');

  grid.querySelectorAll('[data-remove-img]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await removeImage(btn.dataset.removeImg);
      state.images = await getAllImages();
      renderImages();
      updateLaunchButton();
    });
  });
}

// ==========================================
// GROUP PROFILES (PRESETS)
// ==========================================
async function saveGroupProfiles() {
  await chrome.storage.local.set({ groupProfiles: state.groupProfiles });
  renderGroupProfiles();
  renderCampaigns();
}

function renderGroupProfiles() {
  const groupSel = $('groupProfileSelect');
  const composeSel = $('composeProfileSelect');

  const matchingId = findMatchingProfileId(state.groupProfiles, state.groups);
  const currentGroupTabVal = state.activeProfileId || matchingId;

  groupSel.innerHTML = '<option value="">Pilih profil...</option>';
  composeSel.innerHTML = '<option value="">Sesuai centang di tab Grup</option>';

  for (const profile of state.groupProfiles) {
    const count = countValidGroupsInProfile(profile, state.groups);
    const label = `${profile.name} (${count} grup)`;

    const opt1 = document.createElement('option');
    opt1.value = profile.id;
    opt1.textContent = label;
    groupSel.appendChild(opt1);

    const opt2 = document.createElement('option');
    opt2.value = profile.id;
    opt2.textContent = label;
    composeSel.appendChild(opt2);
  }

  if (state.groupProfiles.some((p) => p.id === currentGroupTabVal)) {
    groupSel.value = currentGroupTabVal;
  } else {
    groupSel.value = '';
  }

  if (matchingId && state.groupProfiles.some((p) => p.id === matchingId)) {
    composeSel.value = matchingId;
  } else {
    composeSel.value = '';
  }

  // Show Update and Delete buttons whenever a profile is selected in the Groups tab dropdown
  $('btnUpdateProfile').classList.toggle('hidden', !groupSel.value);
  $('btnDeleteProfile').classList.toggle('hidden', !groupSel.value);
}

async function handleSelectGroupProfile(profileId) {
  if (!profileId) {
    state.activeProfileId = '';
    renderGroupProfiles();
    return;
  }

  const profile = state.groupProfiles.find((p) => p.id === profileId);
  if (!profile) return;

  const { groups: nextGroups, matchedCount } = applyGroupProfile(state.groups, profile);
  state.groups = nextGroups;
  state.activeProfileId = profile.id;

  await chrome.storage.local.set({ groups: state.groups });
  renderGroupProfiles();
  renderGroups();
  updateLaunchButton();
  showToast(`Profil "${profile.name}" dipilih (${matchedCount} grup aktif).`, 'success');
}

function openSaveProfileForm() {
  const selectedCount = state.groups.filter((g) => g.selected).length;
  if (selectedCount === 0) {
    showToast('Centang minimal 1 grup terlebih dahulu untuk disimpan sebagai profil.', 'warn');
    return;
  }
  $('saveProfileForm').classList.remove('hidden');
  $('newProfileNameInput').value = '';
  $('newProfileNameInput').focus();
}

function closeSaveProfileForm() {
  $('saveProfileForm').classList.add('hidden');
  $('newProfileNameInput').value = '';
}

async function handleConfirmSaveProfile() {
  const name = $('newProfileNameInput').value;
  const res = createGroupProfile(name, state.groups);
  if (!res.ok) {
    showToast(res.error, 'warn');
    return;
  }

  state.groupProfiles.unshift(res.profile);
  state.activeProfileId = res.profile.id;
  await saveGroupProfiles();
  closeSaveProfileForm();
  showToast(
    `Profil "${res.profile.name}" tersimpan (${res.profile.groupIds.length} grup).`,
    'success'
  );
}

async function handleUpdateGroupProfile() {
  const profileId = $('groupProfileSelect').value;
  if (!profileId) {
    showToast('Pilih profil yang ingin diperbarui terlebih dahulu.', 'warn');
    return;
  }

  const res = updateGroupProfileSelection(state.groupProfiles, profileId, state.groups);
  if (!res.ok) {
    showToast(res.error, 'warn');
    return;
  }

  state.groupProfiles = res.profiles;
  state.activeProfileId = profileId;
  await saveGroupProfiles();
  const updatedProfile = state.groupProfiles.find((p) => p.id === profileId);
  showToast(
    `Profil "${updatedProfile?.name || ''}" diperbarui (${res.count} grup).`,
    'success'
  );
}

async function handleDeleteGroupProfile() {
  const profileId = $('groupProfileSelect').value;
  if (!profileId) {
    showToast('Pilih profil yang ingin dihapus terlebih dahulu.', 'warn');
    return;
  }

  const target = state.groupProfiles.find((p) => p.id === profileId);
  if (!confirm(`Hapus profil grup "${target?.name || ''}"?`)) return;
  state.groupProfiles = state.groupProfiles.filter((p) => p.id !== profileId);
  if (state.activeProfileId === profileId) {
    state.activeProfileId = '';
  }
  await saveGroupProfiles();
  showToast(`Profil "${target?.name || ''}" dihapus.`, 'info');
}

// ==========================================
// GROUPS MANAGEMENT
// ==========================================
async function saveGroups() {
  state.groupProfiles = pruneProfilesByGroups(state.groupProfiles, state.groups);
  await chrome.storage.local.set({
    groups: state.groups,
    groupProfiles: state.groupProfiles,
  });
  renderGroupProfiles();
  renderCampaigns();
  renderGroups();
  updateLaunchButton();
}

function getFilteredGroups() {
  if (!state.searchQuery) return state.groups;
  return state.groups.filter(
    (g) =>
      g.name.toLowerCase().includes(state.searchQuery) ||
      g.url.toLowerCase().includes(state.searchQuery) ||
      g.slug.toLowerCase().includes(state.searchQuery)
  );
}

function renderStatusBadge(group) {
  if (!group.lastStatus) return '';
  if (group.lastStatus === 'posted') {
    return `<span class="mini-badge badge-ok">Terkirim</span>`;
  }
  if (group.lastStatus === 'pending_approval') {
    return `<span class="mini-badge badge-warn">Menunggu Admin</span>`;
  }
  if (group.lastStatus === 'unconfirmed') {
    return `<span class="mini-badge badge-warn" title="${escapeHtml(group.lastError || '')}">Perlu Dicek</span>`;
  }
  if (group.lastStatus === 'dry_run') {
    return `<span class="mini-badge badge-neutral">Uji Coba OK</span>`;
  }
  if (group.lastStatus === 'failed') {
    return `<span class="mini-badge badge-err" title="${escapeHtml(group.lastError || '')}">Gagal</span>`;
  }
  return '';
}

function renderGroups() {
  const selectedCount = state.groups.filter((g) => g.selected).length;
  $('tabGroupCount').textContent = String(state.groups.length);
  $('selectedGroupsSummary').textContent = `${selectedCount} grup terpilih`;
  $('groupSelectionInfo').textContent = `${selectedCount} / ${state.groups.length} dipilih`;

  const list = $('groupList');
  $('groupTools').classList.toggle('hidden', state.groups.length === 0);
  const filtered = getFilteredGroups();

  if (state.groups.length === 0) {
    list.innerHTML =
      '<p class="empty-state">Belum ada grup. Klik "Scan Grup Saya" untuk mengambil daftar grup Anda, atau tambahkan link grup secara manual.</p>';
    return;
  }

  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-state">Tidak ada grup yang cocok dengan pencarian "${escapeHtml(state.searchQuery)}".</div>`;
    return;
  }

  list.innerHTML = filtered
    .map(
      (g) => `
      <div class="group-item ${g.selected ? 'is-selected' : ''}">
        <input type="checkbox" class="group-checkbox" data-toggle-group="${g.id}" ${g.selected ? 'checked' : ''} />
        <div class="group-info">
          <div class="group-name">${escapeHtml(g.name)}</div>
          <div class="group-meta">
            <a class="group-url truncate" href="${escapeHtml(g.url)}" target="_blank" rel="noopener">${escapeHtml(g.slug)}</a>
            ${renderStatusBadge(g)}
          </div>
        </div>
        <div class="group-actions">
          ${
            g.lastStatus
              ? `<button class="btn-link" type="button" data-check-group="${g.id}" title="${g.lastPostUrl ? 'Buka postingan di Facebook' : 'Buka grup dan verifikasi postingan'}">Cek</button>`
              : ''
          }
          <button class="icon-btn is-danger" type="button" data-delete-group="${g.id}" title="Hapus grup" aria-label="Hapus grup">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>
    `
    )
    .join('');

  list.querySelectorAll('[data-toggle-group]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const target = state.groups.find((g) => g.id === cb.dataset.toggleGroup);
      if (target) {
        target.selected = cb.checked;
        await saveGroups();
      }
    });
  });

  list.querySelectorAll('[data-check-group]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const g = state.groups.find((item) => item.id === btn.dataset.checkGroup);
      if (!g) return;
      handleCheckPost(
        {
          groupId: g.id,
          url: g.url,
          postUrl: g.lastPostUrl || '',
          previewText: g.lastPreviewText || '',
          groupName: g.name,
          status: g.lastStatus || '',
        },
        btn
      );
    });
  });

  list.querySelectorAll('[data-delete-group]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.groups = state.groups.filter((g) => g.id !== btn.dataset.deleteGroup);
      await saveGroups();
    });
  });
}

async function handleScanGroups() {
  const btn = $('btnScanGroups');
  btn.disabled = true;
  const originalText = btn.innerHTML;
  btn.textContent = 'Memindai grup FB...';

  try {
    const res = await chrome.runtime.sendMessage({ type: 'SCAN_MY_GROUPS' });
    if (res?.ok) {
      state.groups = res.groups || state.groups;
      renderGroups();
      updateLaunchButton();
      showToast(`Ditemukan ${res.totalFound} grup (${res.addedCount} grup baru). Centang grup yang ingin diposting.`, 'success');
    } else {
      showToast(res?.message || 'Gagal memindai grup Facebook.', res?.requiresLogin ? 'warn' : 'error');
    }
  } catch (err) {
    showToast(err?.message || 'Terjadi kesalahan saat scan grup.', 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = originalText;
  }
}

async function handleBulkImport() {
  const raw = $('bulkGroupInput').value;
  const { valid, invalid } = parseBulkGroups(raw);

  if (valid.length === 0) {
    showToast('Tidak ada URL grup Facebook yang valid ditemukan.', 'error');
    return;
  }

  const existingSlugs = new Set(state.groups.map((g) => g.slug.toLowerCase()));
  let added = 0;

  for (const item of valid) {
    if (existingSlugs.has(item.slug.toLowerCase())) continue;
    existingSlugs.add(item.slug.toLowerCase());
    state.groups.push({
      id: crypto.randomUUID(),
      name: item.name,
      slug: item.slug,
      url: item.url,
      selected: true,
      lastStatus: null,
      lastPostedAt: null,
      lastError: null,
    });
    added++;
  }

  await saveGroups();
  $('bulkGroupInput').value = '';
  $('addGroupDrawer').classList.add('hidden');

  const invalidNote = invalid.length ? ` (${invalid.length} baris tidak valid dilewati)` : '';
  showToast(`${added} grup baru ditambahkan.${invalidNote}`, 'success');
}

function handleExportGroupsJson() {
  if (state.groups.length === 0) {
    showToast('Daftar grup masih kosong.', 'warn');
    return;
  }
  const idToSlug = new Map(state.groups.map((g) => [g.id, g.slug]));
  const payload = {
    version: 2,
    groups: state.groups.map(({ name, url, slug }) => ({ name, url, slug })),
    profiles: state.groupProfiles.map((p) => ({
      name: p.name,
      groupSlugs: (p.groupIds || []).map((id) => idToSlug.get(id)).filter(Boolean),
    })),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `fb-groups-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function handleImportGroupsJson(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;

  try {
    const text = await file.text();
    const parsed = JSON.parse(text);

    // Support both legacy array format and v2 { groups, profiles } format
    const rawGroups = Array.isArray(parsed) ? parsed : parsed?.groups;
    const rawProfiles = Array.isArray(parsed) ? [] : parsed?.profiles || [];

    if (!Array.isArray(rawGroups)) {
      throw new Error('Format JSON tidak dikenali.');
    }

    const lines = rawGroups
      .map((row) => (row.name && row.url ? `${row.name} | ${row.url}` : row.url || ''))
      .filter(Boolean)
      .join('\n');

    $('bulkGroupInput').value = lines;
    await handleBulkImport();

    if (rawProfiles.length > 0) {
      const slugToId = new Map(state.groups.map((g) => [g.slug.toLowerCase(), g.id]));
      const existingNames = new Set(state.groupProfiles.map((p) => p.name.toLowerCase()));
      let importedProfiles = 0;

      for (const rp of rawProfiles) {
        const pName = String(rp?.name || '').trim();
        if (!pName || existingNames.has(pName.toLowerCase())) continue;
        const matchedIds = (rp.groupSlugs || [])
          .map((s) => slugToId.get(String(s).toLowerCase()))
          .filter(Boolean);
        if (matchedIds.length === 0) continue;

        state.groupProfiles.push({
          id: crypto.randomUUID(),
          name: pName,
          groupIds: Array.from(new Set(matchedIds)),
          updatedAt: Date.now(),
        });
        existingNames.add(pName.toLowerCase());
        importedProfiles++;
      }

      if (importedProfiles > 0) {
        await saveGroupProfiles();
        showToast(`${importedProfiles} profil grup juga ikut diimpor.`, 'success');
      }
    }
  } catch (err) {
    showToast(`Gagal import JSON: ${err.message}`, 'error');
  }
}

async function setFilteredSelection(checked) {
  const filteredIds = new Set(getFilteredGroups().map((g) => g.id));
  for (const g of state.groups) {
    if (filteredIds.has(g.id)) g.selected = checked;
  }
  await saveGroups();
}

async function selectFailedGroupsOnly() {
  let count = 0;
  for (const g of state.groups) {
    const isFailed = g.lastStatus === 'failed';
    g.selected = isFailed;
    if (isFailed) count++;
  }
  await saveGroups();
  showToast(
    count > 0 ? `${count} grup yang gagal dipilih.` : 'Tidak ada grup berstatus gagal.',
    count > 0 ? 'info' : 'warn'
  );
}

async function deleteAllGroups() {
  if (state.groups.length === 0) return;
  if (!confirm(`Hapus semua ${state.groups.length} grup dari daftar?`)) return;
  state.groups = [];
  await saveGroups();
  showToast('Semua grup telah dihapus.', 'info');
}

// ==========================================
// SETTINGS
// ==========================================
function syncSettingsInputs() {
  $('minDelayInput').value = state.settings.minDelaySec;
  $('maxDelayInput').value = state.settings.maxDelaySec;
  $('settingDedicatedWindow').checked = state.settings.dedicatedWindow !== false;
  $('quickDryRun').checked = Boolean(state.settings.dryRun);
  $('settingPauseOnError').checked = Boolean(state.settings.pauseOnError);
  $('settingAutoCloseTab').checked = Boolean(state.settings.autoCloseTab);
  const hasDailyLimit = state.settings.dailyLimit > 0;
  $('enableDailyLimit').checked = hasDailyLimit;
  $('dailyLimitRow').classList.toggle('hidden', !hasDailyLimit);
  // Keep the last number in the field so switching back on restores it
  if (hasDailyLimit) $('dailyLimitInput').value = state.settings.dailyLimit;
  $('delaySummary').textContent = formatDelayRange();
  document.querySelectorAll('.preset-btn').forEach((btn) => {
    const active =
      Number(btn.dataset.min) === state.settings.minDelaySec &&
      Number(btn.dataset.max) === state.settings.maxDelaySec;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  renderDailySummary();
  renderPreLaunchEta();
}

function formatDelayRange() {
  const { minDelaySec, maxDelaySec } = getEffectiveDelays(state.settings);
  const isWholeMinutes = [minDelaySec, maxDelaySec].every((s) => s >= 60 && s < 3600 && s % 60 === 0);
  return isWholeMinutes
    ? `${minDelaySec / 60}–${maxDelaySec / 60} mnt`
    : `${formatDurationId(minDelaySec)} – ${formatDurationId(maxDelaySec)}`;
}

function renderDailySummary() {
  const { dailyLimit } = state.settings;
  const count = countPostsToday(state.postHistory);
  $('dailySummary').textContent = dailyLimit > 0 ? `${count} / ${dailyLimit}` : `${count} postingan`;
}

async function saveSettings() {
  await chrome.storage.local.set({ settings: state.settings });
  $('delaySummary').textContent = formatDelayRange();
  renderPreLaunchEta();
}

// ==========================================
// FULL BACKUP & RESTORE (ALL DATA)
// ==========================================
async function handleExportFullBackup() {
  const btn = $('btnExportFullBackup');
  const origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Menyiapkan backup...';

  try {
    const draftImages = await getAllImages();
    const campaignImages = await getAllCampaignMedia();

    const payload = buildFullBackupPayload({
      settings: state.settings,
      draftText: $('postText').value,
      draftFirstComment: $('firstCommentText').value,
      draftEnableFirstComment: $('enableFirstComment').checked,
      groups: state.groups,
      groupProfiles: state.groupProfiles,
      campaigns: state.campaigns,
      draftImages,
      campaignImages,
    });

    const jsonText = JSON.stringify(payload, null, 2);
    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fb-autopost-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);

    const totalCampImgs = Object.values(campaignImages).reduce((acc, arr) => acc + arr.length, 0);
    showToast(
      `Backup lengkap diunduh (${state.groups.length} grup, ${draftImages.length + totalCampImgs} foto, ${state.campaigns.length} kampanye).`,
      'success'
    );
  } catch (err) {
    showToast(`Gagal membuat backup: ${err?.message || 'Error tidak terduga'}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
  }
}

async function handleImportFullBackup(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;

  try {
    const text = await file.text();
    const res = parseFullBackupPayload(text, DEFAULT_SETTINGS);
    if (!res.ok) {
      showToast(res.error, 'error');
      return;
    }

    const { data, summary } = res;
    data.settings = migrateSettings(data.settings);
    const hasExisting =
      state.groups.length > 0 ||
      state.campaigns.length > 0 ||
      state.images.length > 0 ||
      Boolean($('postText').value.trim());

    if (
      hasExisting &&
      !confirm(
        `Pulihkan backup (${summary.groupCount} grup, ${summary.draftImageCount} foto draft, ${summary.campaignCount} kampanye)? Data saat ini akan diganti dengan isi backup.`
      )
    ) {
      return;
    }

    // 1. Restore chrome.storage.local state
    await chrome.storage.local.set({
      settings: data.settings,
      draftText: data.draftText,
      draftFirstComment: data.draftFirstComment,
      draftEnableFirstComment: data.draftEnableFirstComment,
      groups: data.groups,
      groupProfiles: data.groupProfiles,
      campaigns: data.campaigns,
    });

    // 2. Restore IndexedDB draft & campaign images
    await replaceDraftImages(data.draftImages);
    await replaceAllCampaignMedia(data.campaignImages);

    // 3. Hydrate in-memory UI state
    state.settings = data.settings;
    state.groups = data.groups;
    state.groupProfiles = data.groupProfiles;
    state.activeProfileId = findMatchingProfileId(state.groupProfiles, state.groups);
    state.campaigns = data.campaigns;
    setActiveCampaign(
      findCampaignByDraft(data.campaigns, data.draftText, data.draftFirstComment)?.id || ''
    );
    state.images = await getAllImages();

    $('postText').value = data.draftText;
    $('firstCommentText').value = data.draftFirstComment;
    $('enableFirstComment').checked = data.draftEnableFirstComment;
    $('firstCommentBody').classList.toggle('hidden', !data.draftEnableFirstComment);

    syncSettingsInputs();
    renderCampaigns();
    renderSpintaxInfo();
    renderCommentSpintaxInfo();
    renderImages();
    renderGroupProfiles();
    renderGroups();
    updateLaunchButton();
    renderPreLaunchEta();

    showToast(
      `Backup berhasil dipulihkan: ${summary.groupCount} grup, ${summary.draftImageCount + summary.campaignImageTotal} foto, ${summary.campaignCount} kampanye, teks & pengaturan.`,
      'success'
    );
  } catch (err) {
    showToast(`Gagal memulihkan backup: ${err?.message || 'File tidak dapat dibaca'}`, 'error');
  }
}

// ==========================================
// JOB EXECUTION & LIVE MONITORING
// ==========================================
function isJobActive(job) {
  return job && ['running', 'waiting_delay', 'paused'].includes(job.status);
}

function renderPreLaunchEta() {
  const el = $('preLaunchEtaSummary');
  if (!el) return;

  const selectedCount = state.groups.filter((g) => g.selected).length;
  const plannedCount = countPlannedPosts(getPlannedChain().presets);
  if (selectedCount === 0) {
    el.textContent = '—';
    return;
  }

  const hasFirstComment = Boolean(
    $('enableFirstComment')?.checked && ($('firstCommentText')?.value || '').trim()
  );

  const est = estimatePreLaunch({
    groupCount: plannedCount,
    ...getEffectiveDelays(state.settings),
    imageCount: state.images.length,
    hasFirstComment,
    dryRun: Boolean(state.settings.dryRun),
  });

  const durText = formatDurationId(est.avgSec);
  const clockText = formatFinishClock(est.estimatedFinishAt);
  el.textContent = `${durText}, selesai sekitar ${clockText}`;
}

function updateLaunchButton() {
  const selectedCount = state.groups.filter((g) => g.selected).length;
  const active = isJobActive(state.job);
  const btn = $('btnLaunchPost');
  const label = $('btnLaunchLabel');

  renderPreLaunchEta();

  if (active) {
    btn.disabled = true;
    label.textContent = state.job.status === 'paused' ? 'Antrean Sedang Dijeda' : 'Sedang Memposting...';
    return;
  }

  const hasContent = Boolean($('postText').value.trim()) || state.images.length > 0;
  const spintaxValid = validateSpintax($('postText').value).valid;
  const commentValid =
    !$('enableFirstComment').checked || validateSpintax($('firstCommentText').value).valid;
  btn.disabled = selectedCount === 0 || !hasContent || !spintaxValid || !commentValid;

  renderPresetChain();

  // A disabled button says what is still missing
  if (!hasContent) label.textContent = 'Isi teks atau foto dulu';
  else if (!spintaxValid || !commentValid) label.textContent = 'Perbaiki tanda { } dulu';
  else if (selectedCount === 0) label.textContent = 'Pilih grup dulu';
  if (btn.disabled) return;

  const verb = state.settings.dryRun ? 'Uji Coba' : 'Posting';
  const { presets } = getPlannedChain();
  label.textContent =
    presets.length > 1
      ? `${verb} ${presets.length} Preset (${countPlannedPosts(presets)} postingan)`
      : `${verb} ke ${selectedCount} Grup`;
}

/** Show exactly what will be sent. Dry runs submit nothing, so they skip this. */
function confirmLaunch(presets, skipped = []) {
  if (state.settings.dryRun) return true;

  const total = countPlannedPosts(presets);
  const lines = [`Kirim ${total} postingan ke Facebook?`, ''];
  presets.forEach((p, i) => {
    lines.push(`${i + 1}. ${p.name || 'Postingan'} — ${p.groupIds.length} grup`);
  });
  for (const s of skipped) lines.push(`- "${s.name}" dilewati: ${s.reason}`);

  const { dailyLimit } = state.settings;
  const remaining = Math.max(0, dailyLimit - countPostsToday(state.postHistory));
  if (dailyLimit > 0 && total > remaining) {
    lines.push('', `Sisa batas harian ${remaining} postingan. Setelah itu antrean dijeda.`);
  }
  const targetIds = new Set(presets.flatMap((p) => p.groupIds));
  const recent = findRecentlyPostedGroups(state.groups.filter((g) => targetIds.has(g.id)));
  if (recent.length > 0) {
    lines.push('', `${recent.length} grup sudah diposting dalam ${GROUP_COOLDOWN_DAYS} hari terakhir.`);
  }
  const repeated = countRepeatedGroups(presets);
  if (repeated > 0) {
    lines.push('', `${repeated} grup akan menerima lebih dari 1 postingan dari antrean ini.`);
  }
  return confirm(lines.join('\n'));
}

async function handleLaunchPost() {
  const text = $('postText').value;
  const check = validateSpintax(text);
  if (!check.valid) {
    showToast(check.error, 'error');
    return;
  }

  const firstCommentEnabled = $('enableFirstComment').checked;
  const firstCommentText = firstCommentEnabled ? $('firstCommentText').value : '';
  if (firstCommentEnabled && firstCommentText.trim()) {
    const commentCheck = validateSpintax(firstCommentText);
    if (!commentCheck.valid) {
      showToast(`Komentar pertama: ${commentCheck.error}`, 'error');
      return;
    }
  }

  const selectedIds = state.groups.filter((g) => g.selected).map((g) => g.id);
  if (selectedIds.length === 0) {
    showToast('Pilih minimal 1 grup Facebook terlebih dahulu.', 'warn');
    switchTab('groups');
    return;
  }

  if (!text.trim() && state.images.length === 0) {
    showToast('Isi teks postingan atau tambahkan gambar terlebih dahulu.', 'warn');
    return;
  }

  await chrome.storage.local.set({
    draftText: text,
    draftFirstComment: $('firstCommentText').value,
    draftEnableFirstComment: firstCommentEnabled,
  });

  const { presets, skipped } = getPlannedChain();
  if (!confirmLaunch(presets, skipped)) return;

  const res = await chrome.runtime.sendMessage({
    type: 'START_JOB',
    presets,
    settings: state.settings,
  });

  if (res?.ok) {
    state.job = res.job;
    renderJobUI();
    updateLaunchButton();
    switchTab('activity');
  } else {
    showToast(res?.message || 'Gagal memulai auto-post.', 'error');
  }
}

async function handleRetryFailed() {
  const presets = buildRetryPresets(state.job);
  if (presets.length === 0 || !confirmLaunch(presets)) return;

  const res = await chrome.runtime.sendMessage({
    type: 'START_JOB',
    presets,
    settings: state.settings,
  });

  if (res?.ok) {
    state.job = res.job;
    renderJobUI();
    updateLaunchButton();
    showToast(`Mengulangi posting untuk ${countPlannedPosts(presets)} grup gagal.`, 'info');
  } else {
    showToast(res?.message || 'Gagal mengulangi posting.', 'error');
  }
}

async function handleCheckPost(payload, btnEl) {
  const originalText = btnEl ? btnEl.textContent : 'Cek';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = 'Cek...';
  }

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'CHECK_POST',
      ...payload,
    });

    if (res?.openedDirect) {
      showToast(res.message || 'Membuka postingan di Facebook.', 'info');
    } else if (res?.ok && res.found) {
      showToast(res.message || 'Postingan ditemukan di grup.', 'success');
    } else if (res?.ok) {
      showToast(res.message || 'Postingan belum terlihat di feed atas.', 'warn');
    } else {
      showToast(res?.message || 'Gagal memeriksa postingan.', 'warn');
    }
  } catch (err) {
    showToast(err?.message || 'Gagal memeriksa postingan.', 'error');
  } finally {
    if (btnEl && btnEl.isConnected) {
      btnEl.disabled = false;
      btnEl.textContent = originalText;
    }
  }
}

function renderJobUI() {
  clearInterval(countdownInterval);
  const job = state.job;
  const pill = $('globalStatusPill');
  const banner = $('activeBanner');
  const queueBadge = $('tabQueueBadge');

  if (!job || !job.queue || job.queue.length === 0) {
    pill.textContent = 'Siap';
    pill.className = 'status-pill status-idle';
    banner.classList.add('hidden');
    queueBadge.classList.add('hidden');
    $('activityStatsCard').classList.add('hidden');
    $('btnRetryFailed').classList.add('hidden');
    $('queueList').innerHTML =
      '<div class="empty-state">Belum ada antrean aktif. Pilih grup lalu klik tombol Posting di tab Tulis.</div>';
    updateLaunchButton();
    return;
  }

  const total = job.queue.length;
  const doneCount = job.queue.filter((q) =>
    ['posted', 'pending_approval', 'dry_run', 'failed', 'skipped', 'unconfirmed'].includes(q.status)
  ).length;
  const okCount = job.queue.filter((q) => ['posted', 'dry_run'].includes(q.status)).length;
  const warnCount = job.queue.filter((q) =>
    ['pending_approval', 'unconfirmed'].includes(q.status)
  ).length;
  const failedCount = job.queue.filter((q) => q.status === 'failed').length;
  const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;

  queueBadge.textContent = `${doneCount}/${total}`;
  queueBadge.classList.remove('hidden');

  const active = isJobActive(job);
  banner.classList.toggle('hidden', !active);
  $('activityStatsCard').classList.remove('hidden');
  $('btnRetryFailed').classList.toggle('hidden', active || failedCount === 0);

  $('statOk').textContent = String(okCount);
  $('statWarn').textContent = String(warnCount);
  $('statErr').textContent = String(failedCount);

  const presetCount = job.presets?.length || 0;
  const currentPreset = job.queue[job.currentIndex]?.presetIndex || 0;
  const presetPrefix = presetCount > 1 ? `Preset ${currentPreset + 1}/${presetCount} · ` : '';
  $('btnBannerSkipPreset').classList.toggle('hidden', !active || currentPreset + 1 >= presetCount);

  $('bannerEtaFinish').classList.toggle('hidden', job.status === 'paused');

  const updateLiveEtaUI = () => {
    const now = Date.now();
    const eta = estimateLiveJobEta(job, now);

    if (job.status === 'waiting_delay') {
      const rem = Math.max(0, Math.ceil(((job.nextRunAt || 0) - now) / 1000));
      $('bannerText').textContent = `${presetPrefix}Lanjut dalam ${formatDurationId(rem)}`;
    }

    if (job.status === 'running' || job.status === 'waiting_delay') {
      const remText = `~${formatDurationId(eta.remainingSec)}`;
      const clockText = formatFinishClock(eta.estimatedFinishAt, now);
      $('bannerEtaRemaining').textContent = remText;
      $('bannerEtaClock').textContent = clockText;
      $('statEtaLabel').textContent = 'Selesai';
      $('statEtaVal').textContent = clockText;
    } else if (job.status === 'paused') {
      $('bannerEtaRemaining').textContent = `~${formatDurationId(eta.remainingSec)}`;
      $('statEtaLabel').textContent = 'Sisa';
      $('statEtaVal').textContent = `~${formatDurationId(eta.remainingSec)}`;
    } else {
      const finishedClock = formatFinishClock(job.finishedAt || now, now);
      const elapsedSec =
        job.startedAt && job.finishedAt ? Math.max(1, Math.round((job.finishedAt - job.startedAt) / 1000)) : 0;
      $('statEtaLabel').textContent = job.status === 'stopped' ? 'Berhenti' : `Selesai ${finishedClock}`;
      $('statEtaVal').textContent = elapsedSec > 0 ? formatDurationId(elapsedSec) : finishedClock;
    }
  };

  if (job.status === 'running') {
    pill.textContent = 'Berjalan';
    pill.className = 'status-pill status-running';
    $('bannerPulse').className = 'pulse-dot';
    $('bannerProgress').classList.add('is-active');
    const curr = job.queue[job.currentIndex];
    $('bannerText').textContent = curr ? `${presetPrefix}Memposting: ${curr.name}` : 'Memproses...';
    $('btnBannerPause').classList.remove('hidden');
    $('btnBannerResume').classList.add('hidden');
    $('bannerPauseReason').classList.add('hidden');
    updateLiveEtaUI();
    countdownInterval = setInterval(updateLiveEtaUI, 1000);
  } else if (job.status === 'waiting_delay') {
    pill.textContent = 'Jeda Aman';
    pill.className = 'status-pill status-waiting';
    $('bannerPulse').className = 'pulse-dot waiting';
    $('bannerProgress').classList.add('is-active');
    $('btnBannerPause').classList.remove('hidden');
    $('btnBannerResume').classList.add('hidden');
    $('bannerPauseReason').classList.add('hidden');
    updateLiveEtaUI();
    countdownInterval = setInterval(updateLiveEtaUI, 500);
  } else if (job.status === 'paused') {
    pill.textContent = 'Dijeda';
    pill.className = 'status-pill status-paused';
    $('bannerPulse').className = 'pulse-dot paused';
    $('bannerProgress').classList.remove('is-active');
    $('bannerText').textContent = 'Antrean dijeda';
    $('btnBannerPause').classList.add('hidden');
    $('btnBannerResume').classList.remove('hidden');
    if (job.pauseReason) {
      $('bannerPauseReason').textContent = job.pauseReason;
      $('bannerPauseReason').classList.remove('hidden');
    } else {
      $('bannerPauseReason').classList.add('hidden');
    }
    updateLiveEtaUI();
  } else if (job.status === 'completed') {
    pill.textContent = 'Selesai';
    pill.className = 'status-pill status-running';
    $('bannerProgress').classList.remove('is-active');
    updateLiveEtaUI();
  } else if (job.status === 'stopped') {
    pill.textContent = 'Dihentikan';
    pill.className = 'status-pill status-idle';
    $('bannerProgress').classList.remove('is-active');
    updateLiveEtaUI();
  }

  $('bannerCounter').textContent = `${doneCount}/${total}`;
  $('bannerProgress').style.width = `${pct}%`;

  // Render queue items
  const statusMap = {
    pending: { label: 'Menunggu', cls: 'badge-neutral' },
    posting: { label: 'Memposting...', cls: 'badge-ok' },
    posted: { label: 'Terkirim', cls: 'badge-ok' },
    pending_approval: { label: 'Menunggu Admin', cls: 'badge-warn' },
    unconfirmed: { label: 'Perlu Dicek', cls: 'badge-warn' },
    dry_run: { label: 'Uji Coba OK', cls: 'badge-ok' },
    failed: { label: 'Gagal', cls: 'badge-err' },
    skipped: { label: 'Dilewati', cls: 'badge-neutral' },
  };

  const isMultiPreset = presetCount > 1;
  $('queueList').innerHTML = job.queue
    .map((item, idx) => {
      const st = statusMap[item.status] || statusMap.pending;
      const canCheck =
        Boolean(item.url || item.postUrl) &&
        !['pending', 'posting'].includes(item.status);
      const checkTitle = item.postUrl
        ? 'Buka postingan langsung di Facebook'
        : 'Buka grup & cek apakah postingan sudah terbit';
      const presetIndex = item.presetIndex || 0;
      const startsPreset =
        isMultiPreset && (idx === 0 || (job.queue[idx - 1].presetIndex || 0) !== presetIndex);
      // "Menunggu antrean" only repeats the badge
      const showMessage = item.message && item.message !== 'Menunggu antrean';
      return `
        ${
          startsPreset
            ? `<div class="queue-heading truncate">Preset ${presetIndex + 1}: ${escapeHtml(job.presets[presetIndex]?.name || '')}</div>`
            : ''
        }
        <div class="queue-item status-${escapeHtml(item.status || 'pending')}">
          <div class="queue-item-top">
            <span class="queue-num tabular">${idx + 1}</span>
            <span class="queue-name truncate" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
            <span class="mini-badge ${st.cls}">${st.label}</span>
            ${
              canCheck
                ? `<button class="btn-link" type="button" data-check-queue="${idx}" title="${checkTitle}">Cek</button>`
                : ''
            }
          </div>
          ${showMessage ? `<div class="queue-msg">${escapeHtml(item.message)}</div>` : ''}
        </div>
      `;
    })
    .join('');

  $('queueList')
    .querySelectorAll('[data-check-queue]')
    .forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.checkQueue);
        const item = state.job?.queue?.[idx];
        if (!item) return;
        handleCheckPost(
          {
            groupId: item.id,
            queueIndex: idx,
            url: item.url,
            postUrl: item.postUrl || '',
            previewText: item.previewText || '',
            groupName: item.name,
            status: item.status,
          },
          btn
        );
      });
    });

  updateLaunchButton();
}

function renderLogs() {
  const list = $('logList');
  if (!state.logs || state.logs.length === 0) {
    list.innerHTML = '<div class="empty-state">Belum ada catatan aktivitas.</div>';
    return;
  }

  list.innerHTML = state.logs
    .map((entry) => {
      const hasCheckTarget = Boolean(entry.meta?.url || entry.meta?.postUrl);
      const checkTitle = entry.meta?.postUrl
        ? 'Buka postingan di Facebook'
        : 'Buka grup & cek postingan';
      return `
      <div class="log-item log-${escapeHtml(entry.level || 'info')}">
        <span class="log-time tabular">${formatClock(entry.time)}</span>
        <span class="log-text">${escapeHtml(entry.text)}</span>
        ${
          hasCheckTarget
            ? `<button class="btn-link" type="button" data-check-log="${escapeHtml(entry.id)}" title="${checkTitle}">Cek</button>`
            : ''
        }
      </div>
    `;
    })
    .join('');

  list.querySelectorAll('[data-check-log]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const entry = state.logs.find((l) => l.id === btn.dataset.checkLog);
      if (!entry?.meta) return;
      handleCheckPost(
        {
          groupId: entry.meta.groupId || '',
          logId: entry.id,
          url: entry.meta.url || '',
          postUrl: entry.meta.postUrl || '',
          previewText: entry.meta.previewText || '',
          groupName: entry.meta.groupName || 'Grup Facebook',
          status: entry.meta.status || '',
        },
        btn
      );
    });
  });
}

init();
