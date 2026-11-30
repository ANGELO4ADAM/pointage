/**
 * Moteur de synchronisation bidirectionnelle vers Google Drive (15 Go gratuits)
 * via Google Apps Script (script.google.com — 0 EUR, sans Google Cloud Console).
 *
 * Fonctionnalités :
 * - Fusion bidirectionnelle sécurisée de pointage.csv (aucun écrasement possible)
 * - Envoi prioritaire immédiat de la photo fraîchement prise + confirmation directe
 * - Déduplication stricte des fichiers Drive lors des restaurations
 * - Récupération automatique à la demande depuis Google Drive si une photo ou le registre manque localement
 */

import {
  findPhotoLocal,
  getAllEvents,
  getAllPhotosMeta,
  getPhoto,
  getPhotoNamesSet,
  getSettings,
  getTombstonesSet,
  putEvent,
  putManyEvents,
  putPhoto,
  saveSettings
} from './db.js';
import { sha256Blob } from './crypto.js';
import { PROFILE_SYNC_KEYS, extractPublicProfileFromSettings } from './constants.js';
import { genererCertificatScellement } from './audit.js';
import { parsePointageCsv, parseTimestampMs } from './csv_io.js';
import { base64ToBlob, blobToBase64, extraireDateNomFichier, isOnlineNow } from './native.js';
import {
  fetchPhotoFromDriveOAuth,
  restoreFromDriveOAuth,
  syncRegistryAutoOAuth,
  syncToDriveOAuth
} from './drive_oauth.js';

/**
 * Indique si une sauvegarde Google Drive (Direct OAuth2 OU Pont Apps Script) est configurée.
 */
export function isDriveConfigured(settings) {
  if (!settings) return false;
  if (settings.driveMode === 'oauth') {
    return Boolean(settings.googleAccessToken || settings.driveRootFolderId || settings.googleUserEmail);
  }
  return Boolean((settings.driveScriptUrl || '').trim() && (settings.driveSecretToken || '').trim());
}

let _syncInProgress = false;
let _cachedCatalog = null;
let _cachedCatalogAt = 0;
const CATALOG_TTL_MS = 180000; // 3 minutes

function inferMimeFromFilename(filename, fallback = 'image/jpeg') {
  const low = String(filename || '').toLowerCase();
  if (low.endsWith('.pdf')) return 'application/pdf';
  if (low.endsWith('.png')) return 'image/png';
  if (low.endsWith('.webp')) return 'image/webp';
  return fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientNetworkError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return true;
  const msg = String(err.message || err).toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('load failed') ||
    msg.includes('network request failed') ||
    msg.includes('err_network') ||
    msg.includes('timeout')
  );
}

function formatDriveError(err) {
  if (err?.name === 'AbortError') {
    return new Error('Délai dépassé avec Google Drive (photo lourde ou connexion lente). Réessayez en Wi-Fi en gardant l’écran allumé.');
  }
  if (isTransientNetworkError(err)) {
    return new Error('Connexion interrompue avec Google Drive (micro-coupure réseau, mise en veille ou photo volumineuse). Vérifiez le Wi-Fi/4G et réessayez.');
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function acquireScreenWakeLock() {
  try {
    if (typeof navigator !== 'undefined' && navigator.wakeLock?.request) {
      return await navigator.wakeLock.request('screen');
    }
  } catch {
    // WakeLock non supporté ou refusé par la WebView : on continue normalement
  }
  return null;
}

async function releaseScreenWakeLock(lock) {
  try {
    if (lock && !lock.released) await lock.release();
  } catch {
    // Ignorer
  }
}

async function postToDriveScript(scriptUrl, payload, timeoutMs = 45000, maxAttempts = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // text/plain évite le preflight CORS sur Apps Script tout en transportant du JSON pur
      const resp = await fetch(scriptUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow',
        credentials: 'omit',
        signal: controller.signal
      });
      const text = await resp.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`Réponse Google Drive inattendue (HTTP ${resp.status}). Vérifiez le déploiement du script.`);
      }
      if (!json.ok) {
        throw new Error(json.error || 'Échec de synchronisation Google Drive.');
      }
      return json;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && isTransientNetworkError(err)) {
        await sleep(1500 * attempt);
        continue;
      }
      throw formatDriveError(err);
    } finally {
      clearTimeout(timer);
    }
  }
  throw formatDriveError(lastErr);
}

/**
 * Déduplique les fichiers renvoyés par Google Drive en ne gardant qu'une seule entrée
 * (la plus récente non vide) par nom de fichier.
 */
export function deduplicateDrivePhotoFiles(photoFiles) {
  const byName = new Map();
  for (const pf of photoFiles || []) {
    const name = (pf?.name || '').trim();
    if (!name) continue;
    const prev = byName.get(name);
    if (!prev) {
      byName.set(name, pf);
    } else {
      const prevSize = Number(prev.size || 0);
      const curSize = Number(pf.size || 0);
      const prevUpd = String(prev.updated || '');
      const curUpd = String(pf.updated || '');
      if ((curSize > 0 && prevSize === 0) || (curSize > 0 && curUpd > prevUpd)) {
        byName.set(name, pf);
      }
    }
  }
  return [...byName.values()];
}

/**
 * Fusionne sans perte les événements locaux et ceux venant de Google Drive.
 * Retourne { merged, addedFromRemote }.
 */
async function mergeAndPersistRemoteCsv(localEvents, remoteCsvText) {
  const remoteEvents = parsePointageCsv(remoteCsvText || '');
  const tombstones = await getTombstonesSet();
  const byKey = new Map();

  for (const ev of localEvents) {
    const key = `${ev.dateHeure}|${ev.action}|${ev.detail}`;
    if (tombstones.has(key)) continue;
    byKey.set(key, ev);
  }

  const toPersist = [];
  for (const rev of remoteEvents) {
    const key = `${rev.dateHeure}|${rev.action}|${rev.detail}`;
    if (tombstones.has(key)) continue;
    const existing = byKey.get(key);
    if (!existing) {
      const imported = { ...rev, synced: true };
      byKey.set(key, imported);
      toPersist.push(imported);
    } else if (!existing.hash && rev.hash) {
      const updated = { ...existing, hash: rev.hash };
      byKey.set(key, updated);
      toPersist.push(updated);
    }
  }

  if (toPersist.length > 0) {
    await putManyEvents(toPersist);
  }

  const merged = [...byKey.values()].sort(
    (a, b) => parseTimestampMs(a.dateHeure) - parseTimestampMs(b.dateHeure)
  );
  return { merged, addedFromRemote: toPersist.length };
}

/**
 * Récupère (avec cache court) le catalogue distant (pointage.csv + liste dédupliquée des photos Drive).
 */
async function fetchDriveCatalog(scriptUrl, token, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && _cachedCatalog && (now - _cachedCatalogAt) < CATALOG_TTL_MS) {
    return _cachedCatalog;
  }
  const remote = await postToDriveScript(scriptUrl, {
    action: 'restore_registry',
    token
  }, 45000, 2);

  const uniquePhotos = deduplicateDrivePhotoFiles(remote.photoFiles || []);
  _cachedCatalog = {
    csvContent: remote.csvContent || '',
    profilJson: remote.profilJson || '',
    photoFiles: uniquePhotos,
    serverTimestamp: remote.serverTimestamp || new Date().toISOString()
  };
  _cachedCatalogAt = Date.now();
  return _cachedCatalog;
}

export function invalidateDriveCatalogCache() {
  _cachedCatalog = null;
  _cachedCatalogAt = 0;
}

/**
 * Teste la connexion avec le script Google Apps Script.
 */
export async function testerConnexionDrive(scriptUrl, secretToken) {
  if (!scriptUrl || !secretToken) {
    throw new Error('Renseignez l’URL du script Google Drive et votre clé secrète.');
  }
  return postToDriveScript(scriptUrl.trim(), {
    action: 'ping',
    token: secretToken.trim()
  });
}

/**
 * Synchronisation automatique et silencieuse du registre pointage.csv au démarrage :
 * si le téléphone manque des lignes (nouvelle installation ou pointage fait ailleurs),
 * il les récupère directement depuis Google Drive sans jamais écraser les données locales.
 */
export async function synchroniserRegistreAutoAuDemarrage() {
  const online = await isOnlineNow();
  if (!online) return { ok: false, offline: true, addedFromRemote: 0 };

  const settings = await getSettings();
  if (settings.driveMode === 'oauth') {
    return syncRegistryAutoOAuth();
  }
  const scriptUrl = (settings.driveScriptUrl || '').trim();
  const token = (settings.driveSecretToken || '').trim();
  if (!scriptUrl || !token) return { ok: false, unconfigured: true, addedFromRemote: 0 };

  const [localEvents, catalog] = await Promise.all([
    getAllEvents(),
    fetchDriveCatalog(scriptUrl, token, true)
  ]);

  const { addedFromRemote, merged } = await mergeAndPersistRemoteCsv(localEvents, catalog.csvContent);
  return {
    ok: true,
    addedFromRemote,
    totalEvents: merged.length,
    drivePhotoCount: catalog.photoFiles.length
  };
}

/**
 * Recherche une photo localement, et si absente du téléphone, va la chercher
 * automatiquement en direct sur Google Drive (nom exact OU horodatage EXIF proche ±3 min),
 * puis la met en cache localement dans IndexedDB.
 */
export async function recupererPhotoDepuisDriveSiAbsente(photoName, hash = '', dateHeure = '') {
  // 1. D'abord vérifier en local (nom exact, SHA-256 ou horodatage EXIF ±3 min)
  const local = await findPhotoLocal(photoName, hash, dateHeure);
  if (local?.blob) {
    return { record: local, source: 'local' };
  }

  // 2. Sinon, aller chercher automatiquement dans Google Drive si configuré et connecté
  const online = await isOnlineNow();
  if (!online) return { record: null, source: 'offline' };

  const settings = await getSettings();
  if (settings.driveMode === 'oauth') {
    return fetchPhotoFromDriveOAuth(photoName, hash, dateHeure);
  }
  const scriptUrl = (settings.driveScriptUrl || '').trim();
  const token = (settings.driveSecretToken || '').trim();
  if (!scriptUrl || !token) return { record: null, source: 'unconfigured' };

  try {
    const catalog = await fetchDriveCatalog(scriptUrl, token, false);
    const files = catalog.photoFiles || [];

    // 2a. Correspondance par nom exact sur Drive
    let match = files.find((f) => f.name === photoName);

    // 2b. Sinon correspondance par horodatage EXIF proche (±3 min le même jour)
    if (!match) {
      const targetStr = extraireDateNomFichier(photoName) || dateHeure;
      const targetMs = parseTimestampMs(targetStr);
      if (targetMs > 0) {
        const targetDay = new Date(targetMs).toISOString().slice(0, 10);
        let bestDiff = 180000;
        for (const f of files) {
          const fDt = extraireDateNomFichier(f.name);
          if (!fDt) continue;
          const fMs = parseTimestampMs(fDt);
          if (!fMs || new Date(fMs).toISOString().slice(0, 10) !== targetDay) continue;
          const diff = Math.abs(fMs - targetMs);
          if (diff <= bestDiff) {
            bestDiff = diff;
            match = f;
          }
        }
      }
    }

    if (!match) {
      return { record: null, source: 'not_found_on_drive' };
    }

    const dl = await postToDriveScript(scriptUrl, {
      action: 'download_photo',
      token,
      fileId: match.id
    }, 60000, 2);

    if (!dl.base64Data) {
      return { record: null, source: 'empty_drive_data' };
    }

    const blob = base64ToBlob(dl.base64Data, dl.mimeType || inferMimeFromFilename(match.name));
    const computedSha = await sha256Blob(blob);
    const savedRecord = {
      name: photoName || match.name,
      driveName: match.name,
      blob,
      hash: computedSha || dl.sha256 || hash || '',
      exifDate: extraireDateNomFichier(match.name) || '',
      size: blob.size,
      synced: true,
      driveFileId: match.id
    };
    await putPhoto(savedRecord);

    // Si le nom Drive différait de quelques secondes (EXIF), enregistrer aussi sous son nom Drive
    if (match.name && photoName && match.name !== photoName) {
      await putPhoto({ ...savedRecord, name: match.name });
    }

    return { record: savedRecord, source: 'drive' };
  } catch (err) {
    return { record: null, source: 'drive_error', error: err.message || String(err) };
  }
}

/**
 * Synchronise (Bidirectionnel + Push) vers Google Drive de manière fiable et anti-doublon :
 * 1. Verrou strict anti-double-clic
 * 2. Fusion préalable avec le pointage.csv de Google Drive (zéro perte de données)
 * 3. Envoi immédiat du registre fusionné pointage.csv + SHA-256 (< 1 s)
 * 4. Envoi en priorité absolue de la photo qui vient d'être prise (priorityPhotoName), puis des éventuelles autres photos en attente
 */
export async function synchroniserVersGoogleDrive(onProgress = () => {}, options = {}) {
  const { priorityPhotoName = null } = options || {};

  if (_syncInProgress) {
    return {
      ok: false,
      busy: true,
      message: 'Une synchronisation Google Drive est déjà en cours. Patientez quelques instants...'
    };
  }

  const online = await isOnlineNow();
  if (!online) {
    return { ok: false, offline: true, message: 'Mode hors-ligne : la synchro reprendra automatiquement dès le retour du réseau.' };
  }

  const settings = await getSettings();
  if (settings.driveMode === 'oauth') {
    return syncToDriveOAuth(onProgress, options);
  }
  const scriptUrl = (settings.driveScriptUrl || '').trim();
  const token = (settings.driveSecretToken || '').trim();
  if (!scriptUrl || !token) {
    return { ok: false, unconfigured: true, message: 'Google Drive non configuré (allez dans Dossier → Google Drive).' };
  }

  _syncInProgress = true;
  const wakeLock = await acquireScreenWakeLock();
  try {
    let [events, photos] = await Promise.all([getAllEvents(), getAllPhotosMeta()]);

    // 1. Pré-lecture Drive : récupérer le registre distant + la liste dédupliquée des photos déjà sur Drive
    let dejaSurDrive = new Set();
    let addedFromRemote = 0;
    try {
      onProgress('Vérification et fusion sécurisée avec Google Drive...');
      const catalog = await fetchDriveCatalog(scriptUrl, token, true);
      dejaSurDrive = new Set(catalog.photoFiles.map((f) => f.name));
      if (catalog.csvContent) {
        const mergedRes = await mergeAndPersistRemoteCsv(events, catalog.csvContent);
        events = mergedRes.merged;
        addedFromRemote = mergedRes.addedFromRemote;
      }
    } catch {
      // Si la pré-vérification échoue, le script Drive protège quand même par archive backups_csv et anti-doublon
    }

    // 2. PRIORITÉ ABSOLUE : Scellement SHA-256 et envoi immédiat du registre pointage.csv fusionné
    let hashGlobal = '';
    let serverTimestamp = new Date().toISOString();
    let folderUrl = '';
    let eventsSynchronises = 0;

    if (events.length > 0) {
      onProgress('Envoi prioritaire du registre pointage.csv (scellé SHA-256)...');
      const certData = await genererCertificatScellement(events);
      hashGlobal = certData.hashGlobal;

      const profilJson = JSON.stringify(extractPublicProfileFromSettings(settings), null, 2);
      const resCsv = await postToDriveScript(scriptUrl, {
        action: 'sync_registry',
        token,
        csvContent: certData.csvContent,
        sha256Content: certData.sha256FileContent,
        certificatJson: JSON.stringify(certData.certificat, null, 2),
        profilJson,
        hashGlobal
      }, 60000, 3);

      serverTimestamp = resCsv.serverTimestamp || serverTimestamp;
      folderUrl = resCsv.folderUrl || '';

      const unsyncedEvents = events.filter((e) => !e.synced);
      for (const ev of unsyncedEvents) {
        await putEvent({
          ...ev,
          synced: true,
          driveServerTime: serverTimestamp
        });
      }
      eventsSynchronises = unsyncedEvents.length;
    }

    // 3. Tri des photos en attente (métadonnées légères uniquement ; chargement du Blob 1 par 1 pour économiser la RAM)
    const pendingPhotos = photos
      .filter((p) => !p.synced && p.hasBlob)
      .sort((a, b) => {
        if (priorityPhotoName) {
          if (a.name === priorityPhotoName) return -1;
          if (b.name === priorityPhotoName) return 1;
        }
        return String(b.name || '').localeCompare(String(a.name || ''));
      });

    let photosEnvoyees = 0;
    let photosDejaPresentes = 0;
    let photosEchouees = 0;
    let priorityPhotoSynced = !priorityPhotoName;

    for (let i = 0; i < pendingPhotos.length; i++) {
      const phMeta = pendingPhotos[i];
      const ph = await getPhoto(phMeta.name);
      if (!ph?.blob) continue;
      if (dejaSurDrive.has(ph.name)) {
        await putPhoto({
          ...ph,
          synced: true,
          driveServerTime: serverTimestamp
        });
        photosDejaPresentes++;
        if (priorityPhotoName && ph.name === priorityPhotoName) priorityPhotoSynced = true;
        continue;
      }

      onProgress(`Envoi photo ${i + 1}/${pendingPhotos.length} (${ph.name})...`);
      try {
        const base64 = await blobToBase64(ph.blob);
        const res = await postToDriveScript(scriptUrl, {
          action: 'upload_photo',
          token,
          filename: ph.name,
          sha256: ph.hash || '',
          mimeType: ph.blob.type || ph.mimeType || inferMimeFromFilename(ph.name),
          base64Data: base64
        }, 90000, 3);
        await putPhoto({
          ...ph,
          synced: true,
          driveFileId: res.fileId || ph.driveFileId || '',
          driveServerTime: res.serverTimestamp || serverTimestamp
        });
        dejaSurDrive.add(ph.name);
        photosEnvoyees++;
        if (priorityPhotoName && ph.name === priorityPhotoName) priorityPhotoSynced = true;
      } catch {
        // Ne jamais bloquer les photos suivantes si une photo échoue ; elle restera en attente
        photosEchouees++;
      }
    }

    invalidateDriveCatalogCache();

    return {
      ok: true,
      photosEnvoyees,
      photosDejaPresentes,
      photosEchouees,
      priorityPhotoSynced,
      eventsSynchronises,
      addedFromRemote,
      totalEvents: events.length,
      hashGlobal,
      serverTimestamp,
      folderUrl
    };
  } finally {
    await releaseScreenWakeLock(wakeLock);
    _syncInProgress = false;
  }
}

/**
 * Restaure (Pull) l'intégralité du registre pointage.csv et les photos uniques manquantes
 * depuis Google Drive (avec déduplication stricte + rafraîchissement progressif).
 */
export async function restaurerDepuisGoogleDrive(onProgress = () => {}, inclurePhotos = true, onBatchProgress = null) {
  const online = await isOnlineNow();
  if (!online) throw new Error('Connexion Internet requise pour restaurer depuis Google Drive.');

  const settings = await getSettings();
  if (settings.driveMode === 'oauth') {
    return restoreFromDriveOAuth(onProgress, inclurePhotos, onBatchProgress);
  }
  const scriptUrl = (settings.driveScriptUrl || '').trim();
  const token = (settings.driveSecretToken || '').trim();
  if (!scriptUrl || !token) throw new Error('Configurez d’abord votre connexion Google Drive.');

  const wakeLock = await acquireScreenWakeLock();
  try {
    onProgress('Téléchargement du registre pointage.csv depuis Google Drive...');
    const catalog = await fetchDriveCatalog(scriptUrl, token, true);
    const localEvents = await getAllEvents();
    const { merged, addedFromRemote } = await mergeAndPersistRemoteCsv(localEvents, catalog.csvContent);

    // Restaurer aussi le profil utilisateur & contrat s'il existe sur Google Drive (sans jamais toucher PIN / clés Drive)
    let profilRestaure = false;
    if (catalog.profilJson) {
      try {
        const parsedProfil = JSON.parse(catalog.profilJson);
        if (parsedProfil && typeof parsedProfil === 'object') {
          const safePatch = {};
          for (const k of PROFILE_SYNC_KEYS) {
            if (parsedProfil[k] !== undefined) safePatch[k] = parsedProfil[k];
          }
          if (Object.keys(safePatch).length > 0) {
            await saveSettings(safePatch);
            profilRestaure = true;
          }
        }
      } catch {
        // Ignorer un profil JSON mal formé
      }
    }

    if (typeof onBatchProgress === 'function') {
      await onBatchProgress({ phase: 'csv', eventsCount: merged.length });
    }

    let photosRestaurees = 0;
    let photosEchouees = 0;
    if (inclurePhotos && catalog.photoFiles.length > 0) {
      const existantes = await getPhotoNamesSet();
      // Liste strictement dédupliquée + triée des plus récentes aux plus anciennes
      const manquantes = catalog.photoFiles
        .filter((f) => !existantes.has(f.name))
        .sort((a, b) => String(b.name || '').localeCompare(String(a.name || '')));

      for (let i = 0; i < manquantes.length; i++) {
        const f = manquantes[i];
        onProgress(`Restauration photo ${i + 1}/${manquantes.length} (${f.name})...`);
        try {
          const dl = await postToDriveScript(scriptUrl, {
            action: 'download_photo',
            token,
            fileId: f.id
          }, 90000, 3);
          if (dl.base64Data) {
            const blob = base64ToBlob(dl.base64Data, dl.mimeType || inferMimeFromFilename(f.name));
            const computedSha = await sha256Blob(blob);
            await putPhoto({
              name: f.name,
              blob,
              hash: computedSha || dl.sha256 || '',
              exifDate: extraireDateNomFichier(f.name) || '',
              size: blob.size,
              synced: true,
              driveFileId: f.id
            });
            photosRestaurees++;
            if (typeof onBatchProgress === 'function' && (photosRestaurees % 5 === 0 || i === manquantes.length - 1)) {
              await onBatchProgress({ phase: 'photo', photosRestaurees, total: manquantes.length });
            }
          }
        } catch {
          photosEchouees++;
        }
      }
    }

    return {
      ok: true,
      eventsRestaures: merged.length,
      addedFromRemote,
      profilRestaure,
      photosRestaurees,
      photosEchouees
    };
  } finally {
    await releaseScreenWakeLock(wakeLock);
  }
}
