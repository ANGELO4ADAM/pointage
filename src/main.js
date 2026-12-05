/**
 * Contrôleur principal de l'application Android Pointage Prud'hommes (Local-First + Google Drive).
 */

import {
  ACTIONS,
  JOURS_COURTS,
  SALARIE_ID,
  SALARIE_NOM,
  calculerDistanceMetres,
  formaterDateFr,
  nowParisISO,
  todayParisDate
} from './modules/constants.js';
import {
  calculerHashChaine,
  genererTokenSecret256,
  hasherPinLocal,
  sha256Blob,
  sha256Text,
  verifierPinLocal
} from './modules/crypto.js';
import {
  deleteEventById,
  deleteEventsByDate,
  findPhotoLocal,
  getAllEvents,
  getAllPhotosMeta,
  getPendingSyncCounts,
  getPhotoNamesSet,
  getSettings,
  hasHashInEvents,
  putEvent,
  putManyEvents,
  putPhoto,
  saveSettings
} from './modules/db.js';
import {
  calculerSyntheseJournee,
  detecterAnomalies,
  evaluerRobustesseEtAgenda,
  genererCertificatScellement,
  obtenirEtatJournee
} from './modules/audit.js';
import { auditerEtChiffrerCreances } from './modules/chiffrage.js';
import {
  isPdfFilename,
  parsePointageCsv,
  sanitizeAttachmentSlug,
  serializePointageCsv
} from './modules/csv_io.js';
import {
  buildReminderSchedule,
  checkReminderPermission,
  envoyerNotificationTest,
  evaluerAlerteOubliEnDirect,
  reprogrammerRappelsPointage,
  requestReminderPermission
} from './modules/reminders.js';
import {
  authenticateBiometric,
  base64ToBlob,
  capturerPhotoNative,
  extraireDateExifBlob,
  extraireDateNomFichier,
  isBiometricAvailable,
  isNativePlatform,
  isOnlineNow,
  obtenirPositionGPS,
  onNetworkReconnect,
  partagerOuTelechargerBlob
} from './modules/native.js';
import {
  extrairePointsGps,
  genererCarteBilanGps
} from './modules/geo_map.js';
import {
  isDriveConfigured,
  recupererPhotoDepuisDriveSiAbsente,
  restaurerDepuisGoogleDrive,
  synchroniserRegistreAutoAuDemarrage,
  synchroniserVersGoogleDrive,
  testerConnexionDrive
} from './modules/drive_sync.js';
import {
  connectGoogleDriveOAuth,
  disconnectGoogleDriveOAuth,
  provisionPersonalDriveDatabase,
  pushProfileOnlyOAuth
} from './modules/drive_oauth.js';
import {
  buildChiffragePdfBlob,
  buildRapportPointagePdfBlob,
  buildTop3PdfBlob,
  exporterKitAvocatZip,
  exporterPdfDirect
} from './modules/exports.js';

// --- ÉTAT EN MÉMOIRE DE L'INTERFACE ---
let currentEvents = [];
let currentSettings = null;
let currentPhotoNames = new Set();
let currentPhotoSyncMap = new Map();
let pendingPhoto = null; // { blob, exifDate, hash, previewUrl, isPdf, originalName, mimeType }
let pendingHorsZoneAction = null; // { actionLabel, options }
let regAttachment = null; // { blob, hash, isPdf, originalName, mimeType }
let activeMotifMode = null; // 'INCIDENT' | 'OBSERVATION'
let filterTop3Only = false;
let agendaSelectedMonth = ''; // '' = dernier mois dispo (ou 'ALL' pour tout)
let modalSelectedDate = null;
let actionLock = false;
let lastReminderSyncInfo = null;
let lastBatteryState = null; // { level, charging }
let activeModalObjectUrls = [];
let pinFailedAttempts = 0;
let pinLockedUntilMs = 0;
let discreetModeActive = false;
let biometricAvailable = false;
let profileUnlockedUntilMs = 0;
let profileFailedAttempts = 0;
let profileLockedUntilMs = 0;
let currentDayMapResult = null;
const PROFILE_UNLOCK_DURATION_MS = 10 * 60 * 1000;

function hasProfileSecret() {
  return Boolean(
    (currentSettings?.profilePwdHash && currentSettings?.profilePwdSalt) ||
    (currentSettings?.pinHash && currentSettings?.pinSalt)
  );
}

function isProfileUnlockedNow() {
  if (!hasProfileSecret()) return true;
  return Date.now() < profileUnlockedUntilMs;
}

async function verifyProfileSecret(candidate) {
  const val = String(candidate || '').trim();
  if (!val) return false;
  if (currentSettings?.profilePwdHash && currentSettings?.profilePwdSalt) {
    return verifierPinLocal(val, currentSettings.profilePwdHash, currentSettings.profilePwdSalt);
  }
  if (currentSettings?.pinHash && currentSettings?.pinSalt) {
    return verifierPinLocal(val, currentSettings.pinHash, currentSettings.pinSalt);
  }
  return false;
}

function unlockProfileSession(showBannerToast = true) {
  profileUnlockedUntilMs = Date.now() + PROFILE_UNLOCK_DURATION_MS;
  profileFailedAttempts = 0;
  profileLockedUntilMs = 0;
  $('profileUnlockModal')?.classList.add('hidden');
  if ($('profileUnlockInput')) $('profileUnlockInput').value = '';
  $('profileUnlockError')?.classList.add('hidden');
  applyProfileLockUI();
  if (showBannerToast) {
    showToast('🔓 Profil déverrouillé pour 10 minutes.', 'success', 3000);
  }
}

function lockProfileSession(notify = false) {
  profileUnlockedUntilMs = 0;
  applyProfileLockUI();
  if (notify) {
    showToast('🔒 Profil reverrouillé en lecture seule.', 'info', 2500);
  }
}

function applyProfileLockUI() {
  const tabEl = $('tab-profil');
  if (!tabEl) return;
  const hasSecret = hasProfileSecret();
  const unlocked = isProfileUnlockedNow();
  const locked = hasSecret && !unlocked;
  const canBio = biometricAvailable && currentSettings?.biometricEnabled !== false;

  tabEl.classList.toggle('profil-locked', locked);
  tabEl.querySelectorAll('input, select, textarea').forEach((el) => {
    if (el.dataset.alwaysEnabled === '1') {
      el.disabled = false;
      return;
    }
    el.disabled = locked;
  });

  const banner = $('profilLockBanner');
  const titleEl = $('profilLockTitle');
  const subEl = $('profilLockSub');
  const btnUnlock = $('btnUnlockProfil');
  const btnUnlockBio = $('btnUnlockProfilBio');
  const btnLock = $('btnLockProfil');
  const btnSaveProf = $('btnSaveProfil');

  if (banner) {
    banner.classList.toggle('unlocked', hasSecret && unlocked);
    banner.classList.toggle('advisory', !hasSecret);
  }

  if (!hasSecret) {
    if (titleEl) titleEl.textContent = '🛡️ Protection du Profil recommandée';
    if (subEl) subEl.textContent = 'Définissez un mot de passe Profil (section 4 ci-dessous) pour verrouiller vos infos personnelles.';
    btnUnlock?.classList.add('hidden');
    btnUnlockBio?.classList.add('hidden');
    btnLock?.classList.add('hidden');
    if (btnSaveProf) btnSaveProf.textContent = '💾 Enregistrer Profil & Contrat (+ Sync Drive)';
  } else if (locked) {
    if (titleEl) titleEl.textContent = '🔒 Profil verrouillé (lecture seule)';
    if (subEl) {
      subEl.textContent = currentSettings?.profilePwdHash
        ? 'Zone sensible protégée par votre mot de passe Profil.'
        : 'Zone sensible protégée par votre code PIN local.';
    }
    btnUnlock?.classList.remove('hidden');
    btnUnlockBio?.classList.toggle('hidden', !canBio);
    btnLock?.classList.add('hidden');
    if (btnSaveProf) btnSaveProf.textContent = '🔓 Déverrouiller pour enregistrer le Profil';
  } else {
    const remSec = Math.max(0, Math.ceil((profileUnlockedUntilMs - Date.now()) / 1000));
    const mm = String(Math.floor(remSec / 60)).padStart(2, '0');
    const ss = String(remSec % 60).padStart(2, '0');
    if (titleEl) titleEl.textContent = `🔓 Édition déverrouillée (${mm}:${ss})`;
    if (subEl) subEl.textContent = 'Vous pouvez modifier vos informations puis cliquer sur Enregistrer.';
    btnUnlock?.classList.add('hidden');
    btnUnlockBio?.classList.add('hidden');
    btnLock?.classList.remove('hidden');
    if (btnSaveProf) btnSaveProf.textContent = '💾 Enregistrer Profil & Contrat (+ Sync Drive)';
  }
}

function openProfileUnlockModal() {
  const modal = $('profileUnlockModal');
  if (!modal) return;
  const promptEl = $('profileUnlockPrompt');
  if (promptEl) {
    promptEl.textContent = currentSettings?.profilePwdHash
      ? 'Zone sensible protégée (10 min). Saisissez votre mot de passe Profil ou utilisez votre empreinte.'
      : 'Zone sensible protégée (10 min). Saisissez votre code PIN local ou utilisez votre empreinte.';
  }
  const canBio = biometricAvailable && currentSettings?.biometricEnabled !== false;
  $('btnModalProfileBio')?.classList.toggle('hidden', !canBio);
  $('profileUnlockError')?.classList.add('hidden');
  if ($('profileUnlockInput')) $('profileUnlockInput').value = '';
  modal.classList.remove('hidden');
  setTimeout(() => $('profileUnlockInput')?.focus(), 50);
}

async function openDayMapPreviewModal(dateStr) {
  const modal = $('dayMapModal');
  if (!modal || !dateStr) return;

  const dayEvents = currentEvents.filter((e) => e.date === dateStr);
  const pointsGps = extrairePointsGps(dayEvents, currentSettings);
  if (pointsGps.length === 0) {
    showToast(`📍 Aucun relevé GPS enregistré pour le ${dateStr}.`, 'info', 3500);
    return;
  }

  currentDayMapResult = null;
  $('dayMapModalTitle').textContent = `🗺️ Carte GPS — ${formaterDateFr(dateStr)}`;
  $('dayMapModalSub').textContent = `${pointsGps.length} relevé(s) GPS • Génération OpenStreetMap...`;
  $('dayMapLoadingBox').classList.remove('hidden');
  $('dayMapLoadingBox').textContent = '⏳ Génération de la carte GPS haute précision…';
  $('dayMapPreviewWrap').classList.add('hidden');
  $('btnShareDayMapPng').classList.add('hidden');
  modal.classList.remove('hidden');

  try {
    const synthese = calculerSyntheseJournee(dayEvents);
    const online = await isOnlineNow();
    const res = await genererCarteBilanGps(pointsGps, {
      dateCible: dateStr,
      synthese,
      settings: currentSettings,
      offline: !online
    });
    if (!res?.dataUrl) {
      $('dayMapLoadingBox').textContent = '⚠️ Impossible de générer la carte GPS pour cette journée.';
      return;
    }
    currentDayMapResult = res;
    $('dayMapPreviewImg').src = res.dataUrl;
    $('dayMapModalSub').textContent = `${res.surSiteCount}/${res.pointsCount} sur site • ${res.onlineTiles ? 'Fond OpenStreetMap' : 'Plan métrique hors-ligne'}`;
    $('dayMapShaText').textContent = `🔐 SHA-256 PNG : ${res.pngSha256}`;
    $('dayMapLoadingBox').classList.add('hidden');
    $('dayMapPreviewWrap').classList.remove('hidden');
    $('btnShareDayMapPng').classList.remove('hidden');
  } catch (err) {
    $('dayMapLoadingBox').textContent = `❌ Erreur carte GPS : ${err.message || err}`;
  }
}

function renderSmartReminderBanner(openConfirmSortieModalFn = null) {
  const box = $('smartReminderAlertBox');
  if (!box || !currentSettings) return;
  const alerte = evaluerAlerteOubliEnDirect(currentEvents, currentSettings);
  if (!alerte) {
    box.classList.add('hidden');
    box.classList.remove('smart-alert-danger');
    return;
  }
  box.classList.remove('hidden');
  box.classList.toggle('smart-alert-danger', alerte.level === 'danger');
  box.innerHTML = `
    <div class="card-header">
      <h3>${escapeHtml(alerte.title)}</h3>
      <span class="badge ${alerte.level === 'danger' ? 'badge-err' : 'badge-warn'}">Rappel intelligent</span>
    </div>
    <p class="small mt-4">${escapeHtml(alerte.message)}</p>
    <button type="button" id="btnSmartReminderAction" class="btn ${alerte.level === 'danger' ? 'btn-danger' : 'btn-amber-grad'} btn-block mt-8">
      ${escapeHtml(alerte.actionLabel)}
    </button>
  `;
  $('btnSmartReminderAction')?.addEventListener('click', () => {
    if (alerte.actionValue === ACTIONS.SORTIE && typeof openConfirmSortieModalFn === 'function') {
      openConfirmSortieModalFn();
    } else if (alerte.actionValue === ACTIONS.SORTIE) {
      $('btnPrimaryAction')?.click();
    } else {
      enregistrerPointage(alerte.actionValue);
    }
  });
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

function revokeModalObjectUrls() {
  for (const url of activeModalObjectUrls) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  activeModalObjectUrls = [];
}

function toggleDiscreetMode() {
  discreetModeActive = !discreetModeActive;
  const titleEl = document.querySelector('.topbar-title');
  const chipEl = document.querySelector('.sha-chip');
  if (titleEl) {
    titleEl.textContent = discreetModeActive ? 'Notes & Agenda' : "Pointage Prud'hommes";
  }
  if (chipEl) {
    chipEl.classList.toggle('hidden', discreetModeActive);
  }
  showToast(
    discreetModeActive ? '🕶️ Mode discret activé (double-clic bouclier pour revenir).' : '🛡️ Mode normal rétabli.',
    'info',
    2500
  );
}

const SERVICE_ACTIONS = new Set([
  ACTIONS.ENTREE,
  ACTIONS.PAUSE_DEPART,
  ACTIONS.PAUSE_RETOUR,
  ACTIONS.SORTIE
]);

const $ = (id) => document.getElementById(id);

function showToast(message, type = 'success', durationMs = 4000) {
  const el = $('toastBanner');
  el.textContent = message;
  el.className = `toast ${type === 'error' ? 'error' : type === 'info' ? 'info' : ''}`;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), durationMs);
}

function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} Mo`;
  return `${Math.max(1, Math.round(n / 1024))} Ko`;
}

function updateGpsLiveStrip(gps) {
  const bar = $('gpsLiveBar');
  const txt = $('gpsLiveText');
  const sub = $('gpsLiveSub');
  if (!bar || !txt || !currentSettings) return;
  const rayon = Number(currentSettings.gpsRayon) || 200;
  if (!gps) {
    bar.className = 'geo-banner';
    txt.textContent = 'GPS en attente / indisponible';
    if (sub) sub.textContent = `Limite ${rayon} m • Touchez GPS pour vérifier`;
    return;
  }
  const distM = calculerDistanceMetres(gps.lat, gps.lon, currentSettings.gpsLat, currentSettings.gpsLon);
  const surSite = distM <= rayon;
  bar.className = `geo-banner ${surSite ? 'ok' : 'warn'}`;
  txt.textContent = surSite
    ? `Présence sur site validée (${distM} m)`
    : `Hors zone : ${distM} m du magasin`;
  if (sub) {
    sub.textContent = `Limite ${rayon} m • Précision ±${gps.accuracy || 0} m`;
  }
}

async function checkGpsLive(silent = false) {
  const txt = $('gpsLiveText');
  const icon = $('gpsRefreshIcon');
  if (icon) icon.classList.add('spin');
  if (!silent && txt) txt.textContent = 'Recalibrage GPS en cours...';
  const gps = await obtenirPositionGPS(silent ? 6000 : 9000);
  if (icon) icon.classList.remove('spin');
  updateGpsLiveStrip(gps);
  if (!silent && !gps) {
    showToast('Impossible de capter le GPS. Vérifiez que la localisation est activée.', 'error');
  }
  return gps;
}

function setPendingPhoto(photoObj) {
  if (pendingPhoto?.previewUrl) {
    URL.revokeObjectURL(pendingPhoto.previewUrl);
  }
  pendingPhoto = photoObj;
  const wrap = $('photoPreviewWrap');
  const imgEl = $('photoPreviewImg');
  const pdfEl = $('photoPreviewPdfBadge');
  const led = $('monitorLed');
  const stLbl = $('monitorStatusLabel');
  if (!photoObj) {
    wrap.classList.add('hidden');
    if (led) led.className = 'led led-ok';
    if (stLbl) stLbl.textContent = 'Moniteur prêt';
    return;
  }
  if (led) led.className = 'led led-pending';
  if (stLbl) stLbl.textContent = 'Preuve en attente de scellement';
  if (photoObj.isPdf) {
    imgEl.classList.add('hidden');
    pdfEl.classList.remove('hidden');
    $('photoPreviewInfo').innerHTML = `<strong>📄 ${photoObj.originalName || 'document.pdf'}</strong><br><span class="tiny text-sky">${formatFileSize(photoObj.blob.size)}</span> • <code class="tiny text-amber">${photoObj.hash.slice(0, 14)}...</code>`;
  } else {
    pdfEl.classList.add('hidden');
    imgEl.classList.remove('hidden');
    imgEl.src = photoObj.previewUrl;
    $('photoPreviewInfo').innerHTML = `<strong>📸 ${photoObj.originalName || 'Photo prête'}</strong><br><code class="tiny text-amber">${photoObj.hash.slice(0, 14)}...</code>${photoObj.exifDate ? `<br><span class="tiny text-sky">EXIF : ${photoObj.exifDate}</span>` : ''}`;
  }
  wrap.classList.remove('hidden');
}

async function preparePhotoFromBlob(blob, originalName = '') {
  const fname = originalName || blob.name || '';
  const mime = blob.type || (isPdfFilename(fname) ? 'application/pdf' : 'image/jpeg');
  const isPdf = mime === 'application/pdf' || isPdfFilename(fname);
  const hash = await sha256Blob(blob);
  const exifDate = isPdf ? null : await extraireDateExifBlob(blob);
  const previewUrl = isPdf ? null : URL.createObjectURL(blob);
  setPendingPhoto({ blob, hash, exifDate, previewUrl, isPdf, originalName: fname, mimeType: mime });
}

function buildAttachmentFilename(horodatage, attachment) {
  const [dPart, tPart] = horodatage.split(' ');
  const [hh, mm, ss] = tPart.split(':');
  if (attachment.isPdf) {
    const slug = sanitizeAttachmentSlug(attachment.originalName || 'document');
    return `piece_jointe_${dPart}_${hh}h${mm}m${ss}s_${slug}.pdf`;
  }
  const isPng = attachment.mimeType === 'image/png' || /\.png$/i.test(attachment.originalName || '');
  return `ticket_preuve_${dPart}_${hh}h${mm}m${ss}s.${isPng ? 'png' : 'jpg'}`;
}

function triggerDriveSyncAfterWrite(nomPiece) {
  if (!currentSettings.autoSyncDrive || !isDriveConfigured(currentSettings)) {
    return;
  }
  showToast(
    nomPiece ? '☁️ Transfert de la pièce et du pointage vers Google Drive...' : '☁️ Transfert du pointage vers Google Drive...',
    'info',
    12000
  );
  synchroniserVersGoogleDrive((msg) => {
    if ($('syncStatusBox')) $('syncStatusBox').textContent = `⏳ ${msg}`;
  }, { priorityPhotoName: nomPiece || null }).then(async (res) => {
    await refreshAll();
    if (res.ok) {
      if (nomPiece && res.priorityPhotoSynced) {
        showToast('✅ Pièce justificative et pointage transférés sur Google Drive !', 'success', 5000);
      } else if (nomPiece && !res.priorityPhotoSynced) {
        showToast('⚠️ Pointage envoyé sur Drive, pièce restée en attente (réessai auto).', 'error', 6000);
      } else {
        showToast('✅ Pointage transféré sur Google Drive !', 'success', 4000);
      }
    } else if (res.offline) {
      showToast('📴 Hors-ligne : conservé en local, transfert Drive automatique dès reconnexion.', 'info', 5000);
    } else if (!res.busy) {
      showToast(`⚠️ Non transféré sur Drive : ${res.message}`, 'error', 6000);
    }
  }).catch((err) => {
    showToast(`⚠️ Échec transfert Google Drive (conservé en local) : ${err.message || err}`, 'error', 6000);
  });
}

// --- ENREGISTREMENT & SCELLEMENT D'UN POINTAGE ---
async function enregistrerPointage(
  actionLabel,
  { motif = '', requirePhoto = false, forceGps = true, bypassHorsZone = false, prefetchedGps = null } = {}
) {
  if (actionLock) return;
  if (requirePhoto && !pendingPhoto) {
    showToast('Veuillez d’abord prendre une photo ou choisir une capture / un PDF justificatif.', 'error');
    return;
  }

  actionLock = true;
  try {
    showToast('⏳ Géolocalisation & scellement SHA-256...', 'info', 8000);

    // 1. Géolocalisation & Alerte proactive Hors-Zone (avant création d'enregistrement)
    let gpsSegment = '';
    const rayon = Number(currentSettings.gpsRayon) || 200;
    if (forceGps) {
      const gps = prefetchedGps || await obtenirPositionGPS(7000);
      if (gps) {
        updateGpsLiveStrip(gps);
        const distM = calculerDistanceMetres(
          gps.lat,
          gps.lon,
          currentSettings.gpsLat,
          currentSettings.gpsLon
        );
        const surSite = distM <= rayon;

        if (!surSite && !bypassHorsZone && currentSettings.alerteHorsZone !== false && SERVICE_ACTIONS.has(actionLabel)) {
          pendingHorsZoneAction = {
            actionLabel,
            options: { motif, requirePhoto, forceGps, prefetchedGps: gps }
          };
          $('horsZoneMessage').textContent =
            `Vous êtes actuellement à ${distM.toLocaleString('fr-FR')} m du magasin (limite configurée : ${rayon} m). ` +
            `Pour une preuve optimale devant les Prud’hommes, pointez idéalement sur site.`;
          $('horsZoneStats').innerHTML =
            `Action : <strong>${actionLabel}</strong><br>` +
            `Distance mesurée : <strong>${distM.toLocaleString('fr-FR')} m</strong> (précision GPS : ±${gps.accuracy || 0} m)<br>` +
            `Position : <code>${gps.lat.toFixed(6)}, ${gps.lon.toFixed(6)}</code>`;
          $('horsZoneModal').classList.remove('hidden');
          return;
        }

        const statutSite = surSite
          ? '✅ PRÉSENCE VALIDÉE SUR SITE'
          : (actionLabel === ACTIONS.GPS ? '❌ HORS SITE' : '📍 Position GPS');
        gpsSegment = `${statutSite} (${distM}m) - Lat: ${gps.lat.toFixed(6)}, Lon: ${gps.lon.toFixed(6)}`;
      } else if (actionLabel === ACTIONS.GPS) {
        showToast('Impossible de capter le GPS. Activez la localisation sur votre téléphone.', 'error');
        return;
      }
    }

    // 2. Horodatage courant Europe/Paris
    const horodatage = nowParisISO();
    const dateJour = horodatage.slice(0, 10);

    // 3. Anti-doublon pièce jointe SHA-256
    let nomPhoto = '';
    let hashPhoto = '';
    if (pendingPhoto) {
      const isDup = await hasHashInEvents(pendingPhoto.hash);
      if (isDup) {
        showToast('⚠️ Doublon détecté : cette pièce justificative est déjà scellée dans le registre.', 'error');
        setPendingPhoto(null);
        return;
      }
      nomPhoto = buildAttachmentFilename(horodatage, pendingPhoto);
      hashPhoto = pendingPhoto.hash;

      await putPhoto({
        name: nomPhoto,
        blob: pendingPhoto.blob,
        hash: hashPhoto,
        date: dateJour,
        exifDate: pendingPhoto.exifDate || '',
        size: pendingPhoto.blob.size,
        mimeType: pendingPhoto.mimeType || pendingPhoto.blob.type || 'image/jpeg',
        kind: pendingPhoto.isPdf ? 'pdf' : 'image',
        originalName: pendingPhoto.originalName || nomPhoto,
        synced: false
      });
    }

    // 4. Construction du détail compatible pointage.csv
    const userTag = `Utilisateur: ${currentSettings.salarieNom || SALARIE_NOM} (ID: ${SALARIE_ID} - Android)`;
    const motifClean = String(motif || '').replace(/;/g, ',').replace(/\r?\n/g, ' ').trim();
    let detail = '';

    if (actionLabel === ACTIONS.INCIDENT) {
      const parts = [];
      if (nomPhoto) parts.push(`Fichier: ${nomPhoto}`);
      parts.push(`Motif: ${motifClean || 'Incident constaté sur site'}`);
      if (gpsSegment) parts.push(gpsSegment);
      parts.push(userTag);
      detail = parts.join(' - ');
    } else if (actionLabel === ACTIONS.OBSERVATION) {
      const parts = [motifClean || 'Observation factuelle'];
      if (nomPhoto) parts.push(nomPhoto);
      if (gpsSegment) parts.push(gpsSegment);
      parts.push(userTag);
      detail = parts.join(' - ');
    } else {
      const parts = [];
      if (nomPhoto) parts.push(nomPhoto);
      if (motifClean) parts.push(motifClean);
      if (gpsSegment) parts.push(gpsSegment);
      if (parts.length === 0) parts.push('Pointage Mobile Autonome');
      parts.push(userTag);
      detail = parts.join(' - ');
    }

    // 5. Calcul SHA-256 (empreinte pièce ou texte) + chaînage cryptographique
    const prevHash = currentEvents.length > 0 ? currentEvents[currentEvents.length - 1].hash : 'GENESIS';
    let hashPreuve = hashPhoto;
    if (!hashPreuve || actionLabel === ACTIONS.INCIDENT || actionLabel === ACTIONS.OBSERVATION) {
      hashPreuve = await sha256Text(`${horodatage}|${actionLabel}|${detail}|${hashPhoto}`);
    }
    const chainHash = await calculerHashChaine(prevHash, horodatage, actionLabel, detail, hashPreuve);

    const newEvent = {
      id: `${horodatage}__${actionLabel}__${hashPreuve.slice(0, 12)}`,
      dateHeure: horodatage,
      date: dateJour,
      action: actionLabel,
      detail,
      hash: hashPreuve,
      chainHash,
      photoName: nomPhoto || null,
      synced: false,
      source: 'android_local'
    };

    await putEvent(newEvent);
    setPendingPhoto(null);
    activeMotifMode = null;
    $('motifDrawer').classList.add('hidden');
    $('motifInput').value = '';

    await refreshAll();
    showToast(`✅ ${actionLabel} scellé à ${horodatage.slice(11)} !`, 'success');

    // 6. Auto-synchronisation immédiate vers Google Drive
    triggerDriveSyncAfterWrite(nomPhoto);
  } catch (err) {
    showToast(`Erreur : ${err.message || err}`, 'error', 5000);
  } finally {
    actionLock = false;
  }
}

// --- RÉGULARISATION D'OUBLI GUIDÉE ---
const DEFAULT_TIME_BY_ACTION = {
  [ACTIONS.ENTREE]: '09:00',
  [ACTIONS.PAUSE_DEPART]: '12:30',
  [ACTIONS.PAUSE_RETOUR]: '13:30',
  [ACTIONS.SORTIE]: '20:00'
};

function updateRegWarning() {
  const box = $('regWarningBox');
  if (!box) return;
  const dateStr = $('regDateInput').value;
  const act = $('regActionSelect').value;
  if (!dateStr || !act) {
    box.classList.add('hidden');
    return;
  }
  const dayEvents = currentEvents.filter((e) => e.date === dateStr);
  const sameAction = dayEvents.find((e) => e.action === act);
  if (sameAction) {
    box.textContent = `⚠️ Un pointage "${act}" existe déjà le ${dateStr} à ${sameAction.dateHeure.slice(11)}. Vérifiez avant d'ajouter pour éviter un doublon.`;
    box.classList.remove('hidden');
  } else {
    box.classList.add('hidden');
  }
}

function openRegularisationModal(dateStr = todayParisDate(), suggestedAction = ACTIONS.SORTIE) {
  regAttachment = null;
  $('regDateInput').value = dateStr || todayParisDate();
  $('regActionSelect').value = suggestedAction || ACTIONS.SORTIE;
  $('regTimeInput').value = DEFAULT_TIME_BY_ACTION[suggestedAction] || '20:00';
  $('regMotifInput').value = '';
  $('regFileInput').value = '';
  $('regFileInfo').classList.add('hidden');
  $('regFileInfo').textContent = '';
  updateRegWarning();
  $('regularisationModal').classList.remove('hidden');
}

async function soumettreRegularisation() {
  const dateStr = $('regDateInput').value.trim();
  const timeStr = $('regTimeInput').value.trim();
  const actionLabel = $('regActionSelect').value;
  const motif = $('regMotifInput').value.trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    showToast('Veuillez sélectionner une date valide.', 'error');
    return;
  }
  if (!/^\d{2}:\d{2}$/.test(timeStr)) {
    showToast('Veuillez saisir une heure réelle valide (HH:MM).', 'error');
    return;
  }
  if (motif.length < 4) {
    showToast('Veuillez indiquer un motif factuel de régularisation.', 'error');
    return;
  }

  const horodatage = `${dateStr} ${timeStr}:00`;
  const saisieAt = nowParisISO().slice(0, 16);
  const motifClean = motif.replace(/;/g, ',').replace(/\r?\n/g, ' ').trim();
  const userTag = `Utilisateur: ${currentSettings.salarieNom || SALARIE_NOM} (ID: ${SALARIE_ID} - Android)`;

  let nomPiece = '';
  let hashPiece = '';
  if (regAttachment) {
    const isDup = await hasHashInEvents(regAttachment.hash);
    if (isDup) {
      showToast('⚠️ Ce fichier justificatif est déjà scellé dans le registre.', 'error');
      return;
    }
    nomPiece = buildAttachmentFilename(horodatage, regAttachment);
    hashPiece = regAttachment.hash;
    await putPhoto({
      name: nomPiece,
      blob: regAttachment.blob,
      hash: hashPiece,
      date: dateStr,
      exifDate: '',
      size: regAttachment.blob.size,
      mimeType: regAttachment.mimeType,
      kind: regAttachment.isPdf ? 'pdf' : 'image',
      originalName: regAttachment.originalName || nomPiece,
      synced: false
    });
  }

  const parts = [];
  if (nomPiece) parts.push(`Fichier: ${nomPiece}`);
  parts.push(`Régularisation manuelle (saisie le ${saisieAt})`);
  parts.push(`Motif: ${motifClean}`);
  parts.push(userTag);
  const detail = parts.join(' - ');

  const prevHash = currentEvents.length > 0 ? currentEvents[currentEvents.length - 1].hash : 'GENESIS';
  const hashPreuve = await sha256Text(`${horodatage}|${actionLabel}|${detail}|${hashPiece}`);
  const chainHash = await calculerHashChaine(prevHash, horodatage, actionLabel, detail, hashPreuve);

  await putEvent({
    id: `${horodatage}__${actionLabel}__${hashPreuve.slice(0, 12)}`,
    dateHeure: horodatage,
    date: dateStr,
    action: actionLabel,
    detail,
    hash: hashPreuve,
    chainHash,
    photoName: nomPiece || null,
    synced: false,
    source: 'android_regularisation'
  });

  regAttachment = null;
  $('regularisationModal').classList.add('hidden');
  await refreshAll();
  if (!$('dayModal').classList.contains('hidden') && modalSelectedDate === dateStr) {
    await openDayModal(dateStr);
  }
  showToast(`✅ Régularisation ${actionLabel} (${dateStr} à ${timeStr}) scellée SHA-256 !`, 'success', 4500);
  triggerDriveSyncAfterWrite(nomPiece);
}

// --- RAFRAÎCHISSEMENT DE TOUTE L'INTERFACE ---
async function refreshAll() {
  const [events, settings, photoNames, photosMeta] = await Promise.all([
    getAllEvents(),
    getSettings(),
    getPhotoNamesSet(),
    getAllPhotosMeta()
  ]);
  currentEvents = events;
  currentSettings = settings;
  currentPhotoNames = photoNames;
  currentPhotoSyncMap = new Map(photosMeta.map((p) => [p.name, Boolean(p.synced)]));

  await renderSyncHeader();
  renderPointerTab();
  renderAgendaTab();
  renderChiffrageTab();
  lastReminderSyncInfo = await reprogrammerRappelsPointage(currentEvents, currentSettings);
  await renderSyncTab();
}

async function renderSyncHeader() {
  const counts = await getPendingSyncCounts();
  const online = await isOnlineNow();
  const pill = $('btnQuickSync');
  const dot = $('syncDot');
  const txt = $('syncPillText');
  const totalPending = counts.pendingEvents + counts.pendingPhotos;

  if (!online) {
    if (pill) pill.className = 'sync-pill sync-off';
    dot.className = 'dot offline';
    txt.textContent = `Hors-ligne (${totalPending})`;
  } else if (!isDriveConfigured(currentSettings)) {
    if (pill) pill.className = 'sync-pill';
    dot.className = 'dot';
    txt.textContent = 'Local';
  } else if (totalPending > 0) {
    if (pill) pill.className = 'sync-pill';
    dot.className = 'dot pending';
    txt.textContent = `Sync (${totalPending})`;
  } else {
    if (pill) pill.className = 'sync-pill sync-ok';
    dot.className = 'dot online';
    txt.textContent = 'À jour ✓';
  }

  $('syncQueueBadge').textContent = totalPending > 0 ? `${totalPending} en attente` : '✓ Synchronisé';
  $('syncQueueBadge').className = `badge ${totalPending > 0 ? 'badge-warn' : 'badge-ok'}`;
  if ($('driveSummarySub')) {
    $('driveSummarySub').textContent = `${counts.totalEvents} pointages • ${counts.totalPhotos} pièces archivées`;
  }
}

function renderBatteryBanner() {
  const box = $('batteryWarnBox');
  if (!box) return;
  if (!lastBatteryState || lastBatteryState.charging || lastBatteryState.level > 0.15) {
    box.classList.add('hidden');
    return;
  }
  const etat = obtenirEtatJournee(currentEvents, todayParisDate());
  if (!etat.aEntree || etat.estCloturee) {
    box.classList.add('hidden');
    return;
  }
  const pct = Math.round(lastBatteryState.level * 100);
  box.innerHTML = `
    <div class="card-header">
      <h3>🔋 Batterie faible (${pct} %) — Journée encore ouverte</h3>
      <span class="badge badge-err">Sécurité</span>
    </div>
    <p class="small mt-8">
      Pensez à faire une <strong>photo + GPS de sécurité</strong> maintenant avant une éventuelle coupure du téléphone. Si la sortie est manquée, vous pourrez la régulariser proprement via <strong>🛠️ Régulariser</strong> après recharge.
    </p>
  `;
  box.classList.remove('hidden');
}

function initBatteryMonitor() {
  if (typeof navigator === 'undefined' || typeof navigator.getBattery !== 'function') return;
  navigator.getBattery().then((bat) => {
    const syncBat = () => {
      lastBatteryState = { level: bat.level, charging: bat.charging };
      renderBatteryBanner();
    };
    syncBat();
    bat.addEventListener('levelchange', syncBat);
    bat.addEventListener('chargingchange', syncBat);
  }).catch(() => {});
}

function renderPointerTab() {
  renderBatteryBanner();
  const today = todayParisDate();
  const todayEvsAll = currentEvents.filter((e) => e.date === today);
  const etat = obtenirEtatJournee(currentEvents, today);
  const synthToday = calculerSyntheseJournee(todayEvsAll);
  const hourNow = Number(nowParisISO().slice(11, 13));

  $('todayDateBadge').textContent = formaterDateFr(today);
  if ($('todayDurationBadge')) $('todayDurationBadge').textContent = synthToday.dureeNetteSeule || '00h 00m';
  if ($('todayJournalSub')) $('todayJournalSub').textContent = `Chaîne probatoire du ${today.split('-').reverse().join('/')}`;
  const stBadge = $('todayStateBadge');
  stBadge.textContent = etat.estCloturee ? 'Journée Clôturée' : (etat.aEntree ? 'En service' : 'Non démarrée');
  stBadge.className = `badge ${etat.estCloturee ? 'badge-ok' : (etat.aEntree ? 'badge-warn' : 'badge-info')}`;
  $('todayStatusLabel').textContent = etat.statutLabel;

  const btnMain = $('btnPrimaryAction');
  const btnSortieSec = $('btnSecondarySortie');
  btnSortieSec.classList.add('hidden');

  btnMain.className = 'btn btn-primary-big';
  if (etat.estCloturee) {
    btnMain.textContent = '🔒 Journée Clôturée';
    btnMain.classList.add('state-closed');
    btnMain.disabled = true;
  } else {
    btnMain.disabled = false;
    btnMain.textContent = etat.prochaineAction;
    if (etat.prochaineAction.includes('Pause')) {
      btnMain.classList.add('state-pause');
      if (hourNow >= 16) btnSortieSec.classList.remove('hidden');
    } else if (etat.prochaineAction.includes('Sortie')) {
      btnMain.classList.add('state-sortie');
    }
  }

  // Anomalies proactives
  // Alerte intelligente d'oubli en direct (retour pause / 6h sans pause / sortie soir)
  renderSmartReminderBanner();

  const anomalies = detecterAnomalies(currentEvents, currentSettings.joursReposHebdo);
  const anoBox = $('anomaliesBox');
  if (anomalies.length === 0) {
    anoBox.classList.add('hidden');
  } else {
    anoBox.classList.remove('hidden');
    anoBox.innerHTML = `
      <div class="card-header">
        <h3>⚠️ ${anomalies.length} anomalie(s) détectée(s)</h3>
        <span class="badge badge-warn">Correction 1 clic</span>
      </div>
      <div class="stack-sm mt-8">
        ${anomalies.map((a) => `
          <div class="timeline-item">
            <div class="timeline-top">
              <span class="badge badge-warn">${a.date}</span>
              <span class="small">${a.description}</span>
            </div>
            <div class="row-2 mt-8">
              <button type="button" class="btn btn-sm btn-emerald" data-fix-id="${a.eventId}" data-fix-action="${a.actionProposee}">
                ⚡ Reclasser en ${a.actionProposee}
              </button>
              ${a.peutSupprimer
                ? `<button type="button" class="btn btn-sm btn-outline-danger" data-del-id="${a.eventId}">🗑️ Supprimer doublon</button>`
                : `<button type="button" class="btn btn-sm btn-amber" data-reg-date="${a.date}" data-reg-action="${a.actionProposee}">🛠️ Saisir heure réelle</button>`}
            </div>
          </div>
        `).join('')}
      </div>
    `;

    anoBox.querySelectorAll('[data-fix-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ev = currentEvents.find((e) => e.id === btn.dataset.fixId);
        if (!ev) return;
        await putEvent({ ...ev, action: btn.dataset.fixAction, synced: false });
        await refreshAll();
        showToast('✅ Anomalie régularisée et rescellée SHA-256.', 'success');
      });
    });
    anoBox.querySelectorAll('[data-del-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await deleteEventById(btn.dataset.delId);
        await refreshAll();
        showToast('🗑️ Doublon supprimé et registre rescellé.', 'success');
      });
    });
    anoBox.querySelectorAll('[data-reg-date]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openRegularisationModal(btn.dataset.regDate, btn.dataset.regAction || ACTIONS.SORTIE);
      });
    });
  }

  // Liste du jour
  const todayEvs = currentEvents.filter((e) => e.date === today);
  const listEl = $('todayEventsList');
  if (todayEvs.length === 0) {
    listEl.innerHTML = '<div class="small muted text-center">Aucun pointage enregistré aujourd’hui.</div>';
  } else {
    listEl.innerHTML = [...todayEvs].reverse().map((ev) => {
      const hasPhoto = Boolean(ev.photoName);
      const photoSynced = !hasPhoto || currentPhotoSyncMap.get(ev.photoName) !== false;
      let badgeCls = 'badge-warn';
      let badgeTxt = '📱 En attente Drive';
      if (ev.synced && photoSynced) {
        badgeCls = 'badge-ok';
        badgeTxt = hasPhoto ? '☁️ Photo sur Drive' : '☁️ Sur Drive';
      } else if (ev.synced && !photoSynced) {
        badgeCls = 'badge-warn';
        badgeTxt = '⏳ Photo à envoyer';
      }
      const evCls = /Sortie/i.test(ev.action)
        ? 'ev-sortie'
        : (/Entrée|Entree/i.test(ev.action) ? 'ev-entree' : (/INCIDENT/i.test(ev.action) ? 'ev-incident' : ''));
      return `
      <div class="timeline-item ${evCls}">
        <div class="timeline-top">
          <span class="timeline-hour">${ev.dateHeure.slice(11)}</span>
          <span class="timeline-action">${ev.action}</span>
          <span class="badge ${badgeCls}">${badgeTxt}</span>
        </div>
        <div class="timeline-detail">${ev.detail}</div>
        <div class="timeline-hash">🔐 ${ev.hash ? ev.hash.slice(0, 28) + '...' : 'N/A'}</div>
      </div>
    `;
    }).join('');
  }
}

function renderAgendaTab() {
  const audit = evaluerRobustesseEtAgenda(
    currentEvents,
    currentPhotoNames,
    currentSettings.joursReposHebdo,
    Number(currentSettings.gpsRayon) || 200
  );
  const scoreMoy = audit.resume.scoreGlobalMoyen;
  $('kpiTotalHeures').textContent = `${audit.resume.totalHeures.toFixed(2)} h`;
  $('kpiTotalJours').textContent = String(audit.resume.totalJours);
  $('kpiScoreMoyen').textContent = `${scoreMoy}/100`;
  $('kpiTop3').textContent = String(audit.resume.totalTop3);
  if ($('kpiScoreBar')) $('kpiScoreBar').style.width = `${Math.max(0, Math.min(100, scoreMoy))}%`;
  if ($('kpiScoreTag')) {
    $('kpiScoreTag').textContent = scoreMoy >= 90 ? 'Élite' : (scoreMoy >= 75 ? 'Solide' : 'À renforcer');
  }
  if ($('exportJoursBadge')) $('exportJoursBadge').textContent = `${audit.resume.totalJours} JOURS`;
  if ($('exportTop3Badge')) $('exportTop3Badge').textContent = `${audit.resume.totalTop3} PREUVES`;

  $('btnFilterTop3').textContent = filterTop3Only ? '🎯 Top 3 : ACTIF' : '🎯 Top 3 : OFF';

  // Chips jours de repos hebdo
  const chipsEl = $('reposChips');
  chipsEl.innerHTML = JOURS_COURTS.map((lbl, idx) => {
    const active = currentSettings.joursReposHebdo.includes(idx);
    return `<button type="button" class="chip ${active ? 'active' : ''}" data-wd="${idx}">🛌 ${lbl}</button>`;
  }).join('');

  chipsEl.querySelectorAll('[data-wd]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.wd);
      const set = new Set(currentSettings.joursReposHebdo);
      if (set.has(idx)) set.delete(idx); else set.add(idx);
      await saveSettings({ joursReposHebdo: [...set].sort((a, b) => a - b) });
      await refreshAll();
    });
  });

  // Classeur par Mois + Frise d'Intensité Mensuelle (Studio V2)
  const MOIS_NOMS = ['Jan.', 'Fév.', 'Mars', 'Avr.', 'Mai', 'Juin', 'Juil.', 'Août', 'Sept.', 'Oct.', 'Nov.', 'Déc.'];
  const allDates = Object.keys(audit.joursEvalues || {}).sort();
  const monthsList = [...new Set(allDates.map((d) => d.slice(0, 7)))].sort();
  const binderCard = $('agendaBinderCard');
  const tabsEl = $('agendaMonthTabs');
  const hmBox = $('agendaHeatmapBox');
  const mSumEl = $('agendaMonthSummary');

  if (monthsList.length === 0) {
    if (binderCard) binderCard.classList.add('hidden');
  } else {
    if (binderCard) binderCard.classList.remove('hidden');
    if (!agendaSelectedMonth || (agendaSelectedMonth !== 'ALL' && !monthsList.includes(agendaSelectedMonth))) {
      agendaSelectedMonth = monthsList[monthsList.length - 1];
    }

    const fmtYm = (ym) => {
      const [yy, mm] = ym.split('-').map(Number);
      return `${MOIS_NOMS[(mm || 1) - 1]} ${yy}`;
    };

    if (tabsEl) {
      tabsEl.innerHTML = [
        `<button type="button" class="binder-m-tab ${agendaSelectedMonth === 'ALL' ? 'active' : ''}" data-agenda-ym="ALL">📚 Tous</button>`,
        ...monthsList.map((ym) => {
          const hrsM = allDates
            .filter((d) => d.startsWith(ym))
            .reduce((acc, d) => acc + (audit.joursEvalues[d]?.dureeDecimale || 0), 0);
          return `<button type="button" class="binder-m-tab ${agendaSelectedMonth === ym ? 'active' : ''}" data-agenda-ym="${ym}">
            <span>${fmtYm(ym)}</span>
            <span class="tiny text-sky">${hrsM.toFixed(0)}h</span>
          </button>`;
        })
      ].join('');

      tabsEl.querySelectorAll('[data-agenda-ym]').forEach((btn) => {
        btn.addEventListener('click', () => {
          agendaSelectedMonth = btn.dataset.agendaYm;
          renderAgendaTab();
        });
      });
    }

    const hmTargetYm = agendaSelectedMonth === 'ALL' ? monthsList[monthsList.length - 1] : agendaSelectedMonth;
    const [hmY, hmM] = hmTargetYm.split('-').map(Number);
    const firstDow = (new Date(hmY, hmM - 1, 1).getDay() + 6) % 7; // 0=Lun..6=Dim
    const daysInM = new Date(hmY, hmM, 0).getDate();
    let mHours = 0;
    let mDep10 = 0;
    const tiles = [];
    for (let pad = 0; pad < firstDow; pad++) {
      tiles.push('<div class="agenda-hm-tile hm-empty"></div>');
    }
    for (let dayN = 1; dayN <= daysInM; dayN++) {
      const iso = `${hmY}-${String(hmM).padStart(2, '0')}-${String(dayN).padStart(2, '0')}`;
      const jInfo = audit.joursEvalues[iso];
      let cls = '';
      if (jInfo && jInfo.dureeDecimale > 0) {
        mHours += jInfo.dureeDecimale;
        if (jInfo.dureeDecimale > 10) { cls = 'hm-l3'; mDep10++; }
        else if (jInfo.dureeDecimale > 8) cls = 'hm-l2';
        else cls = 'hm-l1';
      }
      const topCls = jInfo?.estTop3 ? 'hm-top3' : '';
      tiles.push(
        `<button type="button" class="agenda-hm-tile ${cls} ${topCls}" data-hm-date="${iso}">${dayN}</button>`
      );
    }
    if (mSumEl) {
      mSumEl.textContent = `${fmtYm(hmTargetYm)} • ${mHours.toFixed(1)}h${mDep10 > 0 ? ` • ${mDep10}×>10h` : ''}`;
    }
    if (hmBox) {
      hmBox.innerHTML = `
        <div class="agenda-hm-dow"><span>L</span><span>M</span><span>M</span><span>J</span><span>V</span><span>S</span><span class="text-amber">D</span></div>
        <div class="agenda-hm-grid">${tiles.join('')}</div>
        <div class="agenda-hm-legend">
          <span>🟢 ≤8h • 🔵 8-10h • 🔴 >10h • ★ Top 3</span>
          <span>Touchez un jour</span>
        </div>
      `;
      hmBox.querySelectorAll('[data-hm-date]').forEach((b) => {
        b.addEventListener('click', () => openDayModal(b.dataset.hmDate));
      });
    }
  }

  // Rubans hebdomadaires (filtrés par mois sélectionné dans le classeur)
  const weeksEl = $('weeksContainer');
  const allWeeks = Object.values(audit.semainesIso);
  const weeks = (agendaSelectedMonth && agendaSelectedMonth !== 'ALL')
    ? allWeeks.filter((sem) => sem.jours7j.some((j) => j.date.startsWith(agendaSelectedMonth)))
    : allWeeks;
  if (weeks.length === 0) {
    weeksEl.innerHTML = '<div class="card small muted text-center">Importez votre pointage.csv ou effectuez votre premier pointage pour afficher l’agenda.</div>';
    return;
  }

  weeksEl.innerHTML = weeks.map((sem) => `
    <div class="week-card">
      <div class="week-head">
        <strong>${sem.label}</strong>
        <span class="badge ${sem.totalHeures > 48 ? 'badge-err' : 'badge-info'}">
          ${sem.totalHeures.toFixed(2)} h ${sem.totalHeuresSup > 0 ? `(+${sem.totalHeuresSup.toFixed(1)}h sup)` : ''}
        </span>
      </div>
      <div class="week-grid">
        ${sem.jours7j.map((j) => {
          const dimmed = filterTop3Only && !j.estTop3 ? 'dimmed' : '';
          const topCls = j.estTop3 ? 'top3' : '';
          return `
            <div class="day-tile ${j.statutCouleur} ${topCls} ${dimmed}" data-open-date="${j.date}">
              <div class="tile-dow">${j.jourCourt}</div>
              <div class="tile-num">${j.jourNum}</div>
              <div class="tile-hrs">${j.dureeDecimale > 0 ? j.dureeDecimale.toFixed(1) + 'h' : j.dureeStr}</div>
              <div class="tile-star">${j.estTop3 ? `★#${j.rangTop3}` : (j.scoreRobustesse ? j.grade : '')}</div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `).join('');

  weeksEl.querySelectorAll('[data-open-date]').forEach((tile) => {
    tile.addEventListener('click', () => openDayModal(tile.dataset.openDate));
  });
}

async function openDayModal(dateStr) {
  const audit = evaluerRobustesseEtAgenda(
    currentEvents,
    currentPhotoNames,
    currentSettings.joursReposHebdo,
    Number(currentSettings.gpsRayon) || 200
  );
  const j = audit.joursEvalues[dateStr];
  if (!j) {
    showToast(`Aucun pointage enregistré le ${dateStr}.`, 'info', 2500);
    return;
  }
  modalSelectedDate = dateStr;
  $('modalDayTitle').textContent = j.dateFr;
  $('modalDaySub').textContent = `${j.statutLabel} • Score ${j.scoreRobustesse}/100 (${j.grade})`;

  $('modalDaySummary').innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Entrée</div><div class="kpi-value small">${j.heureEntree}</div></div>
    <div class="kpi-card"><div class="kpi-label">Sortie</div><div class="kpi-value small">${j.heureSortie}</div></div>
    <div class="kpi-card"><div class="kpi-label">Pause</div><div class="kpi-value small">${j.pauseStr}</div></div>
    <div class="kpi-card"><div class="kpi-label">Net</div><div class="kpi-value small text-sky">${j.dureeDecimale.toFixed(2)} h</div></div>
  `;

  revokeModalObjectUrls();
  $('modalDayEvents').innerHTML = j.evenements.map((ev) => `
    <div class="timeline-item">
      <div class="timeline-top">
        <span class="timeline-hour">${escapeHtml(ev.dateHeure.slice(11))}</span>
        <span class="timeline-action">${escapeHtml(ev.action)}</span>
      </div>
      <div class="timeline-detail">${escapeHtml(ev.detail)}</div>
      <div class="timeline-hash">🔐 ${escapeHtml(ev.hash || 'N/A')}</div>
    </div>
  `).join('');

  const photosBox = $('modalDayPhotos');
  photosBox.innerHTML = '';
  const hasDriveCfg = Boolean(currentSettings?.driveScriptUrl && currentSettings?.driveSecretToken);

  const renderAttachmentCard = (card, ph, rec, fromDrive = false) => {
    const isPdf = isPdfFilename(ph.nom) || rec.blob.type === 'application/pdf';
    const safeName = escapeHtml(ph.nom);
    const safeHash = escapeHtml((ph.hash || '').slice(0, 14));
    if (isPdf) {
      card.innerHTML = `
        <div class="pdf-card-preview">
          <div class="pdf-card-icon">📄</div>
          <button type="button" class="btn btn-sm btn-primary" data-open-pdf>Ouvrir / Partager</button>
        </div>
        <div class="photo-card-cap">${fromDrive ? '☁️ ' : ''}${safeName}<br>🔐 ${safeHash}...</div>
      `;
      card.querySelector('[data-open-pdf]')?.addEventListener('click', () => {
        partagerOuTelechargerBlob(rec.blob, ph.nom, 'application/pdf');
      });
    } else {
      const url = URL.createObjectURL(rec.blob);
      activeModalObjectUrls.push(url);
      card.innerHTML = `<img src="${url}" alt="${safeName}" /><div class="photo-card-cap">${fromDrive ? '☁️ ' : ''}${safeName}<br>🔐 ${safeHash}...</div>`;
    }
  };

  if (j.photos.length === 0) {
    photosBox.innerHTML = '<div class="small muted">Aucune photo ou pièce jointe associée.</div>';
  } else {
    for (const ph of j.photos) {
      const evDateHeure = `${dateStr} ${ph.heure || '12:00:00'}`;
      const rec = await findPhotoLocal(ph.nom, ph.hash, evDateHeure);
      const card = document.createElement('div');
      card.className = 'photo-card';

      if (rec?.blob) {
        renderAttachmentCard(card, ph, rec, false);
        photosBox.appendChild(card);
      } else if (hasDriveCfg) {
        card.innerHTML = `<div class="photo-card-cap">☁️ <strong>${ph.nom}</strong><br><em>Recherche automatique sur Google Drive...</em></div>`;
        photosBox.appendChild(card);

        // Récupération automatique à la demande depuis Google Drive (et mise en cache locale)
        recupererPhotoDepuisDriveSiAbsente(ph.nom, ph.hash, evDateHeure).then((res) => {
          if (res?.record?.blob) {
            renderAttachmentCard(card, ph, res.record, true);
            currentPhotoNames.add(ph.nom);
          } else if (res?.source === 'offline') {
            card.innerHTML = `<div class="photo-card-cap">📴 ${ph.nom}<br><em>Hors-ligne — connectez-vous pour charger cette pièce depuis Google Drive.</em></div>`;
          } else {
            card.innerHTML = `<div class="photo-card-cap">📎 ${ph.nom}<br><em>Non trouvée localement ni sur Google Drive.</em></div>`;
          }
        }).catch(() => {
          card.innerHTML = `<div class="photo-card-cap">📎 ${ph.nom}<br><em>Erreur de chargement depuis Google Drive.</em></div>`;
        });
      } else {
        card.innerHTML = `<div class="photo-card-cap">📎 ${ph.nom}<br><em>(Configurez Google Drive dans Drive & PDF pour charger automatiquement vos pièces)</em></div>`;
        photosBox.appendChild(card);
      }
    }
  }

  $('dayModal').classList.remove('hidden');
}

function renderChiffrageTab() {
  $('chifAnnees').value = String(currentSettings.anneesArrieres);
  $('chifSalaire').value = Number(currentSettings.salaireMensuelBrut).toFixed(2);
  $('chifTaux').value = Number(currentSettings.tauxHoraireBrut).toFixed(2);

  const bilan = auditerEtChiffrerCreances(currentEvents, {
    tauxHoraireBrut: currentSettings.tauxHoraireBrut,
    salaireMensuelBrut: currentSettings.salaireMensuelBrut,
    anneesArrieres: currentSettings.anneesArrieres,
    heuresContratHebdo: currentSettings.heuresContratHebdo,
    joursTravailContrat: currentSettings.joursTravailContrat,
    joursReposHebdo: currentSettings.joursReposHebdo,
    typeContrat: currentSettings.typeContrat
  });

  $('chifTotalGlobal').textContent = `${bilan.totaux.totalGlobal.toLocaleString('fr-FR', { minimumFractionDigits: 2 })} €`;
  $('chifPeriodeLabel').textContent = `${bilan.arrieres.libellePeriode} • Contrat ${bilan.parametres.typeContrat} ${bilan.parametres.heuresContratHebdo}h`;

  // Comparaison Contrat vs Réel + État de complétude du dossier
  const cmpBox = $('chifContratBox');
  const cmp = bilan.comparaisonContrat;
  if (cmpBox && cmp) {
    const anomaliesCount = detecterAnomalies(currentEvents, currentSettings.joursReposHebdo).length;
    const profilOk = Boolean(currentSettings.salarieNom && currentSettings.entrepriseNom);
    const coordsOk = Boolean(currentSettings.salarieAdresse || currentSettings.salarieTelephone || currentSettings.salarieEmail);
    const driveOk = Boolean(currentSettings.driveScriptUrl && currentSettings.driveSecretToken);
    cmpBox.innerHTML = `
      <div class="poste-row">
        <div>
          <div class="timeline-action">📄 Contrat : ${cmp.typeContrat} — ${cmp.heuresContratHebdo} h / ${cmp.joursTravailContrat} j par sem.</div>
          <div class="small muted">Réel constaté : ${cmp.moyHeuresSemaineReelle.toFixed(2)} h/sem en moyenne (écart : +${cmp.ecartHeuresSemaine.toFixed(2)} h/sem)</div>
        </div>
        <span class="badge ${cmp.ecartHeuresSemaine > 0 ? 'badge-err' : 'badge-ok'}">+${cmp.ecartHeuresSemaine.toFixed(1)}h</span>
      </div>
      <div class="poste-row">
        <div>
          <div class="timeline-action">📆 Jours travaillés au-delà du contrat (> ${cmp.joursTravailContrat} j/sem)</div>
          <div class="small muted">Dont ${cmp.nbJoursTravaillesSurRepos} journée(s) travaillée(s) sur un jour de repos contractuel</div>
        </div>
        <span class="badge ${cmp.nbSemainesDepJoursContrat > 0 ? 'badge-warn' : 'badge-ok'}">${cmp.nbSemainesDepJoursContrat} sem.</span>
      </div>
      ${cmp.estTempsPartiel ? `
        <div class="poste-row">
          <div>
            <div class="timeline-action">⚠️ Temps partiel : seuil temps plein (35 h) atteint</div>
            <div class="small muted">Art. L. 3123-9 C. Trav. — Heures complémentaires constatées : ${cmp.heuresComplementairesEchantillon.toFixed(2)} h</div>
          </div>
          <span class="badge ${cmp.nbSemainesRequalifTempsPlein > 0 ? 'badge-err' : 'badge-info'}">${cmp.nbSemainesRequalifTempsPlein} sem.</span>
        </div>
      ` : ''}
      <div class="poste-row">
        <div>
          <div class="timeline-action">✅ État du dossier</div>
          <div class="small muted">
            ${profilOk ? '✅' : '⚠️'} Société/Contrat •
            ${coordsOk ? '✅' : '💡'} Coordonnées perso •
            ${anomaliesCount === 0 ? '✅' : '⚠️'} ${anomaliesCount} anomalie(s) •
            ${driveOk ? '✅' : '⚠️'} Drive
          </div>
        </div>
        <span class="badge ${profilOk && coordsOk && anomaliesCount === 0 && driveOk ? 'badge-ok' : 'badge-info'}">${profilOk && coordsOk && anomaliesCount === 0 && driveOk ? 'Prêt' : 'À affiner'}</span>
      </div>
    `;
  }

  $('chifPostesList').innerHTML = bilan.postes.map((p) => `
    <div class="poste-row">
      <div>
        <div class="timeline-action">${p.num}. ${p.titre}</div>
        <div class="small muted">${p.assiette} • ${p.fondement}</div>
      </div>
      <div class="poste-amount">${p.montant.toLocaleString('fr-FR', { minimumFractionDigits: 2 })} €</div>
    </div>
  `).join('');

  const inf = bilan.infractionsCodeTravail;
  const infBox = $('chifInfractionsList');
  if (infBox && inf) {
    const c10 = inf.depassement10hJour;
    const c11 = inf.violationRepos11h;
    const cDim = inf.dimanchesTravailles;
    const cCor = inf.contingent220hCor;
    infBox.innerHTML = `
      <div class="poste-row">
        <div>
          <div class="timeline-action">⏱️ Dépassement > 10 h / jour (Art. L. 3121-18)</div>
          <div class="small muted">${c10.nbJours > 0 ? `Max constaté : ${c10.maxHeures.toFixed(2)} h` : 'Aucun dépassement > 10h constaté'}</div>
        </div>
        <span class="badge ${c10.nbJours > 0 ? 'badge-err' : 'badge-ok'}">${c10.nbJours} jour(s)</span>
      </div>
      <div class="poste-row">
        <div>
          <div class="timeline-action">🌙 Repos quotidien < 11 h (Art. L. 3131-1)</div>
          <div class="small muted">${c11.nbCas > 0 ? `Ex : ${c11.cas[0].dateVeille} (${c11.cas[0].sortieVeille}) ➔ ${c11.cas[0].dateLendemain} (${c11.cas[0].entreeLendemain}) = ${c11.cas[0].reposHeures}h` : 'Repos minimal 11h respecté sur l’échantillon'}</div>
        </div>
        <span class="badge ${c11.nbCas > 0 ? 'badge-err' : 'badge-ok'}">${c11.nbCas} cas</span>
      </div>
      <div class="poste-row">
        <div>
          <div class="timeline-action">📅 Dimanches travaillés (Art. L. 3132-3)</div>
          <div class="small muted">Journées effectives constatées un dimanche</div>
        </div>
        <span class="badge ${cDim.nbDimanches > 0 ? 'badge-warn' : 'badge-ok'}">${cDim.nbDimanches} dim.</span>
      </div>
      <div class="poste-row">
        <div>
          <div class="timeline-action">⚖️ Contingent 220 h/an — COR (Art. L. 3121-30)</div>
          <div class="small muted">${cCor.hsAnnuellesEstimees.toFixed(0)} h sup/an estimées (+${cCor.depassementAnnuel.toFixed(0)} h au-delà de 220 h) • ${cCor.corHeures50.toFixed(1)} h COR (50 % ≤20 sal.)</div>
        </div>
        <div class="poste-amount">+${cCor.corMontant50AvecCp.toLocaleString('fr-FR', { minimumFractionDigits: 2 })} €</div>
      </div>
    `;
  }
}

async function renderSyncTab() {
  $('driveUrlInput').value = currentSettings.driveScriptUrl || '';
  $('driveTokenInput').value = currentSettings.driveSecretToken || '';
  $('btnDisablePin').classList.toggle('hidden', !currentSettings.pinHash);
  $('btnDisableProfilePwd')?.classList.toggle('hidden', !currentSettings.profilePwdHash);
  if ($('cfgBiometricEnabled')) {
    $('cfgBiometricEnabled').checked = currentSettings.biometricEnabled !== false;
    $('cfgBiometricEnabled').disabled = !biometricAvailable;
  }
  if ($('biometricStatusText')) {
    $('biometricStatusText').textContent = biometricAvailable
      ? '✅ Capteur biométrique Android prêt (empreinte / visage utilisable pour l’app et le Profil).'
      : 'ℹ️ Biométrie disponible uniquement sur téléphone Android avec empreinte/visage configuré.';
  }
  if ($('profilePwdStatusText')) {
    $('profilePwdStatusText').textContent = currentSettings.profilePwdHash
      ? '✅ Mot de passe dédié actif : le Profil est verrouillé en lecture seule par défaut.'
      : (currentSettings.pinHash
        ? '🔐 Protection active via votre code PIN local (vous pouvez définir un mot de passe Profil distinct ici).'
        : 'Protège la modification de vos informations personnelles, contrat et coordonnées GPS.');
  }
  applyProfileLockUI();

  // Menus accordéons exclusifs du Profil (un seul menu déroulé à la fois)
  const profilMenus = [...document.querySelectorAll('#tab-profil details.profil-menu-item')];
  profilMenus.forEach((det) => {
    det.addEventListener('toggle', () => {
      if (!det.open) return;
      profilMenus.forEach((other) => {
        if (other !== det && other.open) other.open = false;
      });
      setTimeout(() => {
        try {
          det.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch {}
      }, 60);
    });
  });

  // Boutons "Enregistrer" intégrés dans chaque menu du Profil
  document.querySelectorAll('.btn-save-profil-inline').forEach((btn) => {
    btn.addEventListener('click', () => $('btnSaveProfil')?.click());
  });

  // Profil Utilisateur, Société & Contrat
  $('profNom').value = currentSettings.salarieNom || '';
  $('profAdresse').value = currentSettings.salarieAdresse || '';
  $('profTel').value = currentSettings.salarieTelephone || '';
  $('profEmail').value = currentSettings.salarieEmail || '';
  $('profPoste').value = currentSettings.salariePoste || '';
  $('profDateEmbauche').value = currentSettings.dateEmbauche || '';
  $('profEntNom').value = currentSettings.entrepriseNom || '';
  $('profEntAdresse').value = currentSettings.entrepriseAdresse || '';
  $('profEntSiret').value = currentSettings.entrepriseSiret || '';
  $('profCph').value = currentSettings.tribunalCph || '';
  $('profGpsLat').value = Number(currentSettings.gpsLat || 48.9065).toFixed(6);
  $('profGpsLon').value = Number(currentSettings.gpsLon || 2.4864).toFixed(6);
  $('profTypeContrat').value = currentSettings.typeContrat || 'CDI';
  const hCtr = Number(currentSettings.heuresContratHebdo || 35);
  $('profHeuresContrat').value = String(hCtr);
  $('profHeuresPreset').value = ['35', '39', '30', '24'].includes(String(hCtr)) ? String(hCtr) : 'custom';
  $('profJoursContrat').value = String(Number(currentSettings.joursTravailContrat || 5));
  $('profPauseContrat').value = String(Number(currentSettings.pauseContratMin ?? 60));

  const filledFields = [
    currentSettings.salarieNom,
    currentSettings.salarieAdresse,
    currentSettings.salarieTelephone,
    currentSettings.salarieEmail,
    currentSettings.entrepriseNom,
    currentSettings.typeContrat
  ].filter(Boolean).length;
  const pBadge = $('profilCompletBadge');
  if (pBadge) {
    pBadge.textContent = `${filledFields}/6 infos`;
    pBadge.className = `badge ${filledFields >= 5 ? 'badge-ok' : 'badge-info'}`;
  }

  // En-tête visuel Profil + Avatar Topbar
  const nomAffiche = currentSettings.salarieNom || SALARIE_NOM;
  const initials = nomAffiche
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('') || 'PP';
  if ($('topAvatarInitials')) $('topAvatarInitials').textContent = initials;
  if ($('profilAvatarInitials')) $('profilAvatarInitials').textContent = initials;
  if ($('profilHeroName')) $('profilHeroName').textContent = nomAffiche;
  if ($('profilHeroCompany')) {
    const postePart = currentSettings.salariePoste ? `${currentSettings.salariePoste} • ` : '';
    $('profilHeroCompany').textContent = `${postePart}${currentSettings.entrepriseNom || ''}`;
  }
  if ($('profilHeroContract')) {
    $('profilHeroContract').textContent = `${currentSettings.typeContrat || 'CDI'} • ${hCtr}h • ${Number(currentSettings.joursTravailContrat || 5)}j/sem`;
  }

  // Résumés dynamiques sur chaque menu déroulant du Profil
  if ($('menuSubIdentite')) {
    const parts = [nomAffiche, currentSettings.salarieTelephone || currentSettings.salarieEmail || currentSettings.salariePoste].filter(Boolean);
    $('menuSubIdentite').textContent = parts.join(' • ') || 'Nom, adresse, téléphone, e-mail, poste';
  }
  if ($('menuSubSociete')) {
    const parts = [currentSettings.entrepriseNom, currentSettings.entrepriseSiret || currentSettings.tribunalCph].filter(Boolean);
    $('menuSubSociete').textContent = parts.join(' • ') || 'Raison sociale, adresse, SIRET, Prud’hommes';
  }
  if ($('menuSubContrat')) {
    $('menuSubContrat').textContent = `${currentSettings.typeContrat || 'CDI'} • ${hCtr}h/sem • ${Number(currentSettings.joursTravailContrat || 5)}j • Pause ${Number(currentSettings.pauseContratMin ?? 60)} min`;
  }
  if ($('menuSubGps')) {
    const radM = Number(currentSettings.gpsRayon) || 200;
    const latS = Number(currentSettings.gpsLat || 48.9065).toFixed(4);
    const lonS = Number(currentSettings.gpsLon || 2.4864).toFixed(4);
    $('menuSubGps').textContent = `${latS}, ${lonS} • Rayon ${radM} m`;
  }
  if ($('menuSubRappels')) {
    $('menuSubRappels').textContent = currentSettings.rappelsActifs !== false
      ? `Actifs • ${currentSettings.rappelEntreeHeure || '09:05'} / ${currentSettings.rappelPauseHeure || '13:00'} / ${currentSettings.rappelSortieHeure || '19:50'}`
      : 'Rappels désactivés';
  }
  if ($('menuSubSecurite')) {
    const secParts = [];
    if (currentSettings.profilePwdHash) secParts.push('Mdp Profil');
    if (currentSettings.pinHash) secParts.push('PIN');
    if (biometricAvailable && currentSettings.biometricEnabled !== false) secParts.push('Empreinte');
    $('menuSubSecurite').textContent = secParts.length ? secParts.join(' • ') : 'Aucune protection active (recommandé)';
  }
  if ($('menuSubDrive')) {
    if (currentSettings.driveMode === 'oauth' && isDriveConfigured(currentSettings)) {
      $('menuSubDrive').textContent = `Connecté • ${currentSettings.googleUserEmail || 'Google Drive'}`;
    } else if (currentSettings.driveScriptUrl && currentSettings.driveSecretToken) {
      $('menuSubDrive').textContent = 'Connecté • Pont Apps Script actif';
    } else {
      $('menuSubDrive').textContent = 'Mode local — cliquez pour connecter Google Drive';
    }
  }

  // Bandeau état Google Drive (Direct OAuth2 vs Pont Apps Script vs Local)
  const dmDot = $('driveModeDot');
  const dmTitle = $('driveModeTitle');
  const dmSub = $('driveModeSub');
  const btnDisc = $('btnDisconnectGoogle');
  const pDriveBadge = $('profilDriveBadge');
  if (currentSettings.driveMode === 'oauth' && isDriveConfigured(currentSettings)) {
    const expired = !currentSettings.googleAccessToken || Number(currentSettings.googleTokenExp || 0) <= Date.now();
    if (dmDot) dmDot.className = `drive-mode-dot ${expired ? 'warn' : 'ok'}`;
    if (dmTitle) dmTitle.textContent = `☁️ Google Drive Direct${currentSettings.googleUserName ? ` • ${currentSettings.googleUserName}` : ''}`;
    if (dmSub) {
      dmSub.textContent = expired
        ? `${currentSettings.googleUserEmail || 'Compte connecté'} • Session à renouveler au prochain clic Synchroniser`
        : `${currentSettings.googleUserEmail || 'Compte connecté'} • Dossier ${currentSettings.driveFolderName || 'Pointage_Prudhommes'}/`;
    }
    if (btnDisc) btnDisc.classList.remove('hidden');
    if (pDriveBadge) {
      pDriveBadge.textContent = `☁️ ${currentSettings.googleUserEmail || 'Google Drive'}`;
      pDriveBadge.className = 'badge badge-ok';
    }
  } else if (currentSettings.driveScriptUrl && currentSettings.driveSecretToken) {
    if (dmDot) dmDot.className = 'drive-mode-dot ok';
    if (dmTitle) dmTitle.textContent = '🔗 Pont Google Apps Script actif';
    if (dmSub) dmSub.textContent = 'Sauvegarde automatique vers votre Google Drive (clé 256 bits)';
    if (btnDisc) btnDisc.classList.add('hidden');
    if (pDriveBadge) {
      pDriveBadge.textContent = '🔗 Drive Apps Script';
      pDriveBadge.className = 'badge badge-ok';
    }
  } else {
    if (dmDot) dmDot.className = 'drive-mode-dot';
    if (dmTitle) dmTitle.textContent = '📱 Mode Local (hors-ligne)';
    if (dmSub) dmSub.textContent = 'Connectez votre Google Drive pour sauvegarder automatiquement votre profil et vos preuves';
    if (btnDisc) btnDisc.classList.add('hidden');
    if (pDriveBadge) {
      pDriveBadge.textContent = '📱 Local uniquement';
      pDriveBadge.className = 'badge';
    }
  }

  // Ouvrir la config avancée Apps Script uniquement si mode Apps Script non configuré et pas OAuth
  const driveCfgAcc = $('driveConfigDetails');
  if (driveCfgAcc && currentSettings.driveMode !== 'oauth' && (!currentSettings.driveScriptUrl || !currentSettings.driveSecretToken)) {
    driveCfgAcc.open = false;
  }

  // Réglages Rappels & Géofencing 200 m
  $('cfgRappelsActifs').checked = currentSettings.rappelsActifs !== false;
  $('cfgRappelEntree').value = currentSettings.rappelEntreeHeure || '09:05';
  $('cfgRappelPause').value = currentSettings.rappelPauseHeure || '13:00';
  $('cfgRappelSortie').value = currentSettings.rappelSortieHeure || '19:50';
  $('cfgRappelSortie2').checked = currentSettings.rappelSortieRappel2 !== false;
  $('cfgAlerteHorsZone').checked = currentSettings.alerteHorsZone !== false;
  $('cfgGpsRayon').value = String(Number(currentSettings.gpsRayon) || 200);

  const upcoming = buildReminderSchedule(currentEvents, currentSettings);
  const permOk = await checkReminderPermission();
  const badge = $('remindersBadge');
  const statusBox = $('remindersStatusBox');
  if (!currentSettings.rappelsActifs) {
    badge.textContent = 'Désactivés';
    badge.className = 'badge';
    statusBox.textContent = 'Rappels désactivés. L’alerte hors-zone reste pilotée séparément.';
  } else if (lastReminderSyncInfo?.permissionDenied || (!permOk && isNativePlatform())) {
    badge.textContent = 'Autorisation requise';
    badge.className = 'badge badge-warn';
    statusBox.textContent = '⚠️ Cliquez sur "💾 Enregistrer" ou "🔔 Tester notif" pour autoriser les notifications Android.';
  } else if (upcoming.length > 0) {
    const next = upcoming[0];
    badge.textContent = `${upcoming.length} programmés`;
    badge.className = 'badge badge-ok';
    statusBox.textContent = `✅ Prochain rappel : ${next.title} le ${next.date} à ${next.heure} (jours de repos exclus).`;
  } else {
    badge.textContent = 'Actifs';
    badge.className = 'badge badge-ok';
    statusBox.textContent = '✅ Aucun rappel en attente dans l’immédiat.';
  }

  const { hashGlobal } = await genererCertificatScellement(currentEvents);
  $('globalShaDisplay').textContent = hashGlobal;
}

// --- NAVIGATION ENTRE LES 5 ONGLETS ---
function switchTab(tabName) {
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  $('btnTopProfil')?.classList.toggle('active', tabName === 'profil');
  if (tabName === 'profil') {
    document.querySelectorAll('#tab-profil details.profil-menu-item').forEach((d) => {
      d.open = false;
    });
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// --- ÉCOUTEURS D'ÉVÉNEMENTS ---
function bindEvents() {
  // Navigation 5 onglets + bouton avatar Profil dans la topbar
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  $('btnTopProfil')?.addEventListener('click', () => switchTab('profil'));

  // Modale Garde-Fou Écrasement Photo (3 choix propres : Annuler / Remplacer / Sceller d'abord)
  let queuedCaptureFn = null;
  const runWithOverwriteGuard = (captureFn) => {
    if (!pendingPhoto) {
      captureFn();
      return;
    }
    queuedCaptureFn = captureFn;
    $('overwriteModal')?.classList.remove('hidden');
  };

  $('btnOverwriteCancel')?.addEventListener('click', () => {
    $('overwriteModal')?.classList.add('hidden');
    queuedCaptureFn = null;
  });
  $('btnOverwriteReplace')?.addEventListener('click', () => {
    const fn = queuedCaptureFn;
    queuedCaptureFn = null;
    $('overwriteModal')?.classList.add('hidden');
    setPendingPhoto(null);
    if (fn) fn();
  });
  $('btnOverwriteSealFirst')?.addEventListener('click', async () => {
    const fn = queuedCaptureFn;
    queuedCaptureFn = null;
    $('overwriteModal')?.classList.add('hidden');
    if (pendingPhoto) {
      const act = pendingPhoto.isPdf ? ACTIONS.PIECE_JOINTE : ACTIONS.PHOTO;
      await enregistrerPointage(act, { requirePhoto: true });
    }
    if (fn) fn();
  });

  // Caméra / Galerie / PDF
  $('btnTakePhoto').addEventListener('click', () => {
    runWithOverwriteGuard(async () => {
      if (isNativePlatform()) {
        try {
          const res = await capturerPhotoNative('CAMERA');
          if (res?.blob) await preparePhotoFromBlob(res.blob, res.originalName);
        } catch (e) {
          if (!String(e).includes('cancel')) showToast(`Caméra : ${e.message || e}`, 'error');
        }
      } else {
        $('hiddenPhotoInput').click();
      }
    });
  });

  $('btnPickGallery').addEventListener('click', () => {
    runWithOverwriteGuard(async () => {
      if (isNativePlatform()) {
        try {
          const res = await capturerPhotoNative('PHOTOS');
          if (res?.blob) await preparePhotoFromBlob(res.blob, res.originalName);
        } catch (e) {
          if (!String(e).includes('cancel')) showToast(`Galerie : ${e.message || e}`, 'error');
        }
      } else {
        $('hiddenGalleryInput').click();
      }
    });
  });

  const handleFileInput = async (e) => {
    const file = e.target.files?.[0];
    if (file) await preparePhotoFromBlob(file, file.name);
    e.target.value = '';
  };
  $('hiddenPhotoInput').addEventListener('change', handleFileInput);
  $('hiddenGalleryInput').addEventListener('change', handleFileInput);
  $('hiddenAttachmentInput').addEventListener('change', handleFileInput);
  $('btnPickAttachment').addEventListener('click', () => {
    runWithOverwriteGuard(() => $('hiddenAttachmentInput').click());
  });
  $('btnMotifAttach').addEventListener('click', () => $('hiddenAttachmentInput').click());
  $('btnSavePendingPhotoNow')?.addEventListener('click', () => {
    const act = pendingPhoto?.isPdf ? ACTIONS.PIECE_JOINTE : ACTIONS.PHOTO;
    enregistrerPointage(act, { requirePhoto: true });
  });
  $('btnClearPhoto').addEventListener('click', () => setPendingPhoto(null));
  $('btnCheckGpsLive').addEventListener('click', () => checkGpsLive(false));

  // Puces rapides dans Incident / Observation
  $('motifQuickChips')?.querySelectorAll('[data-motif-prefix]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const prefix = chip.dataset.motifPrefix || '';
      const cur = $('motifInput').value;
      if (!cur.startsWith(prefix)) {
        $('motifInput').value = `${prefix}${cur}`;
      }
      $('motifInput').focus();
    });
  });

  // Modale Alerte Hors-Zone 200 m
  $('btnHorsZoneCancel').addEventListener('click', () => {
    $('horsZoneModal').classList.add('hidden');
    pendingHorsZoneAction = null;
    showToast('Pointage annulé (hors-zone).', 'info', 3000);
  });
  $('btnHorsZoneRetryGps').addEventListener('click', () => {
    const pending = pendingHorsZoneAction;
    $('horsZoneModal').classList.add('hidden');
    pendingHorsZoneAction = null;
    if (pending) {
      enregistrerPointage(pending.actionLabel, {
        ...pending.options,
        prefetchedGps: null,
        bypassHorsZone: false
      });
    }
  });
  $('btnHorsZoneForce').addEventListener('click', () => {
    const pending = pendingHorsZoneAction;
    $('horsZoneModal').classList.add('hidden');
    pendingHorsZoneAction = null;
    if (pending) {
      enregistrerPointage(pending.actionLabel, {
        ...pending.options,
        bypassHorsZone: true
      });
    }
  });

  // Modale Régularisation d'oubli guidée
  $('btnOpenRegToday').addEventListener('click', () => openRegularisationModal(todayParisDate(), ACTIONS.SORTIE));
  $('btnModalDayReg').addEventListener('click', () => {
    openRegularisationModal(modalSelectedDate || todayParisDate(), ACTIONS.SORTIE);
  });
  $('btnCloseRegModal').addEventListener('click', () => $('regularisationModal').classList.add('hidden'));
  $('btnCancelReg').addEventListener('click', () => $('regularisationModal').classList.add('hidden'));
  $('regDateInput').addEventListener('change', updateRegWarning);
  $('regActionSelect').addEventListener('change', () => {
    const act = $('regActionSelect').value;
    if (DEFAULT_TIME_BY_ACTION[act]) $('regTimeInput').value = DEFAULT_TIME_BY_ACTION[act];
    updateRegWarning();
  });
  $('regFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const isPdf = file.type === 'application/pdf' || isPdfFilename(file.name);
    const hash = await sha256Blob(file);
    regAttachment = {
      blob: file,
      hash,
      isPdf,
      originalName: file.name,
      mimeType: file.type || (isPdf ? 'application/pdf' : 'image/jpeg')
    };
    $('regFileInfo').textContent = `${isPdf ? '📄' : '📸'} ${file.name} (${formatFileSize(file.size)}) • SHA-256 : ${hash.slice(0, 14)}...`;
    $('regFileInfo').classList.remove('hidden');
    e.target.value = '';
  });
  $('btnSubmitReg').addEventListener('click', soumettreRegularisation);

  // Menus accordéons exclusifs du Profil (un seul menu déroulé à la fois)
  const profilMenus = [...document.querySelectorAll('#tab-profil details.profil-menu-item')];
  profilMenus.forEach((det) => {
    det.addEventListener('toggle', () => {
      if (!det.open) return;
      profilMenus.forEach((other) => {
        if (other !== det && other.open) other.open = false;
      });
      setTimeout(() => {
        try {
          det.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch {}
      }, 60);
    });
  });

  // Boutons "Enregistrer" intégrés dans chaque menu du Profil
  document.querySelectorAll('.btn-save-profil-inline').forEach((btn) => {
    btn.addEventListener('click', () => $('btnSaveProfil')?.click());
  });

  // Profil Utilisateur, Société & Contrat
  $('profHeuresPreset').addEventListener('change', (e) => {
    if (e.target.value !== 'custom') {
      $('profHeuresContrat').value = e.target.value;
    }
  });
  $('profHeuresContrat').addEventListener('input', (e) => {
    const v = String(e.target.value);
    $('profHeuresPreset').value = ['35', '39', '30', '24'].includes(v) ? v : 'custom';
  });
  $('btnSetCurrentSiteGps').addEventListener('click', async () => {
    if (!isProfileUnlockedNow()) {
      openProfileUnlockModal();
      return;
    }
    showToast('⏳ Lecture de votre position GPS actuelle...', 'info', 6000);
    const gps = await obtenirPositionGPS(10000);
    if (!gps) {
      showToast('Impossible de capter le GPS. Activez la localisation.', 'error');
      return;
    }
    $('profGpsLat').value = gps.lat.toFixed(6);
    $('profGpsLon').value = gps.lon.toFixed(6);
    showToast(`📍 Position captée (${gps.lat.toFixed(5)}, ${gps.lon.toFixed(5)}). Cliquez sur Enregistrer Profil.`, 'success', 4500);
  });
  $('btnSaveProfil').addEventListener('click', async () => {
    if (!isProfileUnlockedNow()) {
      openProfileUnlockModal();
      return;
    }
    const patch = {
      salarieNom: $('profNom').value.trim() || SALARIE_NOM,
      salarieAdresse: $('profAdresse').value.trim(),
      salarieTelephone: $('profTel').value.trim(),
      salarieEmail: $('profEmail').value.trim(),
      salariePoste: $('profPoste').value.trim(),
      dateEmbauche: $('profDateEmbauche').value.trim(),
      entrepriseNom: $('profEntNom').value.trim() || currentSettings.entrepriseNom,
      entrepriseAdresse: $('profEntAdresse').value.trim(),
      entrepriseSiret: $('profEntSiret').value.trim(),
      tribunalCph: $('profCph').value.trim() || "Conseil de Prud'hommes de Bobigny",
      gpsLat: Number($('profGpsLat').value) || currentSettings.gpsLat,
      gpsLon: Number($('profGpsLon').value) || currentSettings.gpsLon,
      gpsRayon: Math.max(50, Math.min(1000, Number($('cfgGpsRayon')?.value) || currentSettings.gpsRayon || 200)),
      alerteHorsZone: $('cfgAlerteHorsZone') ? $('cfgAlerteHorsZone').checked : currentSettings.alerteHorsZone,
      typeContrat: $('profTypeContrat').value || 'CDI',
      heuresContratHebdo: Math.max(1, Math.min(48, Number($('profHeuresContrat').value) || 35)),
      joursTravailContrat: Math.max(1, Math.min(7, Number($('profJoursContrat').value) || 5)),
      pauseContratMin: Math.max(0, Math.min(180, Number($('profPauseContrat').value) || 60))
    };
    await saveSettings(patch);
    await refreshAll();
    showToast('✅ Profil & Contrat enregistrés localement !', 'success', 3500);
    if (currentSettings.autoSyncDrive && isDriveConfigured(currentSettings)) {
      const pushPromise = currentSettings.driveMode === 'oauth'
        ? pushProfileOnlyOAuth(currentSettings)
        : synchroniserVersGoogleDrive();
      pushPromise.then(async (res) => {
        if (res?.ok) {
          await refreshAll();
          showToast('☁️ Profil & Contrat sauvegardés dans profil_utilisateur.json sur Drive !', 'success', 4000);
        }
      }).catch(() => {});
    }
  });

  // Réglages Rappels & Géofencing 200 m
  $('btnSaveComfortCfg').addEventListener('click', async () => {
    if (!isProfileUnlockedNow()) {
      openProfileUnlockModal();
      return;
    }
    const rappelsActifs = $('cfgRappelsActifs').checked;
    const rappelEntreeHeure = $('cfgRappelEntree').value || '09:05';
    const rappelPauseHeure = $('cfgRappelPause').value || '13:00';
    const rappelSortieHeure = $('cfgRappelSortie').value || '19:50';
    const rappelSortieRappel2 = $('cfgRappelSortie2').checked;
    const alerteHorsZone = $('cfgAlerteHorsZone').checked;
    const gpsRayon = Math.max(50, Math.min(1000, Number($('cfgGpsRayon').value) || 200));

    if (rappelsActifs) {
      const granted = await requestReminderPermission();
      if (!granted) {
        showToast('⚠️ Notifications non autorisées par le système : activez-les dans les paramètres Android.', 'error', 5500);
      }
    }

    await saveSettings({
      rappelsActifs,
      rappelEntreeHeure,
      rappelPauseHeure,
      rappelSortieHeure,
      rappelSortieRappel2,
      alerteHorsZone,
      gpsRayon
    });
    await refreshAll();
    showToast('✅ Réglages rappels & géofencing enregistrés !', 'success');
  });

  $('btnTestReminder').addEventListener('click', async () => {
    try {
      const res = await envoyerNotificationTest(currentSettings);
      if (res.mode === 'toast_fallback') {
        showToast(`${res.title} — ${res.body}`, 'info', 5000);
      } else {
        showToast('🔔 Notification de test envoyée ! Vérifiez la barre de notifications.', 'success');
      }
    } catch (err) {
      showToast(`❌ ${err.message || err}`, 'error', 5000);
    }
  });

  const openConfirmSortieModal = () => {
    const noteEl = $('confirmSortiePhotoNote');
    if (noteEl) {
      if (pendingPhoto) {
        noteEl.innerHTML = '<span style="color:#34d399;font-weight:600;">📸 Photo du soir jointe — elle sera transférée immédiatement sur Google Drive après validation.</span>';
      } else {
        noteEl.innerHTML = '<span style="color:#fbbf24;">💡 Aucune photo du soir jointe. Vous pouvez annuler pour prendre une photo avant de clôturer, ou confirmer directement.</span>';
      }
    }
    $('confirmSortieModal').classList.remove('hidden');
  };

  // Bouton principal séquentiel
  $('btnPrimaryAction').addEventListener('click', () => {
    const etat = obtenirEtatJournee(currentEvents, todayParisDate());
    if (etat.estCloturee) return;
    if (etat.prochaineAction === ACTIONS.SORTIE) {
      openConfirmSortieModal();
    } else {
      enregistrerPointage(etat.prochaineAction);
    }
  });

  $('btnSecondarySortie').addEventListener('click', () => {
    openConfirmSortieModal();
  });
  $('btnConfirmSortieNo').addEventListener('click', () => $('confirmSortieModal').classList.add('hidden'));
  $('btnConfirmSortieYes').addEventListener('click', () => {
    $('confirmSortieModal').classList.add('hidden');
    enregistrerPointage(ACTIONS.SORTIE);
  });

  // Actions rapides
  $('btnQuickGps')?.addEventListener('click', () => enregistrerPointage(ACTIONS.GPS, { forceGps: true }));
  $('btnQuickPhoto')?.addEventListener('click', () => {
    const act = pendingPhoto?.isPdf ? ACTIONS.PIECE_JOINTE : ACTIONS.PHOTO;
    enregistrerPointage(act, { requirePhoto: true });
  });

  $('btnToggleIncident').addEventListener('click', () => {
    activeMotifMode = ACTIONS.INCIDENT;
    $('motifDrawerTitle').textContent = '⚠️ Signaler un Incident (joignez une photo si possible)';
    $('motifDrawer').classList.remove('hidden');
  });
  $('btnToggleNote').addEventListener('click', () => {
    activeMotifMode = ACTIONS.OBSERVATION;
    $('motifDrawerTitle').textContent = '📝 Consigner une Observation factuelle';
    $('motifDrawer').classList.remove('hidden');
  });
  $('btnCancelMotif').addEventListener('click', () => {
    activeMotifMode = null;
    $('motifDrawer').classList.add('hidden');
  });
  $('btnSubmitMotif').addEventListener('click', () => {
    const txt = $('motifInput').value.trim();
    if (!txt) {
      showToast('Veuillez saisir une description factuelle.', 'error');
      return;
    }
    enregistrerPointage(activeMotifMode || ACTIONS.OBSERVATION, { motif: txt });
  });

  // Annuler dernier pointage du jour
  $('btnUndoLast').addEventListener('click', async () => {
    const today = todayParisDate();
    const todayEvs = currentEvents.filter((e) => e.date === today);
    if (todayEvs.length === 0) {
      showToast('Aucun pointage à annuler aujourd’hui.', 'info');
      return;
    }
    const last = todayEvs[todayEvs.length - 1];
    if (!confirm(`Annuler le dernier pointage [${last.action}] de ${last.dateHeure.slice(11)} ?`)) return;
    await deleteEventById(last.id);
    await refreshAll();
    showToast(`↩️ Pointage [${last.action}] annulé.`, 'success');
  });

  // Agenda Top 3 toggle & Modale jour
  $('btnFilterTop3').addEventListener('click', () => {
    filterTop3Only = !filterTop3Only;
    renderAgendaTab();
  });
  $('btnCloseDayModal').addEventListener('click', () => $('dayModal').classList.add('hidden'));
  $('btnModalDayMap')?.addEventListener('click', () => {
    if (!modalSelectedDate) return;
    openDayMapPreviewModal(modalSelectedDate);
  });
  $('btnCloseDayMapModal')?.addEventListener('click', () => $('dayMapModal')?.classList.add('hidden'));
  $('btnShareDayMapPng')?.addEventListener('click', async () => {
    if (!currentDayMapResult?.dataUrl) return;
    const b64 = currentDayMapResult.dataUrl.split(',')[1] || '';
    const blob = base64ToBlob(b64, 'image/png');
    await partagerOuTelechargerBlob(blob, currentDayMapResult.filename, 'image/png');
  });
  $('btnModalDayPdf').addEventListener('click', async () => {
    if (!modalSelectedDate) return;
    showToast('Génération du PDF du jour...', 'info');
    const blob = await buildRapportPointagePdfBlob(currentEvents, {
      dateCible: modalSelectedDate,
      includePhotos: true,
      settings: currentSettings
    });
    await exporterPdfDirect(blob, `Rapport_Pointage_${modalSelectedDate}.pdf`);
  });
  $('btnModalDayDelete').addEventListener('click', async () => {
    if (!modalSelectedDate) return;
    if (!confirm(`Supprimer intégralement tous les pointages du ${modalSelectedDate} ?`)) return;
    const n = await deleteEventsByDate(modalSelectedDate);
    $('dayModal').classList.add('hidden');
    await refreshAll();
    showToast(`🗑️ Journée ${modalSelectedDate} supprimée (${n} enregistrements).`, 'success');
  });

  // Chiffrage live
  $('chifAnnees').addEventListener('change', async (e) => {
    await saveSettings({ anneesArrieres: Number(e.target.value) });
    await refreshAll();
  });
  $('chifSalaire').addEventListener('change', async (e) => {
    const sal = Math.max(0, Number(e.target.value) || 0);
    const taux = Math.round((sal / 151.67) * 100) / 100;
    await saveSettings({ salaireMensuelBrut: sal, tauxHoraireBrut: taux });
    await refreshAll();
  });
  $('chifTaux').addEventListener('change', async (e) => {
    const taux = Math.max(0, Number(e.target.value) || 0);
    const sal = Math.round(taux * 151.67 * 100) / 100;
    await saveSettings({ tauxHoraireBrut: taux, salaireMensuelBrut: sal });
    await refreshAll();
  });
  $('btnExportChiffragePdf').addEventListener('click', async () => {
    showToast('Génération du Bordereau Chiffré PDF...', 'info');
    const blob = await buildChiffragePdfBlob(currentEvents, {
      tauxHoraireBrut: currentSettings.tauxHoraireBrut,
      salaireMensuelBrut: currentSettings.salaireMensuelBrut,
      anneesArrieres: currentSettings.anneesArrieres,
      heuresContratHebdo: currentSettings.heuresContratHebdo,
      joursTravailContrat: currentSettings.joursTravailContrat,
      joursReposHebdo: currentSettings.joursReposHebdo,
      typeContrat: currentSettings.typeContrat
    }, currentSettings);
    await exporterPdfDirect(blob, `Piece_4_Chiffrage_Prudhommes_${currentSettings.anneesArrieres}ans.pdf`);
  });

  // Google Drive Sync
  $('btnGenToken').addEventListener('click', () => {
    const tok = genererTokenSecret256();
    $('driveTokenInput').value = tok;
    navigator.clipboard?.writeText(tok).catch(() => {});
    showToast('🔑 Clé secrète 256 bits générée (copiez-la dans sync_drive.gs).', 'info', 5000);
  });

  $('btnSaveDriveCfg').addEventListener('click', async () => {
    const url = $('driveUrlInput').value.trim();
    const token = $('driveTokenInput').value.trim();
    await saveSettings({ driveMode: 'apps_script', driveScriptUrl: url, driveSecretToken: token, onboardingDone: true });
    currentSettings = await getSettings();
    try {
      $('syncStatusBox').textContent = 'Test de connexion vers Google Drive...';
      const res = await testerConnexionDrive(url, token);
      $('syncStatusBox').textContent = `✅ Connecté : dossier ${res.folderName} — synchronisation du registre...`;
      showToast('✅ Connexion Google Drive validée !', 'success');
      try {
        const pull = await synchroniserRegistreAutoAuDemarrage();
        if (pull.ok && pull.addedFromRemote > 0) {
          await refreshAll();
          $('syncStatusBox').textContent = `✅ Connecté : dossier ${res.folderName} • ${pull.totalEvents} pointages synchronisés (${pull.drivePhotoCount} photos disponibles sur Drive)`;
          showToast(`☁️ ${pull.addedFromRemote} pointage(s) récupérés depuis Google Drive !`, 'success', 4500);
        } else {
          $('syncStatusBox').textContent = `✅ Connecté : dossier ${res.folderName} (heure serveur Google : ${res.serverTimestamp})`;
          await renderSyncHeader();
        }
      } catch {
        $('syncStatusBox').textContent = `✅ Connecté : dossier ${res.folderName} (heure serveur Google : ${res.serverTimestamp})`;
        await renderSyncHeader();
      }
    } catch (err) {
      $('syncStatusBox').textContent = `❌ ${err.message}`;
      showToast(`Erreur Drive : ${err.message}`, 'error', 5000);
    }
  });

  const runSync = async () => {
    try {
      const res = await synchroniserVersGoogleDrive((msg) => {
        $('syncStatusBox').textContent = `⏳ ${msg}`;
      }, { interactive: true });
      if (!res.ok) {
        showToast(res.message, res.offline ? 'info' : 'error');
        $('syncStatusBox').textContent = res.message;
        return;
      }
      await refreshAll();
      const extraFail = res.photosEchouees ? `, ${res.photosEchouees} à réessayer` : '';
      const extraSkip = res.photosDejaPresentes ? `, ${res.photosDejaPresentes} déjà sur Drive` : '';
      const bilan = `✅ Synchronisé sur Google Drive (${res.photosEnvoyees} photo(s) envoyée(s)${extraSkip}${extraFail}, ${res.totalEvents} lignes) — Horodatage Google : ${res.serverTimestamp}`;
      $('syncStatusBox').textContent = bilan;
      showToast(res.photosEchouees ? `⚠️ Synchro partielle (${res.photosEchouees} photo(s) à réessayer)` : '☁️ Synchronisation Google Drive réussie !', res.photosEchouees ? 'info' : 'success');
    } catch (err) {
      $('syncStatusBox').textContent = `❌ ${err.message}`;
      showToast(`Échec synchro : ${err.message}`, 'error', 5000);
    }
  };

  $('btnSyncNow').addEventListener('click', runSync);
  $('btnQuickSync').addEventListener('click', runSync);

  $('btnRestoreDrive').addEventListener('click', async () => {
    if (!confirm('Restaurer le registre pointage.csv et les photos manquantes depuis votre Google Drive ?')) return;
    try {
      const res = await restaurerDepuisGoogleDrive((msg) => {
        $('syncStatusBox').textContent = `⬇️ ${msg}`;
      }, true, async () => {
        await refreshAll();
      });
      await refreshAll();
      const extraFail = res.photosEchouees ? ` (${res.photosEchouees} photo(s) à réessayer)` : '';
      const extraProf = res.profilRestaure ? ' + profil & contrat restaurés' : '';
      const msg = `✅ Restauration terminée : ${res.eventsRestaures} pointage(s) et ${res.photosRestaurees} photo(s) récupérés${extraProf}${extraFail}.`;
      $('syncStatusBox').textContent = msg;
      showToast(msg, 'success', 5000);
    } catch (err) {
      $('syncStatusBox').textContent = `❌ ${err.message}`;
      showToast(`Erreur restauration : ${err.message}`, 'error', 5000);
    }
  });

  // Exports PDF / ZIP / CSV
  $('btnExportKitZip').addEventListener('click', async () => {
    try {
      const fname = await exporterKitAvocatZip(currentEvents, currentSettings, (m) => showToast(m, 'info', 4000));
      showToast(`📦 ${fname} généré !`, 'success');
    } catch (err) {
      showToast(`Erreur ZIP : ${err.message}`, 'error');
    }
  });

  $('btnExportRapportPdf').addEventListener('click', async () => {
    showToast('Génération du rapport PDF global...', 'info');
    const blob = await buildRapportPointagePdfBlob(currentEvents, { includePhotos: false, settings: currentSettings });
    await exporterPdfDirect(blob, `Rapport_Prudhommes_${todayParisDate()}.pdf`);
  });

  $('btnExportTop3Pdf').addEventListener('click', async () => {
    showToast('Génération de la synthèse Top 3 PDF...', 'info');
    const blob = await buildTop3PdfBlob(currentEvents, currentSettings.joursReposHebdo, currentSettings);
    await exporterPdfDirect(blob, `Synthese_Top3_Preuves_${todayParisDate()}.pdf`);
  });

  $('btnExportCsvRaw').addEventListener('click', async () => {
    const csv = serializePointageCsv(currentEvents);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    await partagerOuTelechargerBlob(blob, 'pointage.csv', 'text/csv');
  });

  // Import historique existant (CSV + Lot Photos EXIF)
  $('importCsvInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const parsed = parsePointageCsv(text);
    if (parsed.length === 0) {
      showToast('Aucun enregistrement valide trouvé dans ce CSV.', 'error');
      return;
    }
    await putManyEvents(parsed.map((ev) => ({ ...ev, synced: false })));
    await refreshAll();
    showToast(`🎉 ${parsed.length} enregistrements importés depuis pointage.csv !`, 'success', 5000);
    e.target.value = '';
  });

  $('importPhotosInput').addEventListener('change', async (e) => {
    const files = [...(e.target.files || [])];
    if (files.length === 0) return;
    showToast(`⏳ Analyse EXIF & SHA-256 de ${files.length} photo(s)...`, 'info', 8000);

    let photosStockees = 0;
    let nouveauxPointages = 0;
    const existingPhotoNames = new Set(currentEvents.map((ev) => ev.photoName).filter(Boolean));

    for (const file of files) {
      const hash = await sha256Blob(file);
      const exifDt = await extraireDateExifBlob(file) || extraireDateNomFichier(file.name);
      const cleanName = file.name.startsWith('ticket_preuve_') || file.name.startsWith('timeline_google_')
        ? file.name
        : (exifDt
          ? `ticket_preuve_${exifDt.slice(0, 10)}_${exifDt.slice(11, 13)}h${exifDt.slice(14, 16)}m${exifDt.slice(17, 19)}s.jpg`
          : `ticket_preuve_${Date.now()}_${file.name}`);

      await putPhoto({
        name: cleanName,
        blob: file,
        hash,
        date: exifDt ? exifDt.slice(0, 10) : todayParisDate(),
        exifDate: exifDt || '',
        size: file.size,
        synced: false
      });
      photosStockees++;

      // Si cette photo n'est pas déjà référencée dans pointage.csv et possède une date EXIF, créer le pointage intelligemment
      const dupHash = await hasHashInEvents(hash);
      if (!dupHash && !existingPhotoNames.has(cleanName) && exifDt) {
        const dJour = exifDt.slice(0, 10);
        const etatJour = obtenirEtatJournee(currentEvents, dJour);
        const hInt = Number(exifDt.slice(11, 13));
        // Anti-double-clôture : si la journée a déjà Entrée/Sortie, classer en Preuve Photo !
        let act = ACTIONS.PHOTO;
        if (hInt < 14 && !etatJour.aEntree) {
          act = ACTIONS.ENTREE;
        } else if (hInt >= 14 && !etatJour.estCloturee) {
          act = ACTIONS.SORTIE;
        }
        const newEv = {
          id: `${exifDt}__${act}__${hash.slice(0, 12)}`,
          dateHeure: exifDt,
          date: dJour,
          action: act,
          detail: `${cleanName} - Utilisateur: ${currentSettings.salarieNom || SALARIE_NOM} (ID: ${SALARIE_ID} - Import EXIF)`,
          hash,
          photoName: cleanName,
          synced: false,
          source: 'exif_import'
        };
        await putEvent(newEv);
        currentEvents.push(newEv);
        nouveauxPointages++;
      }
    }

    await refreshAll();
    showToast(`✅ ${photosStockees} photo(s) archivée(s) (${nouveauxPointages} nouveau(x) pointage(s) EXIF).`, 'success', 5000);
    e.target.value = '';
  });

  // Double-tap sur l'icône bouclier = Mode Discret (masque l'intitulé Prud'hommes sur le lieu de travail)
  document.querySelector('.logo-shield')?.addEventListener('dblclick', toggleDiscreetMode);

  // Verrouillage / Déverrouillage du Profil sensible (Mot de passe / PIN / Empreinte)
  const triggerBiometricProfileUnlock = async () => {
    const res = await authenticateBiometric({
      title: 'Déverrouiller le Profil',
      subtitle: 'Zone sensible protégée',
      description: 'Confirmez votre empreinte pour modifier vos informations personnelles.',
      negativeButtonText: 'Saisir le mot de passe'
    });
    if (res.authenticated) {
      unlockProfileSession(true);
    } else if (!res.cancelled && res.error) {
      showToast(`👆 Biométrie : ${res.error}`, 'error', 3500);
    }
  };

  $('btnUnlockProfil')?.addEventListener('click', openProfileUnlockModal);
  $('btnUnlockProfilBio')?.addEventListener('click', triggerBiometricProfileUnlock);
  $('btnModalProfileBio')?.addEventListener('click', triggerBiometricProfileUnlock);
  $('btnLockProfil')?.addEventListener('click', () => lockProfileSession(true));
  $('btnCancelProfileUnlock')?.addEventListener('click', () => $('profileUnlockModal')?.classList.add('hidden'));

  const tryUnlockProfile = async () => {
    const now = Date.now();
    if (now < profileLockedUntilMs) {
      const waitSec = Math.ceil((profileLockedUntilMs - now) / 1000);
      $('profileUnlockError').textContent = `⏳ Trop d'essais. Réessayez dans ${waitSec} s.`;
      $('profileUnlockError').classList.remove('hidden');
      return;
    }
    const val = $('profileUnlockInput')?.value || '';
    const ok = await verifyProfileSecret(val);
    if (ok) {
      unlockProfileSession(true);
    } else {
      profileFailedAttempts++;
      if (profileFailedAttempts >= 5) {
        profileLockedUntilMs = Date.now() + 60000;
        profileFailedAttempts = 0;
        $('profileUnlockError').textContent = '🔒 5 échecs : verrouillé 60 secondes.';
      } else {
        $('profileUnlockError').textContent = `❌ Mot de passe incorrect (${5 - profileFailedAttempts} essai(s) restant(s)).`;
      }
      $('profileUnlockError').classList.remove('hidden');
    }
  };
  $('btnConfirmProfileUnlock')?.addEventListener('click', tryUnlockProfile);
  $('profileUnlockInput')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') tryUnlockProfile(); });

  // Toggle biométrie
  $('cfgBiometricEnabled')?.addEventListener('change', async (e) => {
    await saveSettings({ biometricEnabled: Boolean(e.target.checked) });
    currentSettings = await getSettings();
    applyProfileLockUI();
    showToast(e.target.checked ? '👆 Déverrouillage par empreinte activé.' : 'Déverrouillage par empreinte désactivé.', 'info', 2500);
  });

  // Mot de passe dédié du Profil (PBKDF2-SHA256 local)
  $('btnSaveProfilePwd')?.addEventListener('click', async () => {
    const pwd = $('newProfilePwdInput').value.trim();
    if (pwd.length < 4) {
      showToast('Le mot de passe Profil doit contenir au moins 4 caractères.', 'error');
      return;
    }
    if (hasProfileSecret() && !isProfileUnlockedNow()) {
      const ancien = window.prompt('Saisissez votre mot de passe Profil (ou PIN) actuel pour confirmer :');
      if (ancien === null) return;
      const validOld = await verifyProfileSecret(ancien);
      if (!validOld) {
        showToast('❌ Mot de passe actuel incorrect. Modification refusée.', 'error');
        return;
      }
    }
    const { hash, salt } = await hasherPinLocal(pwd);
    await saveSettings({ profilePwdHash: hash, profilePwdSalt: salt });
    $('newProfilePwdInput').value = '';
    profileUnlockedUntilMs = Date.now() + PROFILE_UNLOCK_DURATION_MS;
    await refreshAll();
    showToast('🔐 Mot de passe dédié du Profil enregistré !', 'success', 4000);
  });

  $('btnDisableProfilePwd')?.addEventListener('click', async () => {
    if (currentSettings?.profilePwdHash && currentSettings?.profilePwdSalt) {
      const ancien = window.prompt('Saisissez votre mot de passe Profil actuel pour le supprimer :');
      if (ancien === null) return;
      const validOld = await verifierPinLocal(ancien, currentSettings.profilePwdHash, currentSettings.profilePwdSalt);
      if (!validOld) {
        showToast('❌ Mot de passe Profil incorrect. Protection maintenue.', 'error');
        return;
      }
    }
    await saveSettings({ profilePwdHash: '', profilePwdSalt: '' });
    await refreshAll();
    showToast('Mot de passe dédié du Profil supprimé.', 'info', 3000);
  });

  // Code PIN local durci (exige l'ancien PIN avant modification/suppression)
  $('btnSavePin').addEventListener('click', async () => {
    const pin = $('newPinInput').value.trim();
    if (pin.length < 4) {
      showToast('Le code PIN doit contenir au moins 4 caractères.', 'error');
      return;
    }
    if (currentSettings?.pinHash && currentSettings?.pinSalt) {
      const ancien = window.prompt('Saisissez votre code PIN actuel pour confirmer le changement :');
      if (ancien === null) return;
      const validOld = await verifierPinLocal(ancien, currentSettings.pinHash, currentSettings.pinSalt);
      if (!validOld) {
        showToast('❌ Code PIN actuel incorrect. Modification refusée.', 'error');
        return;
      }
    }
    const { hash, salt } = await hasherPinLocal(pin);
    await saveSettings({ pinHash: hash, pinSalt: salt });
    $('newPinInput').value = '';
    await refreshAll();
    showToast('🔐 Code PIN local activé (PBKDF2-SHA256 + verrouillage auto).', 'success');
  });

  $('btnDisablePin').addEventListener('click', async () => {
    if (currentSettings?.pinHash && currentSettings?.pinSalt) {
      const ancien = window.prompt('Saisissez votre code PIN actuel pour désactiver la protection :');
      if (ancien === null) return;
      const validOld = await verifierPinLocal(ancien, currentSettings.pinHash, currentSettings.pinSalt);
      if (!validOld) {
        showToast('❌ Code PIN actuel incorrect. Protection maintenue.', 'error');
        return;
      }
    }
    await saveSettings({ pinHash: '', pinSalt: '' });
    await refreshAll();
    showToast('Code PIN local désactivé.', 'info');
  });

  // Verrouillage automatique au passage en arrière-plan (si PIN ou mot de passe Profil actif)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (hasProfileSecret()) {
        profileUnlockedUntilMs = 0;
        applyProfileLockUI();
      }
      if (currentSettings?.pinHash && currentSettings?.pinSalt) {
        const canBio = biometricAvailable && currentSettings.biometricEnabled !== false;
        $('btnPinBiometric')?.classList.toggle('hidden', !canBio);
        $('pinUnlockInput').value = '';
        $('pinUnlockError').classList.add('hidden');
        $('pinOverlay').classList.remove('hidden');
      }
    }
  });

  // Auto-sync à la reconnexion réseau
  onNetworkReconnect(async () => {
    await renderSyncHeader();
    if (currentSettings?.autoSyncDrive && isDriveConfigured(currentSettings)) {
      const counts = await getPendingSyncCounts();
      if (counts.pendingEvents + counts.pendingPhotos > 0) {
        synchroniserVersGoogleDrive().then(() => refreshAll()).catch(() => {});
      }
    }
  });

  bindOnboardingEvents();
}

// --- ASSISTANT PREMIER LANCEMENT (ONBOARDING GOOGLE DRIVE & PROFIL) ---
let onbCapturedGps = null;
let onbLastProvResult = null;
let onbSourceMode = 'oauth'; // 'oauth' | 'apps_script' | 'local'

function setOnboardingStep(stepNum) {
  [1, 2, 3].forEach((n) => {
    const pane = $(`onbStep${n}`);
    const pill = $(`onbPill${n}`);
    if (pane) pane.classList.toggle('hidden', n !== stepNum);
    if (pill) {
      pill.classList.toggle('active', n === stepNum);
      pill.classList.toggle('done', n < stepNum);
    }
  });
}

function setProvItemState(id, state, text = null) {
  const el = $(id);
  if (!el) return;
  el.classList.remove('done', 'error');
  const ico = el.querySelector('.onb-check-ico');
  const lbl = el.querySelector('.small');
  if (state === 'done') {
    el.classList.add('done');
    if (ico) ico.textContent = '✅';
  } else if (state === 'error') {
    el.classList.add('error');
    if (ico) ico.textContent = '❌';
  } else if (state === 'running') {
    if (ico) ico.textContent = '⏳';
  } else {
    if (ico) ico.textContent = '○';
  }
  if (text && lbl) lbl.textContent = text;
}

function prefillOnboardingProfileForm(prefill = {}) {
  const isFreshDefault = currentEvents.length === 0 && !currentSettings?.onboardingDone;
  const fallbackNom = isFreshDefault ? '' : (currentSettings?.salarieNom || '');
  const fallbackEnt = isFreshDefault ? '' : (currentSettings?.entrepriseNom || '');

  $('onbNom').value = prefill.salarieNom || prefill.googleUserName || currentSettings?.googleUserName || fallbackNom;
  $('onbEmail').value = prefill.salarieEmail || prefill.googleUserEmail || currentSettings?.googleUserEmail || currentSettings?.salarieEmail || '';
  $('onbEmployeur').value = prefill.entrepriseNom || fallbackEnt;
  $('onbPoste').value = prefill.salariePoste || currentSettings?.salariePoste || '';
  $('onbHeures').value = String(prefill.heuresContratHebdo || currentSettings?.heuresContratHebdo || 35);
  $('onbTaux').value = String(Number(prefill.tauxHoraireBrut || currentSettings?.tauxHoraireBrut || 12).toFixed(2));
  onbCapturedGps = null;
  $('onbGpsStatus').textContent = 'Optionnel — permet de valider votre présence sur site (rayon 200 m).';
}

function openOnboardingWizard({ allowClose = true } = {}) {
  onbLastProvResult = null;
  onbCapturedGps = null;
  $('btnOnbClose')?.classList.toggle('hidden', !allowClose);
  $('onbStep1Error')?.classList.add('hidden');
  $('onbStep2Error')?.classList.add('hidden');
  $('onbExistingDbBanner')?.classList.add('hidden');
  $('onbAppsScriptBox')?.classList.add('hidden');

  const cidInput = $('onbGoogleClientIdInput');
  const cidDetails = $('onbClientIdDetails');
  if (cidInput) {
    cidInput.value = currentSettings?.googleClientId || '';
    if (cidDetails) cidDetails.open = !cidInput.value.trim();
  }
  if ($('onbScriptUrlInput')) $('onbScriptUrlInput').value = currentSettings?.driveScriptUrl || '';
  if ($('onbScriptTokenInput')) $('onbScriptTokenInput').value = currentSettings?.driveSecretToken || '';

  setOnboardingStep(1);
  $('onboardingOverlay')?.classList.remove('hidden');
}

function bindOnboardingEvents() {
  $('btnOpenOnboarding')?.addEventListener('click', () => openOnboardingWizard({ allowClose: true }));
  $('btnProfilOpenOnboarding')?.addEventListener('click', () => openOnboardingWizard({ allowClose: true }));
  $('btnOnbClose')?.addEventListener('click', () => $('onboardingOverlay')?.classList.add('hidden'));

  $('btnDisconnectGoogle')?.addEventListener('click', async () => {
    if (!confirm('Déconnecter ce compte Google Drive de l’application ? (Vos fichiers restent intacts sur votre Drive.)')) return;
    await disconnectGoogleDriveOAuth();
    await refreshAll();
    showToast('🔌 Compte Google Drive déconnecté (données locales conservées).', 'info', 4000);
  });

  $('btnOnbUseAppsScript')?.addEventListener('click', () => {
    $('onbAppsScriptBox')?.classList.toggle('hidden');
  });

  $('btnOnbTestAppsScript')?.addEventListener('click', async () => {
    const url = ($('onbScriptUrlInput')?.value || '').trim();
    const token = ($('onbScriptTokenInput')?.value || '').trim();
    const errBox = $('onbStep1Error');
    errBox?.classList.add('hidden');
    if (!url || !token) {
      if (errBox) {
        errBox.textContent = 'Renseignez l’URL Apps Script et votre clé secrète 256 bits.';
        errBox.classList.remove('hidden');
      }
      return;
    }
    try {
      const btn = $('btnOnbTestAppsScript');
      btn.disabled = true;
      btn.textContent = '⏳ Vérification & détection profil existant...';
      await testerConnexionDrive(url, token);
      await saveSettings({
        driveMode: 'apps_script',
        driveScriptUrl: url,
        driveSecretToken: token
      });
      currentSettings = await getSettings();
      onbSourceMode = 'apps_script';

      // Toujours vérifier et récupérer automatiquement un profil/base existant (sans jamais écraser)
      btn.textContent = '⬇️ Récupération de votre base Google Drive...';
      const restored = await restaurerDepuisGoogleDrive((msg) => {
        btn.textContent = `⬇️ ${msg}`;
      }, true);
      await refreshAll();

      if (restored.profilRestaure || restored.eventsRestaures > 0 || restored.photosRestaurees > 0) {
        await saveSettings({ onboardingDone: true });
        currentSettings = await getSettings();
        $('onboardingOverlay')?.classList.add('hidden');
        await refreshAll();
        showToast(
          `🎉 Profil existant récupéré ! (${restored.eventsRestaures} pointage(s), ${restored.photosRestaurees} photo(s))`,
          'success',
          5500
        );
      } else {
        prefillOnboardingProfileForm();
        setOnboardingStep(3);
        showToast('✅ Pont Google Apps Script connecté ! Créez votre profil.', 'success');
      }
    } catch (err) {
      if (errBox) {
        errBox.textContent = `❌ ${err.message || err}`;
        errBox.classList.remove('hidden');
      }
    } finally {
      const btn = $('btnOnbTestAppsScript');
      if (btn) {
        btn.disabled = false;
        btn.textContent = '✅ Valider mon Pont Apps Script';
      }
    }
  });

  $('btnOnbUseOffline')?.addEventListener('click', async () => {
    onbSourceMode = 'local';
    if (!isDriveConfigured(currentSettings)) {
      await saveSettings({ driveMode: 'local' });
      currentSettings = await getSettings();
    }
    prefillOnboardingProfileForm();
    setOnboardingStep(3);
  });

  // Étape 1 -> Étape 2 : Connexion Google Drive OAuth 2.0 + Auto-Provisioning base personnelle
  $('btnOnbConnectGoogle')?.addEventListener('click', async () => {
    const errBox = $('onbStep1Error');
    const btn = $('btnOnbConnectGoogle');
    errBox?.classList.add('hidden');
    const clientId = ($('onbGoogleClientIdInput')?.value || '').trim();
    if (!clientId) {
      if ($('onbClientIdDetails')) $('onbClientIdDetails').open = true;
      if (errBox) {
        errBox.textContent = 'Renseignez votre Client ID Google OAuth 2.0 (gratuit sur Google Cloud Console — voir GUIDE_GOOGLE_CLOUD_OAUTH.md), ou choisissez « Pont Apps Script » / « Hors-ligne ».';
        errBox.classList.remove('hidden');
      }
      return;
    }

    try {
      btn.disabled = true;
      btn.textContent = '⏳ Ouverture de la connexion Google...';
      const auth = await connectGoogleDriveOAuth(clientId, { prompt: 'select_account' });
      currentSettings = await getSettings();
      onbSourceMode = 'oauth';

      // Passage à l'étape 2 : Détection / Provisioning en direct
      setOnboardingStep(2);
      $('btnOnbToStep3').disabled = true;
      $('btnOnbToStep3').classList.remove('hidden');
      $('btnOnbEnterRestored')?.classList.add('hidden');
      if ($('btnOnbEnterRestored')) $('btnOnbEnterRestored').disabled = true;
      $('btnOnbRestoreNow')?.classList.add('hidden');
      $('onbStep2Error')?.classList.add('hidden');
      $('onbExistingDbBanner')?.classList.add('hidden');
      $('onbUserDisplayName').textContent = auth.name || 'Compte Google connecté';
      $('onbUserDisplayEmail').textContent = auth.email || 'Accès Drive sécurisé (drive.file)';

      setProvItemState('onbProvAuth', 'done', `Connecté en tant que ${auth.email || auth.name || 'utilisateur Google'}`);
      setProvItemState('onbProvFolder', 'running');
      setProvItemState('onbProvProfile', 'pending');
      setProvItemState('onbProvCsv', 'pending');
      setProvItemState('onbProvPhotos', 'pending');

      const prov = await provisionPersonalDriveDatabase(auth.accessToken, (stepKey, status, label) => {
        const map = {
          folder: 'onbProvFolder',
          photos: 'onbProvPhotos',
          profile: 'onbProvProfile',
          csv: 'onbProvCsv'
        };
        if (map[stepKey]) setProvItemState(map[stepKey], status, label);
      });

      onbLastProvResult = prov;
      currentSettings = await getSettings();

      // RÈGLE ABSOLUE : si un profil ou des données existent déjà sur Google Drive,
      // TOUJOURS tout récupérer automatiquement et ne JAMAIS proposer d'écraser / recréer un profil !
      if (prov.hasExistingAccount) {
        const profNom = prov.existingProfile?.salarieNom || auth.name || 'Utilisateur';
        const profEnt = prov.existingProfile?.entrepriseNom ? ` • ${prov.existingProfile.entrepriseNom}` : '';
        $('onbExistingDbTitle').textContent = `🎉 Profil déjà existant détecté : ${profNom}${profEnt}`;
        $('onbExistingDbSub').textContent = `Récupération automatique complète (${prov.existingEventsCount} pointage(s), ${prov.existingPhotosCount} photo(s)) sans aucun écrasement.`;
        $('onbExistingDbBanner')?.classList.remove('hidden');

        // Masquer le bouton "Créer mon profil" et afficher uniquement "Ouvrir mon dossier"
        $('btnOnbToStep3').classList.add('hidden');
        $('btnOnbEnterRestored')?.classList.remove('hidden');
        if ($('btnOnbEnterRestored')) $('btnOnbEnterRestored').disabled = true;

        const prog = $('onbRestoreProgress');
        if (prog) {
          prog.classList.remove('hidden');
          prog.textContent = '⬇️ Récupération automatique de votre profil, pointages et photos...';
        }

        try {
          const res = await restaurerDepuisGoogleDrive((msg) => {
            if (prog) prog.textContent = `⬇️ ${msg}`;
          }, true);
          await saveSettings({ onboardingDone: true });
          await refreshAll();
          if (prog) {
            const failNote = res.photosEchouees ? ` (${res.photosEchouees} photo(s) seront reprises à la prochaine synchro)` : '';
            prog.textContent = `✅ Tout a été récupéré : profil ${currentSettings.salarieNom || profNom}, ${res.eventsRestaures} pointage(s) et ${res.photosRestaurees} photo(s)${failNote}.`;
          }
          if ($('btnOnbEnterRestored')) $('btnOnbEnterRestored').disabled = false;
          showToast(`🎉 Profil existant et ${res.eventsRestaures} pointage(s) récupérés automatiquement !`, 'success', 5500);
        } catch (restoreErr) {
          if (prog) prog.textContent = `❌ Erreur pendant la récupération : ${restoreErr.message || restoreErr}`;
          $('btnOnbRestoreNow')?.classList.remove('hidden');
          if ($('btnOnbRestoreNow')) $('btnOnbRestoreNow').disabled = false;
        }
      } else {
        // Compte Google vierge : autoriser la création du premier profil (étape 3)
        prefillOnboardingProfileForm({
          googleUserName: auth.name,
          googleUserEmail: auth.email
        });
        $('btnOnbToStep3').classList.remove('hidden');
        $('btnOnbToStep3').disabled = false;
        $('btnOnbEnterRestored')?.classList.add('hidden');
        showToast('✅ Nouvelle base créée dans votre Google Drive ! Complétez votre profil.', 'success', 4000);
      }
    } catch (err) {
      if ($('onbStep2') && !$('onbStep2').classList.contains('hidden')) {
        $('onbStep2Error').textContent = `❌ ${err.message || err}`;
        $('onbStep2Error').classList.remove('hidden');
      } else if (errBox) {
        errBox.textContent = `❌ ${err.message || err}`;
        errBox.classList.remove('hidden');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '🔐 Connecter mon Google Drive & Créer ma base';
    }
  });

  // Bouton de reprise manuelle uniquement si la récupération automatique a rencontré une coupure réseau
  $('btnOnbRestoreNow')?.addEventListener('click', async () => {
    const btn = $('btnOnbRestoreNow');
    const prog = $('onbRestoreProgress');
    try {
      btn.disabled = true;
      btn.textContent = '⏳ Récupération en cours...';
      prog?.classList.remove('hidden');
      const res = await restaurerDepuisGoogleDrive((msg) => {
        if (prog) prog.textContent = `⬇️ ${msg}`;
      }, true);
      await saveSettings({ onboardingDone: true });
      await refreshAll();
      if (prog) {
        prog.textContent = `✅ Tout a été récupéré : ${res.eventsRestaures} pointage(s) et ${res.photosRestaurees} photo(s) !`;
      }
      btn.classList.add('hidden');
      if ($('btnOnbEnterRestored')) {
        $('btnOnbEnterRestored').classList.remove('hidden');
        $('btnOnbEnterRestored').disabled = false;
      }
      showToast(`🎉 ${res.eventsRestaures} pointage(s) récupérés depuis votre Google Drive !`, 'success', 4500);
    } catch (err) {
      if (prog) prog.textContent = `❌ ${err.message || err}`;
      btn.disabled = false;
      btn.textContent = '🔄 Relancer la récupération';
    }
  });

  // Entrée directe dans l'application après récupération automatique d'un profil existant
  $('btnOnbEnterRestored')?.addEventListener('click', async () => {
    await saveSettings({ onboardingDone: true });
    $('onboardingOverlay')?.classList.add('hidden');
    await refreshAll();
    showToast(`👋 Bon retour ${currentSettings.salarieNom || ''} ! Votre dossier Google Drive est prêt.`, 'success', 4000);
  });

  $('btnOnbBackTo1')?.addEventListener('click', () => setOnboardingStep(1));
  $('btnOnbToStep3')?.addEventListener('click', () => {
    if (onbLastProvResult?.hasExistingAccount) return;
    setOnboardingStep(3);
  });
  $('btnOnbBackTo2')?.addEventListener('click', () => setOnboardingStep(onbSourceMode === 'oauth' ? 2 : 1));

  $('btnOnbCaptureGps')?.addEventListener('click', async () => {
    const st = $('onbGpsStatus');
    if (st) st.textContent = '⏳ Lecture de votre position GPS actuelle...';
    const gps = await obtenirPositionGPS(10000);
    if (!gps) {
      if (st) st.textContent = '⚠️ Impossible de lire le GPS (vérifiez la localisation ou configurez-le plus tard dans Profil).';
      return;
    }
    onbCapturedGps = gps;
    if (st) st.textContent = `✅ Position enregistrée : ${gps.lat.toFixed(5)}, ${gps.lon.toFixed(5)} (±${gps.accuracy || 0} m)`;
  });

  // Finalisation Étape 3 : Enregistrement local + Push profil_utilisateur.json vers Google Drive
  $('btnOnbFinish')?.addEventListener('click', async () => {
    const nom = ($('onbNom')?.value || '').trim();
    if (!nom) {
      showToast('Indiquez au moins votre Prénom et Nom pour créer votre profil.', 'error');
      $('onbNom')?.focus();
      return;
    }
    const btn = $('btnOnbFinish');
    btn.disabled = true;
    btn.textContent = '⏳ Enregistrement...';
    try {
      const taux = Math.max(0, Number($('onbTaux')?.value) || 12);
      const heures = Math.max(1, Math.min(48, Number($('onbHeures')?.value) || 35));
      const patch = {
        salarieNom: nom,
        salarieEmail: ($('onbEmail')?.value || '').trim(),
        entrepriseNom: ($('onbEmployeur')?.value || '').trim() || currentSettings.entrepriseNom,
        salariePoste: ($('onbPoste')?.value || '').trim(),
        heuresContratHebdo: heures,
        tauxHoraireBrut: taux,
        salaireMensuelBrut: Math.round(taux * 151.67 * 100) / 100,
        onboardingDone: true
      };
      if (onbCapturedGps) {
        patch.gpsLat = onbCapturedGps.lat;
        patch.gpsLon = onbCapturedGps.lon;
      }
      await saveSettings(patch);
      currentSettings = await getSettings();

      if (currentSettings.driveMode === 'oauth' && isDriveConfigured(currentSettings)) {
        try {
          await pushProfileOnlyOAuth(currentSettings);
        } catch {
          // Sera poussé automatiquement à la prochaine synchro
        }
      } else if (currentSettings.driveMode === 'apps_script' && isDriveConfigured(currentSettings)) {
        synchroniserVersGoogleDrive().catch(() => {});
      }

      $('onboardingOverlay')?.classList.add('hidden');
      await refreshAll();
      showToast(
        currentSettings.driveMode === 'oauth'
          ? `🎉 Bienvenue ${nom} ! Profil & base Google Drive prêts.`
          : `🎉 Bienvenue ${nom} ! Votre profil est prêt.`,
        'success',
        4500
      );
    } finally {
      btn.disabled = false;
      btn.textContent = '✅ Créer mon profil';
    }
  });
}

// --- DÉMARRAGE DE L'APPLICATION ---
async function init() {
  bindEvents();
  currentSettings = await getSettings();
  biometricAvailable = await isBiometricAvailable();

  // Horloge temps réel Europe/Paris + compte à rebours déverrouillage Profil + alerte oubli
  let lastSmartCheckMin = -1;
  const tickClock = () => {
    $('liveClock').textContent = `${nowParisISO().slice(11)} • Europe/Paris`;
    if (profileUnlockedUntilMs > 0) {
      if (Date.now() >= profileUnlockedUntilMs) {
        profileUnlockedUntilMs = 0;
      }
      applyProfileLockUI();
    }
    const curMin = Math.floor(Date.now() / 60000);
    if (curMin !== lastSmartCheckMin && currentEvents.length > 0) {
      lastSmartCheckMin = curMin;
      renderSmartReminderBanner();
    }
  };
  tickClock();
  setInterval(tickClock, 1000);

  // Auto-récupération + auto-envoi des pointages hors-ligne en attente au démarrage
  const autoPullFromDrive = () => {
    if (!isDriveConfigured(currentSettings)) return;
    synchroniserRegistreAutoAuDemarrage().then(async (res) => {
      if (res.ok && res.addedFromRemote > 0) {
        await refreshAll();
        showToast(`☁️ Registre mis à jour depuis Google Drive (+${res.addedFromRemote} pointage(s)).`, 'info', 4000);
      }
      if (currentSettings?.autoSyncDrive) {
        const counts = await getPendingSyncCounts();
        if (counts.pendingEvents + counts.pendingPhotos > 0) {
          const pushRes = await synchroniserVersGoogleDrive();
          if (pushRes?.ok) {
            await refreshAll();
            showToast('☁️ Pointages hors-ligne en attente transférés automatiquement sur Drive !', 'success', 4000);
          }
        }
      }
    }).catch(() => {});
  };

  // Déclenchement automatique de l'assistant premier lancement UNIQUEMENT pour un nouvel utilisateur vierge
  const maybeLaunchFirstRunOnboarding = async () => {
    const hasExisting = currentEvents.length > 0 || isDriveConfigured(currentSettings);
    if (hasExisting && !currentSettings.onboardingDone) {
      await saveSettings({ onboardingDone: true });
      currentSettings = await getSettings();
      return;
    }
    if (!currentSettings.onboardingDone && !hasExisting) {
      openOnboardingWizard({ allowClose: false });
    }
  };

  initBatteryMonitor();

  // Gestionnaire de déverrouillage PIN (anti-bruteforce progressif + fonctionne après re-verrouillage arrière-plan)
  let initialBootDone = false;
  const completePinUnlock = async () => {
    pinFailedAttempts = 0;
    pinLockedUntilMs = 0;
    $('pinUnlockInput').value = '';
    $('pinOverlay').classList.add('hidden');
    $('pinUnlockError').classList.add('hidden');
    if (!initialBootDone) {
      initialBootDone = true;
      await refreshAll();
      await maybeLaunchFirstRunOnboarding();
      autoPullFromDrive();
      checkGpsLive(true);
    }
  };

  const tryBiometricAppUnlock = async () => {
    if (!biometricAvailable || currentSettings?.biometricEnabled === false) return;
    const res = await authenticateBiometric({
      title: 'Déverrouiller Pointage',
      subtitle: 'Accès sécurisé SHA-256',
      description: 'Posez votre doigt pour accéder à votre registre.',
      negativeButtonText: 'Utiliser le PIN'
    });
    if (res.authenticated) {
      await completePinUnlock();
    }
  };

  const tryUnlock = async () => {
    const now = Date.now();
    if (now < pinLockedUntilMs) {
      const waitSec = Math.ceil((pinLockedUntilMs - now) / 1000);
      $('pinUnlockError').textContent = `⏳ Trop d'essais. Réessayez dans ${waitSec} s.`;
      $('pinUnlockError').classList.remove('hidden');
      return;
    }
    if (!currentSettings?.pinHash || !currentSettings?.pinSalt) {
      $('pinOverlay').classList.add('hidden');
      return;
    }
    const ok = await verifierPinLocal($('pinUnlockInput').value, currentSettings.pinHash, currentSettings.pinSalt);
    if (ok) {
      await completePinUnlock();
    } else {
      pinFailedAttempts++;
      if (pinFailedAttempts >= 5) {
        pinLockedUntilMs = Date.now() + 60000;
        $('pinUnlockError').textContent = '🔒 5 échecs : verrouillé 60 secondes.';
      } else if (pinFailedAttempts >= 3) {
        pinLockedUntilMs = Date.now() + 15000;
        $('pinUnlockError').textContent = '⏳ 3 échecs : patientez 15 secondes.';
      } else {
        $('pinUnlockError').textContent = `Code PIN incorrect (${pinFailedAttempts}/3).`;
      }
      $('pinUnlockError').classList.remove('hidden');
    }
  };
  $('btnPinUnlock').addEventListener('click', tryUnlock);
  $('btnPinBiometric')?.addEventListener('click', tryBiometricAppUnlock);
  $('pinUnlockInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') tryUnlock(); });

  // Vérification PIN local si activé au démarrage (+ déclenchement biométrique auto si dispo)
  if (currentSettings.pinHash && currentSettings.pinSalt) {
    const canBio = biometricAvailable && currentSettings.biometricEnabled !== false;
    $('btnPinBiometric')?.classList.toggle('hidden', !canBio);
    $('pinOverlay').classList.remove('hidden');
    if (canBio) {
      setTimeout(tryBiometricAppUnlock, 250);
    }
  } else {
    initialBootDone = true;
    await refreshAll();
    await maybeLaunchFirstRunOnboarding();
    autoPullFromDrive();
    checkGpsLive(true);
  }
}

init();
