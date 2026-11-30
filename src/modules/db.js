/**
 * Base de données locale IndexedDB (100 % hors-ligne sur le téléphone).
 * Stores :
 * - events   : tous les pointages scellés
 * - photos   : clichés originaux (Blob) + métadonnées EXIF + SHA-256
 * - settings : configuration applicative & paramètres Google Drive
 */

import { DEFAULT_SETTINGS } from './constants.js';
import { parseTimestampMs } from './csv_io.js';

const DB_NAME = 'pointage_prudhommes_mobile_v1';
const DB_VERSION = 2;

let dbPromise = null;

export function makeEventKey(ev) {
  return `${String(ev?.dateHeure || '').trim()}|${String(ev?.action || '').trim()}|${String(ev?.detail || '').trim()}`;
}

export function openDB() {
  if (dbPromise) return dbPromise;
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    navigator.storage.persist().catch(() => {});
  }
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('events')) {
        const store = db.createObjectStore('events', { keyPath: 'id' });
        store.createIndex('by_date', 'date', { unique: false });
        store.createIndex('by_hash', 'hash', { unique: false });
        store.createIndex('by_synced', 'synced', { unique: false });
      }
      if (!db.objectStoreNames.contains('photos')) {
        const pStore = db.createObjectStore('photos', { keyPath: 'name' });
        pStore.createIndex('by_hash', 'hash', { unique: false });
        pStore.createIndex('by_synced', 'synced', { unique: false });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('tombstones')) {
        db.createObjectStore('tombstones', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// --- SETTINGS ---
export async function getSettings() {
  const db = await openDB();
  const tx = db.transaction('settings', 'readonly');
  const all = await reqPromise(tx.objectStore('settings').getAll());
  const merged = { ...DEFAULT_SETTINGS };
  for (const item of all) {
    merged[item.key] = item.value;
  }
  return merged;
}

export async function saveSettings(partial) {
  const db = await openDB();
  const tx = db.transaction('settings', 'readwrite');
  const store = tx.objectStore('settings');
  for (const [key, value] of Object.entries(partial)) {
    store.put({ key, value });
  }
  await txDone(tx);
  return getSettings();
}

// --- EVENTS ---
export async function getAllEvents() {
  const db = await openDB();
  const tx = db.transaction('events', 'readonly');
  const rows = await reqPromise(tx.objectStore('events').getAll());
  rows.sort((a, b) => parseTimestampMs(a.dateHeure) - parseTimestampMs(b.dateHeure));
  return rows;
}

export async function putEvent(eventObj) {
  const db = await openDB();
  const tx = db.transaction('events', 'readwrite');
  tx.objectStore('events').put(eventObj);
  await txDone(tx);
  return eventObj;
}

export async function putManyEvents(eventsList) {
  const db = await openDB();
  const tx = db.transaction('events', 'readwrite');
  const store = tx.objectStore('events');
  for (const ev of eventsList) {
    store.put(ev);
  }
  await txDone(tx);
}

// --- TOMBSTONES (ANTI-RÉSURRECTION LORS DES SYNCHROS DRIVE) ---
export async function addTombstone(eventObj, reason = 'Suppression locale') {
  if (!eventObj?.dateHeure || !eventObj?.action) return;
  const key = makeEventKey(eventObj);
  const db = await openDB();
  const tx = db.transaction('tombstones', 'readwrite');
  tx.objectStore('tombstones').put({
    key,
    dateHeure: eventObj.dateHeure,
    action: eventObj.action,
    detail: eventObj.detail || '',
    reason,
    deletedAt: new Date().toISOString()
  });
  await txDone(tx);
}

export async function getTombstonesSet() {
  const db = await openDB();
  if (!db.objectStoreNames.contains('tombstones')) return new Set();
  const tx = db.transaction('tombstones', 'readonly');
  const keys = await reqPromise(tx.objectStore('tombstones').getAllKeys());
  return new Set(keys);
}

export async function deleteEventById(id) {
  const db = await openDB();
  const txRead = db.transaction('events', 'readonly');
  const existing = await reqPromise(txRead.objectStore('events').get(id));
  const tx = db.transaction(['events', 'tombstones'], 'readwrite');
  tx.objectStore('events').delete(id);
  if (existing) {
    tx.objectStore('tombstones').put({
      key: makeEventKey(existing),
      dateHeure: existing.dateHeure,
      action: existing.action,
      detail: existing.detail || '',
      reason: 'Suppression événement',
      deletedAt: new Date().toISOString()
    });
  }
  await txDone(tx);
}

export async function deleteEventsByDate(dateStr) {
  const all = await getAllEvents();
  const targets = all.filter((e) => e.date === dateStr);
  const db = await openDB();
  const tx = db.transaction(['events', 'photos', 'tombstones'], 'readwrite');
  const evStore = tx.objectStore('events');
  const phStore = tx.objectStore('photos');
  const tbStore = tx.objectStore('tombstones');
  const nowIso = new Date().toISOString();
  for (const ev of targets) {
    evStore.delete(ev.id);
    tbStore.put({
      key: makeEventKey(ev),
      dateHeure: ev.dateHeure,
      action: ev.action,
      detail: ev.detail || '',
      reason: `Suppression journée ${dateStr}`,
      deletedAt: nowIso
    });
    if (ev.photoName) {
      phStore.delete(ev.photoName);
    }
  }
  await txDone(tx);
  return targets.length;
}

export async function clearAllData() {
  const db = await openDB();
  const tx = db.transaction(['events', 'photos'], 'readwrite');
  tx.objectStore('events').clear();
  tx.objectStore('photos').clear();
  await txDone(tx);
}

export async function hasHashInEvents(hash) {
  if (!hash) return false;
  const all = await getAllEvents();
  const h = hash.toLowerCase();
  return all.some((e) => (e.hash || '').toLowerCase() === h);
}

// --- PHOTOS ---
export async function putPhoto(photoRecord) {
  // photoRecord: { name, blob, hash, date, exifDate, size, synced, driveFileId? }
  const db = await openDB();
  const tx = db.transaction('photos', 'readwrite');
  tx.objectStore('photos').put(photoRecord);
  await txDone(tx);
  return photoRecord;
}

export async function getPhoto(name) {
  if (!name) return null;
  const db = await openDB();
  const tx = db.transaction('photos', 'readonly');
  return reqPromise(tx.objectStore('photos').get(name));
}

export async function getPhotoByHash(hash) {
  if (!hash) return null;
  const db = await openDB();
  const tx = db.transaction('photos', 'readonly');
  const idx = tx.objectStore('photos').index('by_hash');
  return reqPromise(idx.get(hash));
}

function extractTsFromFilenameMs(filename) {
  if (!filename) return 0;
  const base = String(filename).split('/').pop();
  const m1 = base.match(/(\d{4})[-_](\d{2})[-_](\d{2})[-_T\s]+(\d{2})[hH:._-](\d{2})(?:[mM:._-](\d{2}))?/);
  if (m1) {
    return Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]), Number(m1[4]), Number(m1[5]), Number(m1[6] || 0));
  }
  const m2 = base.match(/(\d{4})(\d{2})(\d{2})[-_T\s]+(\d{2})(\d{2})(\d{2})/);
  if (m2) {
    return Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]), Number(m2[4]), Number(m2[5]), Number(m2[6]));
  }
  return 0;
}

/**
 * Recherche intelligente d'une photo en base locale :
 * 1. Nom exact
 * 2. Empreinte SHA-256 identique
 * 3. Correspondance par horodatage proche (±3 min le même jour — rattrape le décalage EXIF/Telegram)
 */
export async function findPhotoLocal(name, hash = '', dateHeure = '') {
  if (name) {
    const exact = await getPhoto(name);
    if (exact?.blob) return exact;
  }
  if (hash) {
    const byHash = await getPhotoByHash(hash);
    if (byHash?.blob) return byHash;
  }

  const targetMs = extractTsFromFilenameMs(name) || parseTimestampMs(dateHeure);
  if (!targetMs) return null;

  const all = await getAllPhotosMeta();
  const targetDay = new Date(targetMs).toISOString().slice(0, 10);
  let bestMeta = null;
  let bestDiff = 180000; // 3 minutes max

  for (const rec of all) {
    if (!rec?.hasBlob) continue;
    const recMs = extractTsFromFilenameMs(rec.name) || parseTimestampMs(rec.exifDate);
    if (!recMs) continue;
    if (new Date(recMs).toISOString().slice(0, 10) !== targetDay) continue;
    const diff = Math.abs(recMs - targetMs);
    if (diff <= bestDiff) {
      bestDiff = diff;
      bestMeta = rec;
    }
  }
  return bestMeta ? getPhoto(bestMeta.name) : null;
}

/**
 * Retourne les métadonnées légères de toutes les photos SANS charger les Blobs en mémoire RAM
 * (évite les crashs OOM sur Android au-delà de 200+ photos).
 */
export async function getAllPhotosMeta() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('photos', 'readonly');
    const store = tx.objectStore('photos');
    const items = [];
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = (e) => {
      const cursor = e.target.result;
      if (!cursor) {
        resolve(items);
        return;
      }
      const val = cursor.value || {};
      items.push({
        name: val.name,
        driveName: val.driveName || '',
        hash: val.hash || '',
        date: val.date || '',
        exifDate: val.exifDate || '',
        size: val.size || (val.blob ? val.blob.size : 0),
        mimeType: val.mimeType || (val.blob ? val.blob.type : ''),
        synced: Boolean(val.synced),
        driveFileId: val.driveFileId || '',
        hasBlob: Boolean(val.blob)
      });
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
}

export async function getPhotoNamesSet() {
  const db = await openDB();
  const tx = db.transaction('photos', 'readonly');
  const keys = await reqPromise(tx.objectStore('photos').getAllKeys());
  return new Set(keys);
}

export async function getPendingSyncCounts() {
  const [events, photos] = await Promise.all([getAllEvents(), getAllPhotosMeta()]);
  return {
    pendingEvents: events.filter((e) => !e.synced).length,
    pendingPhotos: photos.filter((p) => !p.synced).length,
    totalEvents: events.length,
    totalPhotos: photos.length
  };
}
