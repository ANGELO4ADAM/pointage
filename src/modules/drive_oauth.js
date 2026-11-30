/**
 * Moteur Google Drive Direct (OAuth 2.0 + Drive REST API v3) — Architecture "Bring Your Own Drive".
 *
 * Avantages clés :
 * - 0 EUR / mois, aucun serveur intermédiaire, souveraineté RGPD totale.
 * - Scope minimal : https://www.googleapis.com/auth/drive.file
 *   (l'application n'accède QU'AUX fichiers/dossiers qu'elle crée elle-même).
 * - Dès la connexion d'un nouvel utilisateur, crée automatiquement sa base personnelle
 *   dans son propre Google Drive :
 *     Pointage_Prudhommes/
 *       ├── profil_utilisateur.json
 *       ├── pointage.csv
 *       ├── pointage.csv.sha256
 *       ├── certificat_scellement.json
 *       └── preuves_photos/
 * - Si l'utilisateur change de téléphone, détecte automatiquement son dossier existant
 *   et propose une restauration complète en 1 clic.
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
import {
  CSV_HEADER,
  PROFILE_SYNC_KEYS,
  extractPublicProfileFromSettings
} from './constants.js';
import { genererCertificatScellement } from './audit.js';
import { parsePointageCsv, parseTimestampMs } from './csv_io.js';
import { extraireDateNomFichier, isOnlineNow } from './native.js';

export const DRIVE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'openid',
  'email',
  'profile'
].join(' ');

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
const GSI_SCRIPT_URL = 'https://accounts.google.com/gsi/client';

let _gisLoadPromise = null;
let _oauthSyncInProgress = false;

function inferMimeFromFilename(filename, fallback = 'image/jpeg') {
  const low = String(filename || '').toLowerCase();
  if (low.endsWith('.pdf')) return 'application/pdf';
  if (low.endsWith('.png')) return 'image/png';
  if (low.endsWith('.webp')) return 'image/webp';
  return fallback;
}

function escapeDriveQueryValue(val) {
  return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Charge dynamiquement Google Identity Services (accounts.google.com/gsi/client)
 * uniquement lorsque l'utilisateur est en ligne et clique sur Connexion Google.
 */
export function loadGoogleIdentityScript(timeoutMs = 12000) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Google OAuth nécessite un environnement navigateur/WebView.'));
  }
  if (window.google?.accounts?.oauth2) {
    return Promise.resolve(window.google.accounts.oauth2);
  }
  if (_gisLoadPromise) return _gisLoadPromise;

  _gisLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GSI_SCRIPT_URL}"]`);
    const timer = setTimeout(() => {
      _gisLoadPromise = null;
      reject(new Error('Impossible de joindre Google Accounts (délai dépassé). Vérifiez votre connexion Internet.'));
    }, timeoutMs);

    const onReady = () => {
      clearTimeout(timer);
      if (window.google?.accounts?.oauth2) {
        resolve(window.google.accounts.oauth2);
      } else {
        _gisLoadPromise = null;
        reject(new Error('Le module Google Identity Services ne s’est pas initialisé correctement.'));
      }
    };

    if (existing) {
      existing.addEventListener('load', onReady, { once: true });
      existing.addEventListener('error', () => {
        clearTimeout(timer);
        _gisLoadPromise = null;
        reject(new Error('Échec du chargement de Google Identity Services.'));
      }, { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = GSI_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.onload = onReady;
    script.onerror = () => {
      clearTimeout(timer);
      _gisLoadPromise = null;
      reject(new Error('Impossible de charger Google Sign-In (vérifiez Internet et le pare-feu).'));
    };
    document.head.appendChild(script);
  });

  return _gisLoadPromise;
}

/**
 * Récupère les informations du compte Google connecté (nom, email, avatar).
 */
async function fetchGoogleUserInfo(accessToken) {
  try {
    const resp = await fetch(USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!resp.ok) return { email: '', name: '', picture: '' };
    const data = await resp.json();
    return {
      email: data.email || '',
      name: data.name || '',
      picture: data.picture || ''
    };
  } catch {
    return { email: '', name: '', picture: '' };
  }
}

/**
 * Lance l'authentification OAuth 2.0 Google Drive (scope minimal drive.file)
 * et enregistre le jeton + identité Google en local.
 */
export async function connectGoogleDriveOAuth(clientId, { prompt = 'select_account' } = {}) {
  const cleanClientId = String(clientId || '').trim();
  if (!cleanClientId) {
    throw new Error(
      'Renseignez votre ID Client Google OAuth 2.0 (ex : 123456-abc.apps.googleusercontent.com) — voir GUIDE_GOOGLE_CLOUD_OAUTH.md.'
    );
  }
  const online = await isOnlineNow();
  if (!online) {
    throw new Error('Connexion Internet requise pour connecter votre compte Google Drive.');
  }

  const oauth2 = await loadGoogleIdentityScript();

  const tokenResp = await new Promise((resolve, reject) => {
    try {
      const client = oauth2.initTokenClient({
        client_id: cleanClientId,
        scope: DRIVE_OAUTH_SCOPES,
        callback: (response) => {
          if (!response || response.error) {
            const code = response?.error || 'access_denied';
            const desc = response?.error_description ? ` (${response.error_description})` : '';
            reject(new Error(`Autorisation Google refusée ou annulée : ${code}${desc}`));
            return;
          }
          resolve(response);
        },
        error_callback: (err) => {
          reject(new Error(err?.message || 'Fenêtre de connexion Google fermée ou bloquée par le navigateur.'));
        }
      });
      client.requestAccessToken({ prompt });
    } catch (err) {
      reject(new Error(`Initialisation OAuth Google impossible : ${err?.message || err}`));
    }
  });

  const accessToken = tokenResp.access_token;
  const expiresInSec = Math.max(300, Number(tokenResp.expires_in) || 3500);
  const expiresAt = Date.now() + (expiresInSec - 60) * 1000;
  const userInfo = await fetchGoogleUserInfo(accessToken);

  await saveSettings({
    driveMode: 'oauth',
    googleClientId: cleanClientId,
    googleAccessToken: accessToken,
    googleTokenExp: expiresAt,
    googleUserEmail: userInfo.email || '',
    googleUserName: userInfo.name || '',
    googleUserPicture: userInfo.picture || ''
  });

  return {
    accessToken,
    expiresAt,
    email: userInfo.email,
    name: userInfo.name,
    picture: userInfo.picture
  };
}

/**
 * Vérifie si un jeton OAuth valide est disponible ; rafraîchit si demandé.
 */
export async function ensureValidOAuthToken(settings = null, { interactive = false } = {}) {
  const cfg = settings || await getSettings();
  if (cfg.googleAccessToken && Number(cfg.googleTokenExp || 0) > Date.now() + 30000) {
    return cfg.googleAccessToken;
  }
  if (interactive && cfg.googleClientId) {
    const refreshed = await connectGoogleDriveOAuth(cfg.googleClientId, { prompt: '' });
    return refreshed.accessToken;
  }
  throw new Error('Session Google Drive expirée. Cliquez sur « 🔐 Reconnecter Google Drive » pour renouveler l’accès.');
}

/**
 * Déconnecte proprement le compte Google Drive OAuth localement (ne supprime rien sur Drive).
 */
export async function disconnectGoogleDriveOAuth() {
  const cfg = await getSettings();
  try {
    if (cfg.googleAccessToken && typeof window !== 'undefined' && window.google?.accounts?.oauth2?.revoke) {
      window.google.accounts.oauth2.revoke(cfg.googleAccessToken, () => {});
    }
  } catch {
    // Ignorer en hors-ligne
  }
  const nextMode = (cfg.driveScriptUrl && cfg.driveSecretToken) ? 'apps_script' : 'local';
  await saveSettings({
    driveMode: nextMode,
    googleAccessToken: '',
    googleTokenExp: 0,
    googleUserEmail: '',
    googleUserName: '',
    googleUserPicture: '',
    driveRootFolderId: '',
    drivePhotosFolderId: '',
    driveCsvFileId: '',
    driveProfileFileId: ''
  });
}

// --- PRIMITIVES DRIVE REST API v3 ---

async function driveApiFetch(url, accessToken, options = {}, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(options.headers || {})
      },
      signal: controller.signal
    });
    if (resp.status === 401) {
      await saveSettings({ googleAccessToken: '', googleTokenExp: 0 });
      throw new Error('Session Google expirée (HTTP 401). Reconnectez votre compte Google Drive.');
    }
    if (!resp.ok) {
      let errMsg = `Erreur Google Drive HTTP ${resp.status}`;
      try {
        const errJson = await resp.json();
        if (errJson?.error?.message) errMsg = `Google Drive : ${errJson.error.message}`;
      } catch {
        // Ignorer
      }
      throw new Error(errMsg);
    }
    return resp;
  } finally {
    clearTimeout(timer);
  }
}

async function listDriveFiles(accessToken, query, fields = 'files(id,name,mimeType,size,modifiedTime)') {
  const all = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({
      q: query,
      fields: `nextPageToken,${fields}`,
      pageSize: '1000',
      orderBy: 'modifiedTime desc'
    });
    if (pageToken) params.set('pageToken', pageToken);
    const resp = await driveApiFetch(`${DRIVE_API_BASE}/files?${params.toString()}`, accessToken);
    const data = await resp.json();
    if (Array.isArray(data.files)) all.push(...data.files);
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return all;
}

async function createDriveFolder(accessToken, name, parentId = null) {
  const metadata = {
    name,
    mimeType: 'application/vnd.google-apps.folder'
  };
  if (parentId) metadata.parents = [parentId];
  const resp = await driveApiFetch(`${DRIVE_API_BASE}/files?fields=id,name,webViewLink`, accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=utf-8' },
    body: JSON.stringify(metadata)
  });
  return resp.json();
}

async function findOrCreateFolder(accessToken, name, parentId = null) {
  const parentClause = parentId ? ` and '${escapeDriveQueryValue(parentId)}' in parents` : '';
  const q = `name='${escapeDriveQueryValue(name)}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parentClause}`;
  const found = await listDriveFiles(accessToken, q, 'files(id,name,webViewLink)');
  if (found.length > 0) {
    return { folder: found[0], created: false };
  }
  const folder = await createDriveFolder(accessToken, name, parentId);
  return { folder, created: true };
}

async function findFileInFolder(accessToken, name, parentId) {
  const q = `name='${escapeDriveQueryValue(name)}' and '${escapeDriveQueryValue(parentId)}' in parents and trashed=false`;
  const found = await listDriveFiles(accessToken, q, 'files(id,name,mimeType,size,modifiedTime)');
  return found.length > 0 ? found[0] : null;
}

async function downloadDriveText(accessToken, fileId) {
  const resp = await driveApiFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`, accessToken, {}, 45000);
  return resp.text();
}

async function downloadDriveBlob(accessToken, fileId, fallbackMime = 'image/jpeg') {
  const resp = await driveApiFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`, accessToken, {}, 90000);
  const rawBlob = await resp.blob();
  if (!rawBlob.type && fallbackMime) {
    return new Blob([rawBlob], { type: fallbackMime });
  }
  return rawBlob;
}

async function upsertDriveTextFile(accessToken, { fileId = '', name, parentId, mimeType = 'text/plain;charset=utf-8', content = '' }) {
  let targetId = fileId;
  if (!targetId && parentId && name) {
    const existing = await findFileInFolder(accessToken, name, parentId);
    if (existing) targetId = existing.id;
  }

  if (targetId) {
    const resp = await driveApiFetch(
      `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(targetId)}?uploadType=media&fields=id,name,modifiedTime`,
      accessToken,
      {
        method: 'PATCH',
        headers: { 'Content-Type': mimeType },
        body: content
      },
      60000
    );
    return resp.json();
  }

  const boundary = `----PointagePrudhommes${Date.now()}`;
  const metadata = { name, parents: [parentId] };
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${mimeType}`,
    '',
    content,
    `--${boundary}--`
  ].join('\r\n');

  const resp = await driveApiFetch(
    `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,modifiedTime`,
    accessToken,
    {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    },
    60000
  );
  return resp.json();
}

async function uploadDriveBinaryFile(accessToken, { name, parentId, blob, mimeType }) {
  const effectiveMime = mimeType || blob.type || inferMimeFromFilename(name);
  const metadata = { name, parents: [parentId] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', blob, name);

  const resp = await driveApiFetch(
    `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,size,modifiedTime`,
    accessToken,
    {
      method: 'POST',
      body: form
    },
    90000
  );
  return resp.json();
}

// --- AUTO-PROVISIONING BASE DE DONNÉES PERSONNELLE SUR GOOGLE DRIVE ---

/**
 * Crée ou détecte automatiquement la base de données personnelle de l'utilisateur
 * dans son propre Google Drive :
 *   Pointage_Prudhommes/
 *     ├── profil_utilisateur.json
 *     ├── pointage.csv
 *     └── preuves_photos/
 */
export async function provisionPersonalDriveDatabase(accessToken = null, onStep = () => {}) {
  const settings = await getSettings();
  const token = accessToken || await ensureValidOAuthToken(settings, { interactive: false });
  const folderName = settings.driveFolderName || 'Pointage_Prudhommes';

  onStep('folder', 'running', `Création / détection du dossier ${folderName}/...`);
  const { folder: rootFolder, created: rootCreated } = await findOrCreateFolder(token, folderName, null);
  onStep('folder', 'done', rootCreated
    ? `Dossier ${folderName}/ créé sur votre Google Drive`
    : `Dossier existant ${folderName}/ détecté sur votre Drive`);

  onStep('photos', 'running', 'Préparation du coffre preuves_photos/...');
  const { folder: photosFolder, created: photosCreated } = await findOrCreateFolder(token, 'preuves_photos', rootFolder.id);
  const existingPhotoFiles = await listDriveFiles(
    token,
    `'${escapeDriveQueryValue(photosFolder.id)}' in parents and trashed=false`,
    'files(id,name,size,modifiedTime)'
  );
  onStep('photos', 'done', photosCreated
    ? 'Sous-dossier preuves_photos/ créé'
    : `Sous-dossier preuves_photos/ prêt (${existingPhotoFiles.length} pièce(s))`);

  onStep('profile', 'running', 'Initialisation de profil_utilisateur.json...');
  let profileFile = await findFileInFolder(token, 'profil_utilisateur.json', rootFolder.id);
  if (!profileFile) {
    profileFile = await findFileInFolder(token, 'profil.json', rootFolder.id);
  }
  let existingProfile = null;
  if (profileFile) {
    try {
      const txt = await downloadDriveText(token, profileFile.id);
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === 'object') existingProfile = parsed;
    } catch {
      existingProfile = null;
    }
    onStep('profile', 'done', 'Profil existant détecté dans votre Google Drive');
  } else {
    const initialProfile = extractPublicProfileFromSettings({
      ...settings,
      salarieNom: settings.googleUserName || settings.salarieNom || '',
      salarieEmail: settings.googleUserEmail || settings.salarieEmail || ''
    });
    profileFile = await upsertDriveTextFile(token, {
      name: 'profil_utilisateur.json',
      parentId: rootFolder.id,
      mimeType: 'application/json;charset=utf-8',
      content: JSON.stringify(initialProfile, null, 2)
    });
    onStep('profile', 'done', 'Base profil_utilisateur.json créée dans votre Drive');
  }

  onStep('csv', 'running', 'Initialisation du registre pointage.csv...');
  let csvFile = await findFileInFolder(token, 'pointage.csv', rootFolder.id);
  let existingCsv = '';
  let existingEventsCount = 0;
  if (csvFile) {
    existingCsv = await downloadDriveText(token, csvFile.id);
    existingEventsCount = parsePointageCsv(existingCsv).length;
    onStep('csv', 'done', existingEventsCount > 0
      ? `Registre existant détecté (${existingEventsCount} pointages)`
      : 'Registre pointage.csv prêt (0 pointage)');
  } else {
    const headerLine = `${CSV_HEADER.join(';')}\n`;
    csvFile = await upsertDriveTextFile(token, {
      name: 'pointage.csv',
      parentId: rootFolder.id,
      mimeType: 'text/csv;charset=utf-8',
      content: headerLine
    });
    onStep('csv', 'done', 'Registre vierge pointage.csv initialisé');
  }

  await saveSettings({
    driveMode: 'oauth',
    driveRootFolderId: rootFolder.id,
    drivePhotosFolderId: photosFolder.id,
    driveCsvFileId: csvFile.id,
    driveProfileFileId: profileFile.id
  });

  const folderUrl = rootFolder.webViewLink || `https://drive.google.com/drive/folders/${rootFolder.id}`;
  return {
    ok: true,
    createdNewDatabase: rootCreated && existingEventsCount === 0,
    folderName,
    folderUrl,
    rootFolderId: rootFolder.id,
    photosFolderId: photosFolder.id,
    csvFileId: csvFile.id,
    profileFileId: profileFile.id,
    existingProfile,
    existingCsv,
    existingEventsCount,
    existingPhotosCount: existingPhotoFiles.length
  };
}

/**
 * Enregistre rapidement uniquement le profil utilisateur dans profil_utilisateur.json sur Drive.
 */
export async function pushProfileOnlyOAuth(settingsOverride = null) {
  const settings = settingsOverride || await getSettings();
  if (settings.driveMode !== 'oauth') return { ok: false, skipped: true };
  const online = await isOnlineNow();
  if (!online) return { ok: false, offline: true };

  const token = await ensureValidOAuthToken(settings, { interactive: false });
  let rootFolderId = settings.driveRootFolderId;
  let profileFileId = settings.driveProfileFileId;
  if (!rootFolderId) {
    const prov = await provisionPersonalDriveDatabase(token);
    rootFolderId = prov.rootFolderId;
    profileFileId = prov.profileFileId;
  }

  const profilJson = JSON.stringify(extractPublicProfileFromSettings(settings), null, 2);
  const res = await upsertDriveTextFile(token, {
    fileId: profileFileId,
    name: 'profil_utilisateur.json',
    parentId: rootFolderId,
    mimeType: 'application/json;charset=utf-8',
    content: profilJson
  });
  if (res?.id && res.id !== profileFileId) {
    await saveSettings({ driveProfileFileId: res.id });
  }
  return { ok: true, fileId: res?.id || profileFileId };
}

// --- FUSION CSV + SYNCHRO / RESTAURATION COMPLÈTES VIA API DRIVE v3 ---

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

async function ensureFoldersReady(token, settings) {
  if (settings.driveRootFolderId && settings.drivePhotosFolderId) {
    return {
      rootFolderId: settings.driveRootFolderId,
      photosFolderId: settings.drivePhotosFolderId,
      csvFileId: settings.driveCsvFileId || '',
      profileFileId: settings.driveProfileFileId || ''
    };
  }
  const prov = await provisionPersonalDriveDatabase(token);
  return {
    rootFolderId: prov.rootFolderId,
    photosFolderId: prov.photosFolderId,
    csvFileId: prov.csvFileId,
    profileFileId: prov.profileFileId
  };
}

export async function syncRegistryAutoOAuth() {
  const online = await isOnlineNow();
  if (!online) return { ok: false, offline: true, addedFromRemote: 0 };

  const settings = await getSettings();
  if (settings.driveMode !== 'oauth' || !settings.googleAccessToken) {
    return { ok: false, unconfigured: true, addedFromRemote: 0 };
  }
  if (Number(settings.googleTokenExp || 0) <= Date.now() + 30000) {
    return { ok: false, expired: true, addedFromRemote: 0 };
  }

  const token = settings.googleAccessToken;
  const ids = await ensureFoldersReady(token, settings);

  let csvContent = '';
  const csvFile = ids.csvFileId
    ? { id: ids.csvFileId }
    : await findFileInFolder(token, 'pointage.csv', ids.rootFolderId);
  if (csvFile?.id) {
    csvContent = await downloadDriveText(token, csvFile.id);
  }

  const [localEvents, drivePhotos] = await Promise.all([
    getAllEvents(),
    listDriveFiles(token, `'${escapeDriveQueryValue(ids.photosFolderId)}' in parents and trashed=false`, 'files(id,name,size,modifiedTime)')
  ]);

  const { addedFromRemote, merged } = await mergeAndPersistRemoteCsv(localEvents, csvContent);
  return {
    ok: true,
    addedFromRemote,
    totalEvents: merged.length,
    drivePhotoCount: drivePhotos.length
  };
}

export async function fetchPhotoFromDriveOAuth(photoName, hash = '', dateHeure = '') {
  const local = await findPhotoLocal(photoName, hash, dateHeure);
  if (local?.blob) return { record: local, source: 'local' };

  const online = await isOnlineNow();
  if (!online) return { record: null, source: 'offline' };

  const settings = await getSettings();
  if (settings.driveMode !== 'oauth' || !settings.googleAccessToken) {
    return { record: null, source: 'unconfigured' };
  }
  try {
    const token = await ensureValidOAuthToken(settings, { interactive: false });
    const ids = await ensureFoldersReady(token, settings);
    const files = await listDriveFiles(
      token,
      `'${escapeDriveQueryValue(ids.photosFolderId)}' in parents and trashed=false`,
      'files(id,name,mimeType,size,modifiedTime)'
    );

    let match = files.find((f) => f.name === photoName);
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
    if (!match) return { record: null, source: 'not_found_on_drive' };

    const blob = await downloadDriveBlob(token, match.id, match.mimeType || inferMimeFromFilename(match.name));
    const computedSha = await sha256Blob(blob);
    const savedRecord = {
      name: photoName || match.name,
      driveName: match.name,
      blob,
      hash: computedSha || hash || '',
      exifDate: extraireDateNomFichier(match.name) || '',
      size: blob.size,
      synced: true,
      driveFileId: match.id
    };
    await putPhoto(savedRecord);
    if (match.name && photoName && match.name !== photoName) {
      await putPhoto({ ...savedRecord, name: match.name });
    }
    return { record: savedRecord, source: 'drive' };
  } catch (err) {
    return { record: null, source: 'drive_error', error: err.message || String(err) };
  }
}

export async function syncToDriveOAuth(onProgress = () => {}, options = {}) {
  const { priorityPhotoName = null, interactive = false } = options || {};
  if (_oauthSyncInProgress) {
    return {
      ok: false,
      busy: true,
      message: 'Une synchronisation Google Drive est déjà en cours...'
    };
  }
  const online = await isOnlineNow();
  if (!online) {
    return { ok: false, offline: true, message: 'Mode hors-ligne : la synchro reprendra au retour du réseau.' };
  }

  const settings = await getSettings();
  if (settings.driveMode !== 'oauth') {
    return { ok: false, unconfigured: true, message: 'Mode Google Drive Direct non actif.' };
  }

  _oauthSyncInProgress = true;
  try {
    const token = await ensureValidOAuthToken(settings, { interactive });
    onProgress('Vérification de votre dossier personnel Google Drive...');
    const ids = await ensureFoldersReady(token, settings);

    let [events, photos, drivePhotos] = await Promise.all([
      getAllEvents(),
      getAllPhotosMeta(),
      listDriveFiles(token, `'${escapeDriveQueryValue(ids.photosFolderId)}' in parents and trashed=false`, 'files(id,name,size)')
    ]);

    const dejaSurDrive = new Set(drivePhotos.map((f) => f.name));
    let addedFromRemote = 0;

    // 1. Pré-fusion avec le pointage.csv existant sur Drive
    if (ids.csvFileId) {
      try {
        onProgress('Fusion sécurisée avec pointage.csv sur Google Drive...');
        const remoteCsv = await downloadDriveText(token, ids.csvFileId);
        if (remoteCsv) {
          const mergedRes = await mergeAndPersistRemoteCsv(events, remoteCsv);
          events = mergedRes.merged;
          addedFromRemote = mergedRes.addedFromRemote;
        }
      } catch {
        // Si lecture distante échoue, on poursuit le push
      }
    }

    // 2. Sauvegarde du profil utilisateur + registre scellé SHA-256
    onProgress('Enregistrement du profil et du registre scellé SHA-256...');
    const profilJson = JSON.stringify(extractPublicProfileFromSettings(settings), null, 2);
    const profRes = await upsertDriveTextFile(token, {
      fileId: ids.profileFileId,
      name: 'profil_utilisateur.json',
      parentId: ids.rootFolderId,
      mimeType: 'application/json;charset=utf-8',
      content: profilJson
    });

    const certData = await genererCertificatScellement(events);
    const csvRes = await upsertDriveTextFile(token, {
      fileId: ids.csvFileId,
      name: 'pointage.csv',
      parentId: ids.rootFolderId,
      mimeType: 'text/csv;charset=utf-8',
      content: certData.csvContent
    });

    await Promise.all([
      upsertDriveTextFile(token, {
        name: 'pointage.csv.sha256',
        parentId: ids.rootFolderId,
        mimeType: 'text/plain;charset=utf-8',
        content: certData.sha256FileContent
      }),
      upsertDriveTextFile(token, {
        name: 'certificat_scellement.json',
        parentId: ids.rootFolderId,
        mimeType: 'application/json;charset=utf-8',
        content: JSON.stringify(certData.certificat, null, 2)
      })
    ]);

    if (profRes?.id || csvRes?.id) {
      await saveSettings({
        driveProfileFileId: profRes?.id || ids.profileFileId,
        driveCsvFileId: csvRes?.id || ids.csvFileId
      });
    }

    const serverTimestamp = csvRes?.modifiedTime || new Date().toISOString();
    const unsyncedEvents = events.filter((e) => !e.synced);
    for (const ev of unsyncedEvents) {
      await putEvent({ ...ev, synced: true, driveServerTime: serverTimestamp });
    }

    // 3. Envoi 1 par 1 des photos en attente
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
        await putPhoto({ ...ph, synced: true, driveServerTime: serverTimestamp });
        photosDejaPresentes++;
        if (priorityPhotoName && ph.name === priorityPhotoName) priorityPhotoSynced = true;
        continue;
      }

      onProgress(`Envoi pièce ${i + 1}/${pendingPhotos.length} (${ph.name})...`);
      try {
        const up = await uploadDriveBinaryFile(token, {
          name: ph.name,
          parentId: ids.photosFolderId,
          blob: ph.blob,
          mimeType: ph.blob.type || ph.mimeType || inferMimeFromFilename(ph.name)
        });
        await putPhoto({
          ...ph,
          synced: true,
          driveFileId: up?.id || ph.driveFileId || '',
          driveServerTime: up?.modifiedTime || serverTimestamp
        });
        dejaSurDrive.add(ph.name);
        photosEnvoyees++;
        if (priorityPhotoName && ph.name === priorityPhotoName) priorityPhotoSynced = true;
      } catch {
        photosEchouees++;
      }
    }

    return {
      ok: true,
      photosEnvoyees,
      photosDejaPresentes,
      photosEchouees,
      priorityPhotoSynced,
      eventsSynchronises: unsyncedEvents.length,
      addedFromRemote,
      totalEvents: events.length,
      hashGlobal: certData.hashGlobal,
      serverTimestamp,
      folderUrl: `https://drive.google.com/drive/folders/${ids.rootFolderId}`
    };
  } finally {
    _oauthSyncInProgress = false;
  }
}

export async function restoreFromDriveOAuth(onProgress = () => {}, inclurePhotos = true, onBatchProgress = null) {
  const online = await isOnlineNow();
  if (!online) throw new Error('Connexion Internet requise pour restaurer depuis Google Drive.');

  const settings = await getSettings();
  const token = await ensureValidOAuthToken(settings, { interactive: true });
  onProgress('Lecture de votre base personnelle sur Google Drive...');
  const ids = await ensureFoldersReady(token, settings);

  // 1. Registre pointage.csv
  let csvContent = '';
  const csvFile = ids.csvFileId
    ? { id: ids.csvFileId }
    : await findFileInFolder(token, 'pointage.csv', ids.rootFolderId);
  if (csvFile?.id) {
    csvContent = await downloadDriveText(token, csvFile.id);
  }
  const localEvents = await getAllEvents();
  const { merged, addedFromRemote } = await mergeAndPersistRemoteCsv(localEvents, csvContent);

  // 2. Profil utilisateur
  let profilRestaure = false;
  const profileFile = ids.profileFileId
    ? { id: ids.profileFileId }
    : (await findFileInFolder(token, 'profil_utilisateur.json', ids.rootFolderId)
      || await findFileInFolder(token, 'profil.json', ids.rootFolderId));
  if (profileFile?.id) {
    try {
      const txt = await downloadDriveText(token, profileFile.id);
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === 'object') {
        const safePatch = {};
        for (const k of PROFILE_SYNC_KEYS) {
          if (parsed[k] !== undefined) safePatch[k] = parsed[k];
        }
        if (Object.keys(safePatch).length > 0) {
          await saveSettings(safePatch);
          profilRestaure = true;
        }
      }
    } catch {
      // Ignorer JSON invalide
    }
  }

  if (typeof onBatchProgress === 'function') {
    await onBatchProgress({ phase: 'csv', eventsCount: merged.length });
  }

  // 3. Photos & pièces jointes
  let photosRestaurees = 0;
  let photosEchouees = 0;
  if (inclurePhotos) {
    const drivePhotos = await listDriveFiles(
      token,
      `'${escapeDriveQueryValue(ids.photosFolderId)}' in parents and trashed=false`,
      'files(id,name,mimeType,size,modifiedTime)'
    );
    const existantes = await getPhotoNamesSet();
    const byName = new Map();
    for (const f of drivePhotos) {
      if (f.name && !byName.has(f.name)) byName.set(f.name, f);
    }
    const manquantes = [...byName.values()]
      .filter((f) => !existantes.has(f.name))
      .sort((a, b) => String(b.name || '').localeCompare(String(a.name || '')));

    for (let i = 0; i < manquantes.length; i++) {
      const f = manquantes[i];
      onProgress(`Restauration pièce ${i + 1}/${manquantes.length} (${f.name})...`);
      try {
        const blob = await downloadDriveBlob(token, f.id, f.mimeType || inferMimeFromFilename(f.name));
        const computedSha = await sha256Blob(blob);
        await putPhoto({
          name: f.name,
          blob,
          hash: computedSha || '',
          exifDate: extraireDateNomFichier(f.name) || '',
          size: blob.size,
          synced: true,
          driveFileId: f.id
        });
        photosRestaurees++;
        if (typeof onBatchProgress === 'function' && (photosRestaurees % 5 === 0 || i === manquantes.length - 1)) {
          await onBatchProgress({ phase: 'photo', photosRestaurees, total: manquantes.length });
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
}
