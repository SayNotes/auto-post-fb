/**
 * IndexedDB storage for draft images and saved Campaign Preset images.
 * Shared across the Side Panel and MV3 background service worker (same origin).
 */

const DB_NAME = 'fb_autopost_media_db';
const DB_VERSION = 3;
const DRAFT_STORE = 'draft_images';
const CAMPAIGN_MEDIA_STORE = 'campaign_media';
const JOB_MEDIA_STORE = 'job_media';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DRAFT_STORE)) {
        db.createObjectStore(DRAFT_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(CAMPAIGN_MEDIA_STORE)) {
        db.createObjectStore(CAMPAIGN_MEDIA_STORE, { keyPath: 'campaignId' });
      }
      if (!db.objectStoreNames.contains(JOB_MEDIA_STORE)) {
        db.createObjectStore(JOB_MEDIA_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Never block a future schema upgrade from another extension page
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getAllImages() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readonly');
    const req = tx.objectStore(DRAFT_STORE).getAll();
    req.onsuccess = () => {
      const rows = (req.result || []).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      resolve(rows);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function addImages(items) {
  const existing = await getAllImages();
  let nextOrder = existing.length
    ? Math.max(...existing.map((item) => item.order ?? 0)) + 1
    : 0;

  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readwrite');
    const store = tx.objectStore(DRAFT_STORE);

    for (const item of items) {
      store.put({
        id: item.id || crypto.randomUUID(),
        name: item.name || 'image.png',
        type: item.type || 'image/png',
        size: item.size || 0,
        dataUrl: item.dataUrl,
        addedAt: item.addedAt || Date.now(),
        order: nextOrder++,
      });
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function replaceDraftImages(items) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readwrite');
    const store = tx.objectStore(DRAFT_STORE);
    store.clear();

    (items || []).forEach((item, idx) => {
      store.put({
        id: item.id || crypto.randomUUID(),
        name: item.name || 'image.png',
        type: item.type || 'image/png',
        size: item.size || 0,
        dataUrl: item.dataUrl,
        addedAt: item.addedAt || Date.now(),
        order: idx,
      });
    });

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function removeImage(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readwrite');
    tx.objectStore(DRAFT_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearImages() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readwrite');
    tx.objectStore(DRAFT_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveCampaignImages(campaignId, images) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CAMPAIGN_MEDIA_STORE, 'readwrite');
    tx.objectStore(CAMPAIGN_MEDIA_STORE).put({
      campaignId,
      images: (images || []).map((img, idx) => ({
        id: img.id || crypto.randomUUID(),
        name: img.name || 'image.png',
        type: img.type || 'image/png',
        size: img.size || 0,
        dataUrl: img.dataUrl,
        order: idx,
      })),
      updatedAt: Date.now(),
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getCampaignImages(campaignId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CAMPAIGN_MEDIA_STORE, 'readonly');
    const req = tx.objectStore(CAMPAIGN_MEDIA_STORE).get(campaignId);
    req.onsuccess = () => resolve(req.result?.images || []);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteCampaignImages(campaignId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CAMPAIGN_MEDIA_STORE, 'readwrite');
    tx.objectStore(CAMPAIGN_MEDIA_STORE).delete(campaignId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAllCampaignMedia() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CAMPAIGN_MEDIA_STORE, 'readonly');
    const req = tx.objectStore(CAMPAIGN_MEDIA_STORE).getAll();
    req.onsuccess = () => {
      const map = {};
      for (const row of req.result || []) {
        if (row && row.campaignId && Array.isArray(row.images)) {
          map[row.campaignId] = row.images;
        }
      }
      resolve(map);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function replaceAllCampaignMedia(campaignMediaMap = {}) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CAMPAIGN_MEDIA_STORE, 'readwrite');
    const store = tx.objectStore(CAMPAIGN_MEDIA_STORE);
    store.clear();

    for (const [campaignId, images] of Object.entries(campaignMediaMap || {})) {
      if (!campaignId || !Array.isArray(images) || images.length === 0) continue;
      store.put({
        campaignId,
        images: images.map((img, idx) => ({
          id: img.id || crypto.randomUUID(),
          name: img.name || 'image.png',
          type: img.type || 'image/png',
          size: img.size || 0,
          dataUrl: img.dataUrl,
          order: idx,
        })),
        updatedAt: Date.now(),
      });
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Freeze the photos of a queue when it starts, so later draft edits cannot change it.
 * Replaces the snapshot of the previous queue. entries: [{ key, images }]
 */
export async function replaceJobMedia(entries) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(JOB_MEDIA_STORE, 'readwrite');
    const store = tx.objectStore(JOB_MEDIA_STORE);
    store.clear();
    for (const { key, images } of entries || []) {
      store.put({ key, images: images || [] });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Returns null when no snapshot exists for this key. */
export async function getJobMedia(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(JOB_MEDIA_STORE, 'readonly');
    const req = tx.objectStore(JOB_MEDIA_STORE).get(key);
    req.onsuccess = () => resolve(req.result?.images || null);
    req.onerror = () => reject(req.error);
  });
}
