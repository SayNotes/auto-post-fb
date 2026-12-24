/**
 * Runs the real background.js against a fake Chrome, for the queue behaviour tests.
 * Time runs SPEED times faster, so safety delays do not have to be waited out.
 */
const SPEED = 40;
const realNow = Date.now.bind(Date);
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const T0 = realNow();
Date.now = () => T0 + (realNow() - T0) * SPEED;
globalThis.setTimeout = (fn, ms = 0, ...a) => realSetTimeout(fn, ms / SPEED, ...a);
globalThis.setInterval = (fn, ms = 0, ...a) => realSetInterval(fn, ms / SPEED, ...a);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const event = () => ({ addListener() {}, removeListener() {} });
export const groupUrl = (id) => `https://www.facebook.com/groups/${id}/`;
const PANEL = { url: 'chrome-extension://abc/panel.html' };
export const PAGE = { url: groupUrl('AAA') };
let bootCount = 0;

/** onPage(ctx) plays the role of fb-poster.js; ctx.submit() asks permission, then "clicks" Post. */
export async function boot({ onPage, navMs = 100, store = {}, draft = [], campaignMedia = {}, savedMedia = new Map() } = {}) {
  const env = { posts: [], runs: 0, navMs, stuck: false, redirects: {}, draft, notices: [], store };
  const tabs = new Map();
  let nextTabId = 1;
  let onMessage;

  store.groups ??= ['AAA', 'BBB', 'CCC'].map((id) => ({ id, name: id, slug: id, url: groupUrl(id) }));
  const media = {
    draft_images: () => env.draft,
    campaign_media: (id) => (campaignMedia[id] ? { campaignId: id, images: campaignMedia[id] } : undefined),
  };
  const jobMedia = savedMedia; // IndexedDB outlives the worker
  env.savedMedia = savedMedia;
  const request = (value) => {
    const req = {};
    realSetTimeout(() => {
      req.result = structuredClone(value);
      req.onsuccess?.();
    });
    return req;
  };
  const objectStore = (name) => ({
    getAll: () => request(media[name]()),
    get: (key) => request(name === 'job_media' ? jobMedia.get(key) : media[name](key)),
    clear: () => jobMedia.clear(),
    put: (row) => jobMedia.set(row.key, structuredClone(row)),
  });
  globalThis.indexedDB = {
    open: () => {
      const req = {};
      realSetTimeout(() => {
        req.result = {
          transaction: (name) => {
            const tx = { objectStore: () => objectStore(name) };
            realSetTimeout(() => tx.oncomplete?.(), 1);
            return tx;
          },
        };
        req.onsuccess();
      });
      return req;
    },
  };

  const navigate = (tab, url) => {
    tab.status = 'loading';
    if (env.stuck) return;
    setTimeout(() => {
      tab.url = env.redirects[url] || url;
      tab.status = 'complete';
    }, env.navMs);
  };
  const send = (msg, sender = PANEL) => new Promise((resolve) => onMessage(msg, sender, resolve));

  globalThis.chrome = {
    runtime: {
      onInstalled: event(),
      onStartup: event(),
      onConnect: event(),
      onMessage: { addListener: (fn) => (onMessage = fn) },
      getURL: (p) => p,
    },
    notifications: { create: async (n) => env.notices.push(n) },
    alarms: { onAlarm: event(), create: async () => {}, clear: async () => {} },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of [].concat(keys)) if (k in store) out[k] = structuredClone(store[k]);
          return out;
        },
        set: async (values) => void Object.assign(store, structuredClone(values)),
      },
    },
    windows: {
      get: async (id) => ({ id, type: 'normal', state: 'normal' }),
      update: async () => {},
      getAll: async () => [],
      create: async ({ url }) => {
        const tab = { id: nextTabId++, windowId: 1, url: 'about:blank' };
        tabs.set(tab.id, tab);
        navigate(tab, url);
        return { id: 1, tabs: [tab] };
      },
    },
    tabs: {
      onUpdated: event(),
      onRemoved: event(),
      get: async (id) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        return { ...tabs.get(id) };
      },
      create: async ({ url, windowId }) => {
        const tab = { id: nextTabId++, windowId, url: 'about:blank' };
        tabs.set(tab.id, tab);
        navigate(tab, url);
        return { ...tab };
      },
      update: async (id, props) => {
        if (props.url) navigate(tabs.get(id), props.url);
      },
      remove: async () => {},
    },
    scripting: {
      executeScript: async ({ target, files, args }) => {
        if (files) return [{}];
        const payload = args[0];
        const page = tabs.get(target.tabId).url.split('/')[4];
        const ctx = {
          run: ++env.runs,
          page,
          payload,
          submit: async () => {
            const res = await send({ ...payload, type: 'CONFIRM_SUBMIT' }, PAGE);
            if (res.allow) {
              env.posts.push({ page, text: payload.text, img: payload.images.map((i) => i.name).join() });
            }
            return res.allow;
          },
        };
        return [{ result: await onPage(ctx) }];
      },
    },
  };

  await import(`../../background.js?boot=${++bootCount}`);
  env.send = send;
  env.job = () => store.job;
  env.statuses = () => store.job.queue.map((q) => `${q.id}=${q.status}`).join(' ');
  env.start = (presets, settings = {}) =>
    send({ type: 'START_JOB', presets, settings: { settingsVersion: 2, minDelaySec: 3, maxDelaySec: 3, ...settings } });
  env.until = async (check, label = 'kondisi') => {
    const deadline = realNow() + 8000;
    while (!check()) {
      if (realNow() > deadline) throw new Error(`Timeout menunggu ${label}: ${JSON.stringify(store.job)}`);
      await new Promise((r) => realSetTimeout(r, 2));
    }
  };
  env.finished = () => env.until(() => ['completed', 'stopped'].includes(store.job?.status), 'antrean selesai');
  return env;
}

export const DENIED = { ok: false, code: 'SUBMIT_DENIED', message: 'dibatalkan' };
export const POSTED = { ok: true, status: 'posted', message: 'ok' };
export const postNormally = async (ctx) => ((await ctx.submit()) ? POSTED : DENIED);
export const one = (groupIds, templateText = 'Halo') => [{ name: 'P', templateText, groupIds }];
