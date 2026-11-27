/**
 * Moteur de synchronisation bidirectionnelle vers Google Drive (15 Go gratuits)
 * via Google Apps Script (script.google.com — 0 EUR, sans Google Cloud Console).
 */

import {
  getAllEvents,
  getAllPhotosMeta,
  getSettings,
  putEvent,
  putManyEvents,
  putPhoto,
  getPhotoNamesSet
} from './db.js';
import { genererCertificatScellement } from './audit.js';
import { parsePointageCsv } from './csv_io.js';
import { base64ToBlob, blobToBase64, isOnlineNow } from './native.js';

let _syncInProgress = false;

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
 * Synchronise (Push) vers Google Drive de manière fiable et anti-doublon :
 * 1. Verrou strict anti-double-clic (empêche deux synchros simultanées)
 * 2. Envoie D'ABORD pointage.csv + scellement_global.sha256 + certificat_scellement.json (< 1 s)
 * 3. Interroge la liste des photos déjà sur Drive pour ne JAMAIS renvoyer celles déjà présentes
 * 4. Envoie les photos manquantes une par une avec tolérance aux erreurs (1 photo en échec ne bloque jamais la suite)
 */
export async function synchroniserVersGoogleDrive(onProgress = () => {}) {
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
  const scriptUrl = (settings.driveScriptUrl || '').trim();
  const token = (settings.driveSecretToken || '').trim();
  if (!scriptUrl || !token) {
    return { ok: false, unconfigured: true, message: 'Google Drive non configuré (allez dans Drive & PDF).' };
  }

  _syncInProgress = true;
  const wakeLock = await acquireScreenWakeLock();
  try {
    const [events, photos] = await Promise.all([getAllEvents(), getAllPhotosMeta()]);

    // 1. PRIORITÉ ABSOLUE : Scellement SHA-256 et envoi immédiat du registre pointage.csv
    let hashGlobal = '';
    let serverTimestamp = new Date().toISOString();
    let folderUrl = '';
    let eventsSynchronises = 0;

    if (events.length > 0) {
      onProgress('Envoi prioritaire du registre pointage.csv (scellé SHA-256)...');
      const certData = await genererCertificatScellement(events);
      hashGlobal = certData.hashGlobal;

      const resCsv = await postToDriveScript(scriptUrl, {
        action: 'sync_registry',
        token,
        csvContent: certData.csvContent,
        sha256Content: certData.sha256FileContent,
        certificatJson: JSON.stringify(certData.certificat, null, 2),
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

    // 2. Filtrage intelligent : interroger les photos déjà présentes sur Drive pour éviter tout renvoi inutile
    const pendingPhotos = photos.filter((p) => !p.synced && p.blob);
    let dejaSurDrive = new Set();
    if (pendingPhotos.length > 0) {
      try {
        onProgress('Vérification des photos déjà présentes sur Google Drive...');
        const remote = await postToDriveScript(scriptUrl, {
          action: 'restore_registry',
          token
        }, 45000, 2);
        if (Array.isArray(remote.photoFiles)) {
          dejaSurDrive = new Set(remote.photoFiles.map((f) => f.name));
        }
      } catch {
        // Si la pré-vérification échoue, le script Drive déduplique aussi côté serveur
      }
    }

    let photosEnvoyees = 0;
    let photosDejaPresentes = 0;
    let photosEchouees = 0;

    for (let i = 0; i < pendingPhotos.length; i++) {
      const ph = pendingPhotos[i];
      if (dejaSurDrive.has(ph.name)) {
        await putPhoto({
          ...ph,
          synced: true,
          driveServerTime: serverTimestamp
        });
        photosDejaPresentes++;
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
          mimeType: ph.blob.type || 'image/jpeg',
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
      } catch {
        // Ne jamais bloquer les photos suivantes si une photo échoue ; elle restera en attente
        photosEchouees++;
      }
    }

    return {
      ok: true,
      photosEnvoyees,
      photosDejaPresentes,
      photosEchouees,
      eventsSynchronises,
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
 * Restaure (Pull) l'intégralité du registre pointage.csv et les photos manquantes depuis Google Drive
 * (idéal lors d'un changement de téléphone).
 */
export async function restaurerDepuisGoogleDrive(onProgress = () => {}, inclurePhotos = true) {
  const online = await isOnlineNow();
  if (!online) throw new Error('Connexion Internet requise pour restaurer depuis Google Drive.');

  const settings = await getSettings();
  const scriptUrl = (settings.driveScriptUrl || '').trim();
  const token = (settings.driveSecretToken || '').trim();
  if (!scriptUrl || !token) throw new Error('Configurez d’abord votre lien Google Drive.');

  const wakeLock = await acquireScreenWakeLock();
  try {
    onProgress('Téléchargement du registre pointage.csv depuis Google Drive...');
    const res = await postToDriveScript(scriptUrl, {
      action: 'restore_registry',
      token
    }, 60000, 3);

    const importedEvents = parsePointageCsv(res.csvContent || '');
    if (importedEvents.length > 0) {
      await putManyEvents(importedEvents.map((e) => ({ ...e, synced: true })));
    }

    let photosRestaurees = 0;
    let photosEchouees = 0;
    if (inclurePhotos && Array.isArray(res.photoFiles) && res.photoFiles.length > 0) {
      const existantes = await getPhotoNamesSet();
      const manquantes = res.photoFiles.filter((f) => !existantes.has(f.name));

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
            const blob = base64ToBlob(dl.base64Data, dl.mimeType || 'image/jpeg');
            await putPhoto({
              name: f.name,
              blob,
              hash: dl.sha256 || '',
              size: blob.size,
              synced: true,
              driveFileId: f.id
            });
            photosRestaurees++;
          }
        } catch {
          // Poursuivre même si une photo individuelle échoue
          photosEchouees++;
        }
      }
    }

    return {
      ok: true,
      eventsRestaures: importedEvents.length,
      photosRestaurees,
      photosEchouees
    };
  } finally {
    await releaseScreenWakeLock(wakeLock);
  }
}
