/**
 * Générateur automatique de Carte-Bilan & Timeline GPS + Mini-Cartes (100 % mobile / WebView)
 * Parité fonctionnelle avec generateur_carte_journee.py & generateur_rapport.py (PC) :
 * - Extraction et déduplication des coordonnées GPS de pointage.csv
 * - Calcul exact de distance Haversine & contrôle de la zone de géofencing (cercle périmètre)
 * - Fond cartographique OpenStreetMap en ligne (avec cache mémoire + timeout court)
 *   ET repli automatique hors-ligne sur un plan métrique géoréférencé haute lisibilité
 * - Rendu PNG 1280x860 (Carte-Bilan + Synthèse + Fil Chronologique + Sceau SHA-256)
 * - Sélection et rendu des 3 mini-cartes clés (Ouverture, Césure, Fermeture)
 */

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import {
  APP_VERSION,
  ENTREPRISE_NOM,
  GPS_MAGASIN,
  SALARIE_NOM,
  calculerDistanceMetres,
  formaterDateFr,
  nowParisISO
} from './constants.js';
import { sha256Bytes, sha256Text } from './crypto.js';
import { parseTimestampMs } from './csv_io.js';
import { blobToBase64 } from './native.js';

const PALETTE = {
  navy: '#1B2A4A',
  navyDark: '#121D34',
  slate: '#2C3E50',
  muted: '#64748B',
  bg: '#F4F6FA',
  white: '#FFFFFF',
  border: '#CBD5E1',
  green: '#16A34A',
  greenBg: '#DCFCE7',
  orange: '#D97706',
  orangeBg: '#FEF3C7',
  red: '#DC2626',
  redBg: '#FEE2E2',
  blue: '#2563EB',
  blueSoft: '#3B82F6',
  blueBg: '#DBEAFE',
  violet: '#6D28D9'
};

// Cache mémoire léger des tuiles OSM déjà téléchargées (évite les doublons entre carte-bilan et mini-cartes)
const _tileCache = new Map();
const MAX_TILE_CACHE = 80;

/**
 * Extrait un couple { lat, lon } depuis le champ détail d'un pointage.
 */
export function extraireCoordonneesGps(texte) {
  if (!texte) return null;
  const s = String(texte);
  const m1 = s.match(/Lat:\s*([-+]?\d+\.\d+)\s*,\s*Lon:\s*([-+]?\d+\.\d+)/i);
  if (m1) {
    const lat = Number(m1[1]);
    const lon = Number(m1[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
      return { lat, lon };
    }
  }
  const m2 = s.match(/([-+]?\d{1,2}\.\d{3,})\s*,\s*([-+]?\d{1,3}\.\d{3,})/);
  if (m2) {
    const lat = Number(m2[1]);
    const lon = Number(m2[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
      return { lat, lon };
    }
  }
  return null;
}

function categoriserEvenement(actionBrute) {
  const act = String(actionBrute || '').toLowerCase();
  if (act.includes('entrée') || act.includes('entree')) {
    return { categorie: 'entree', label: 'Entrée (Matin)', color: PALETTE.green };
  }
  if (act.includes('sortie')) {
    return { categorie: 'sortie', label: 'Sortie (Soir)', color: PALETTE.red };
  }
  if (act.includes('pause') && (act.includes('départ') || act.includes('depart'))) {
    return { categorie: 'pause_depart', label: 'Pause Midi (Départ)', color: PALETTE.orange };
  }
  if (act.includes('pause') && act.includes('retour')) {
    return { categorie: 'pause_retour', label: 'Pause Midi (Retour)', color: PALETTE.orange };
  }
  if (act.includes('pause')) {
    return { categorie: 'pause', label: 'Pause Midi', color: PALETTE.orange };
  }
  if (act.includes('photo') || act.includes('dépôt') || act.includes('depot')) {
    return { categorie: 'photo', label: 'Preuve Photo GPS', color: PALETTE.blue };
  }
  if (act.includes('observation') || act.includes('note') || act.includes('incident')) {
    return { categorie: 'observation', label: 'Observation GPS', color: PALETTE.violet };
  }
  return { categorie: 'gps', label: 'Validation GPS', color: PALETTE.blueSoft };
}

/**
 * Extrait et déduplique tous les relevés GPS d'une liste d'événements,
 * en calculant distance Haversine et conformité par rapport au périmètre configuré.
 */
export function extrairePointsGps(events, settings = null) {
  const siteLat = Number(settings?.gpsLat) || GPS_MAGASIN.lat;
  const siteLon = Number(settings?.gpsLon) || GPS_MAGASIN.lon;
  const rayonM = Number(settings?.gpsRayon) || GPS_MAGASIN.rayonMetres;

  const vus = new Set();
  const points = [];

  for (const ev of events || []) {
    const action = String(ev?.action || '').trim();
    const detail = String(ev?.detail || '').trim();
    const dateHeure = String(ev?.dateHeure || '').trim();
    if (!dateHeure) continue;
    if (/timeline/i.test(action) || /timeline/i.test(detail)) continue;

    const coords = extraireCoordonneesGps(detail);
    if (!coords) continue;

    const cle = `${dateHeure}|${coords.lat.toFixed(6)}|${coords.lon.toFixed(6)}|${action}`;
    if (vus.has(cle)) continue;
    vus.add(cle);

    const distM = calculerDistanceMetres(coords.lat, coords.lon, siteLat, siteLon);
    const { categorie, label, color } = categoriserEvenement(action);
    const timePart = dateHeure.includes(' ') ? dateHeure.split(' ')[1] : '';
    const heureHm = timePart.slice(0, 5) || '--:--';
    const heureHms = timePart.slice(0, 8) || heureHm;
    const datePart = ev?.date || dateHeure.slice(0, 10);

    points.push({
      date: datePart,
      dateHeure,
      tsMs: parseTimestampMs(dateHeure),
      heureHm,
      heureHms,
      actionBrute: action,
      detail,
      categorie,
      label,
      color,
      lat: coords.lat,
      lon: coords.lon,
      distM,
      surSite: distM <= rayonM,
      hash: ev?.hash || ''
    });
  }

  points.sort((a, b) => a.tsMs - b.tsMs || a.dateHeure.localeCompare(b.dateHeure));
  return points;
}

/**
 * Calcule l'empreinte SHA-256 déterministe des relevés GPS source (parité generateur_carte_journee.py).
 */
export async function calculerSourceHashGps(dateCible, pointsGps, synthese = null) {
  const lines = [`DATE:${dateCible || 'GLOBAL'}`];
  for (const p of pointsGps || []) {
    lines.push(`PT:${p.dateHeure}|${p.actionBrute}|${p.lat.toFixed(6)}|${p.lon.toFixed(6)}|${p.hash || ''}`);
  }
  lines.push(
    `SYN:${synthese?.heureEntree ?? 'None'}|${synthese?.heureSortie ?? 'None'}|${synthese?.dureeNetteSeule ?? 'None'}|${synthese?.pauseStr ?? 'None'}`
  );
  return sha256Text(`${lines.join('\n')}\n`);
}

/**
 * Règle des 3 Cartes GPS (parité generateur_rapport.py) :
 * 1. Ouverture (Matin) — 1er relevé chronologique
 * 2. Césure (Midi / Pause) — relevé le plus proche du milieu de journée
 * 3. Fermeture (Soir) — dernier relevé chronologique
 */
export function selectionner3GpsCibles(pointsGps, synthese = null) {
  if (!pointsGps || pointsGps.length === 0) return [];
  const tries = [...pointsGps].sort((a, b) => a.tsMs - b.tsMs);
  const n = tries.length;

  if (n === 1) {
    return [{ label: 'Ouverture (Matin)', point: tries[0] }];
  }
  if (n === 2) {
    return [
      { label: 'Ouverture (Matin)', point: tries[0] },
      { label: 'Fermeture (Soir)', point: tries[1] }
    ];
  }
  if (n === 3) {
    return [
      { label: 'Ouverture (Matin)', point: tries[0] },
      { label: 'Cesure (Midi / Pause)', point: tries[1] },
      { label: 'Fermeture (Soir)', point: tries[2] }
    ];
  }

  const ouverture = tries[0];
  const fermeture = tries[n - 1];
  const intermediaires = tries.slice(1, -1);

  let refMs = (ouverture.tsMs + fermeture.tsMs) / 2;
  if (synthese?.dtEntreeMs && synthese?.dtSortieMs) {
    refMs = (synthese.dtEntreeMs + synthese.dtSortieMs) / 2;
  } else if (synthese?.date && synthese?.heureEntree && synthese?.heureSortie && !['N/A', 'En cours'].includes(synthese.heureSortie)) {
    const eMs = parseTimestampMs(`${synthese.date} ${synthese.heureEntree}`);
    const sMs = parseTimestampMs(`${synthese.date} ${synthese.heureSortie}`);
    if (eMs > 0 && sMs > eMs) {
      refMs = (eMs + sMs) / 2;
    }
  }

  let cesure = intermediaires[0];
  let bestDiff = Math.abs(cesure.tsMs - refMs);
  for (let i = 1; i < intermediaires.length; i++) {
    const diff = Math.abs(intermediaires[i].tsMs - refMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      cesure = intermediaires[i];
    }
  }

  return [
    { label: 'Ouverture (Matin)', point: ouverture },
    { label: 'Cesure (Midi / Pause)', point: cesure },
    { label: 'Fermeture (Soir)', point: fermeture }
  ];
}

/**
 * Sélectionne jusqu'à maxItems étapes représentatives pour le fil chronologique.
 */
export function selectionnerEtapesTimeline(pointsGps, maxItems = 12) {
  const n = pointsGps?.length || 0;
  if (n <= maxItems) {
    return {
      etapes: (pointsGps || []).map((p, idx) => ({ num: idx + 1, point: p })),
      nbMasques: 0
    };
  }

  const majeurs = new Set([0, n - 1]);
  for (let i = 0; i < n; i++) {
    const p = pointsGps[i];
    if (['entree', 'pause_depart', 'pause_retour', 'pause', 'sortie'].includes(p.categorie) || !p.surSite) {
      majeurs.add(i);
    }
  }

  let selection = [...majeurs].sort((a, b) => a - b);
  if (selection.length > maxItems) {
    const reduced = [];
    for (let k = 0; k < maxItems; k++) {
      const pos = Math.round((k * (selection.length - 1)) / Math.max(1, maxItems - 1));
      reduced.push(selection[pos]);
    }
    selection = [...new Set(reduced)].sort((a, b) => a - b);
    if (!selection.includes(n - 1)) {
      selection[selection.length - 1] = n - 1;
    }
  }

  const restants = maxItems - selection.length;
  if (restants > 0) {
    const selSet = new Set(selection);
    const autres = [];
    for (let i = 0; i < n; i++) {
      if (!selSet.has(i)) autres.push(i);
    }
    if (autres.length <= restants) {
      selection.push(...autres);
    } else {
      for (let k = 0; k < restants; k++) {
        const pos = restants > 1
          ? Math.round((k * (autres.length - 1)) / (restants - 1))
          : Math.floor(autres.length / 2);
        selection.push(autres[pos]);
      }
    }
    selection = [...new Set(selection)].sort((a, b) => a - b);
  }

  return {
    etapes: selection.map((idx) => ({ num: idx + 1, point: pointsGps[idx] })),
    nbMasques: n - selection.length
  };
}

/**
 * Projection Web Mercator (EPSG:3857) -> pixels globaux.
 */
export function latLonToWorldPx(lat, lon, zoom) {
  const latC = Math.max(-85.0511, Math.min(85.0511, lat));
  const latRad = (latC * Math.PI) / 180;
  const n = Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * n * 256;
  const y = ((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n * 256;
  return { x, y };
}

/**
 * Calcule centre & meilleur zoom OSM (12..17) englobant tous les points + le cercle de géofencing.
 */
export function choisirZoomEtCentre(coordsList, mapW, mapH, settings = null) {
  const siteLat = Number(settings?.gpsLat) || GPS_MAGASIN.lat;
  const siteLon = Number(settings?.gpsLon) || GPS_MAGASIN.lon;
  const rayonM = Number(settings?.gpsRayon) || GPS_MAGASIN.rayonMetres;

  const lats = (coordsList || []).map((c) => c.lat);
  const lons = (coordsList || []).map((c) => c.lon);
  lats.push(siteLat);
  lons.push(siteLon);

  const geoMarginM = Math.max(205, rayonM + 10);
  const dLatGeo = geoMarginM / 111320;
  const dLonGeo = geoMarginM / (111320 * Math.max(0.2, Math.cos((siteLat * Math.PI) / 180)));
  lats.push(siteLat - dLatGeo, siteLat + dLatGeo);
  lons.push(siteLon - dLonGeo, siteLon + dLonGeo);

  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLon = Math.min(...lons);
  const maxLon = Math.max(...lons);
  const centerLat = (minLat + maxLat) / 2;
  const centerLon = (minLon + maxLon) / 2;

  let bestZoom = 12;
  for (let z = 17; z >= 12; z--) {
    const p1 = latLonToWorldPx(maxLat, minLon, z);
    const p2 = latLonToWorldPx(minLat, maxLon, z);
    const spanX = Math.abs(p2.x - p1.x);
    const spanY = Math.abs(p2.y - p1.y);
    if (spanX <= mapW * 0.84 && spanY <= mapH * 0.84) {
      bestZoom = z;
      break;
    }
  }
  return { centerLat, centerLon, zoom: bestZoom };
}

// --- UTILITAIRES CANVAS (EXÉCUTÉS UNIQUEMENT EN NAVIGATEUR / WEBVIEW ANDROID) ---

function roundRectPath(ctx, x, y, w, h, r = 6) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawBadge(ctx, x, y, w, h, fill, outline = null, radius = 8) {
  roundRectPath(ctx, x, y, w, h, radius);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (outline) {
    ctx.strokeStyle = outline;
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
}

// Fournisseurs OpenStreetMap gratuits sans clé API (Carto exige désormais une clé API payante)
const TILE_PROVIDERS = [
  (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
  (z, x, y) => `https://a.tile.openstreetmap.fr/osmfr/${z}/${x}/${y}.png`,
  (z, x, y) => `https://b.tile.openstreetmap.fr/osmfr/${z}/${x}/${y}.png`
];

function loadDataUrlAsImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = dataUrl;
  });
}

async function downloadTileBase64(url, timeoutMs = 7000) {
  // 1. Sur Android natif (Capacitor), utiliser CapacitorHttp (Java natif : zéro blocage CORS/Referer + User-Agent conforme OSM)
  if (Capacitor.isNativePlatform()) {
    try {
      const resp = await CapacitorHttp.get({
        url,
        responseType: 'blob',
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
        headers: {
          'User-Agent': `PointageAppPrudhommes/${APP_VERSION} (Android; carte-bilan-gps)`,
          Accept: 'image/png,image/*;q=0.9,*/*;q=0.8'
        }
      });
      if (resp && resp.status >= 200 && resp.status < 300 && typeof resp.data === 'string' && resp.data.length > 100) {
        const cleanB64 = resp.data.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
        if (cleanB64.length > 100) return cleanB64;
      }
    } catch {
      // Repli sur fetch WebView ci-dessous
    }
  }

  // 2. Fetch WebView / Navigateur (sans Referer localhost, CORS)
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const resp = await fetch(url, {
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller ? controller.signal : undefined
    });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    if (!blob || blob.size < 100) return null;
    const b64 = await blobToBase64(blob);
    return b64 && b64.length > 100 ? b64 : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchOsmTile(zoom, tx, ty, timeoutMs = 7000) {
  const key = `${zoom}_${tx}_${ty}`;
  if (_tileCache.has(key)) {
    return _tileCache.get(key);
  }

  for (const buildUrl of TILE_PROVIDERS) {
    const url = buildUrl(zoom, tx, ty);
    const b64 = await downloadTileBase64(url, timeoutMs);
    if (!b64) continue;
    try {
      const img = await loadDataUrlAsImage(`data:image/png;base64,${b64}`);
      if (img && img.width > 0) {
        if (_tileCache.size >= MAX_TILE_CACHE) {
          const firstKey = _tileCache.keys().next().value;
          _tileCache.delete(firstKey);
        }
        _tileCache.set(key, img);
        return img;
      }
    } catch {
      // Essayer le fournisseur suivant
    }
  }
  return null;
}

async function composeMapBackground(ctx, mapW, mapH, centerLat, centerLon, zoom, siteLat, siteLon, offline = false) {
  const centerWorld = latLonToWorldPx(centerLat, centerLon, zoom);
  const originX = centerWorld.x - mapW / 2;
  const originY = centerWorld.y - mapH / 2;

  const txMin = Math.floor(originX / 256);
  const txMax = Math.floor((originX + mapW) / 256);
  const tyMin = Math.floor(originY / 256);
  const tyMax = Math.floor((originY + mapH) / 256);

  ctx.fillStyle = '#EBF0F7';
  ctx.fillRect(0, 0, mapW, mapH);

  let nbOk = 0;
  let nbTotal = 0;

  if (!offline) {
    const coords = [];
    for (let tx = txMin; tx <= txMax; tx++) {
      for (let ty = tyMin; ty <= tyMax; ty++) {
        coords.push({ tx, ty });
      }
    }
    nbTotal = coords.length;

    // Téléchargement par lots de 2 tuiles (conforme à la politique de fair-use OSM : max 2 connexions parallèles)
    const BATCH_SIZE = 2;
    let consecutiveFailBatches = 0;
    for (let i = 0; i < coords.length; i += BATCH_SIZE) {
      const batch = coords.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async ({ tx, ty }) => ({
          tx,
          ty,
          img: await fetchOsmTile(zoom, tx, ty)
        }))
      );
      let batchOk = 0;
      for (const r of results) {
        if (r.img) {
          const px = Math.round(r.tx * 256 - originX);
          const py = Math.round(r.ty * 256 - originY);
          ctx.drawImage(r.img, px, py, 256, 256);
          nbOk++;
          batchOk++;
        }
      }
      if (batchOk === 0) {
        consecutiveFailBatches++;
        if (consecutiveFailBatches >= 2) break; // Vraiment hors-ligne : bascule rapide sur plan métrique
      } else {
        consecutiveFailBatches = 0;
      }
    }
  }

  const onlineOk = nbOk > 0 && nbOk >= Math.max(1, Math.floor(nbTotal / 2));

  if (!onlineOk) {
    // Repli plan métrique géoréférencé haute lisibilité (100 % hors-ligne)
    ctx.fillStyle = '#EFF4FA';
    ctx.fillRect(0, 0, mapW, mapH);

    const mPerPx = (156543.03392 * Math.cos((centerLat * Math.PI) / 180)) / Math.pow(2, zoom);
    let pasM = 50;
    for (const cand of [25, 50, 100, 200, 500, 1000, 2000]) {
      if (cand / mPerPx >= 65) {
        pasM = cand;
        break;
      }
    }
    const pasPx = pasM / mPerPx;
    const siteWorld = latLonToWorldPx(siteLat, siteLon, zoom);
    const sx = siteWorld.x - originX;
    const sy = siteWorld.y - originY;

    const kMinX = Math.floor(-sx / pasPx) - 1;
    const kMaxX = Math.ceil((mapW - sx) / pasPx) + 1;
    for (let k = kMinX; k <= kMaxX; k++) {
      const gx = Math.round(sx + k * pasPx);
      if (gx >= 0 && gx < mapW) {
        ctx.strokeStyle = k === 0 ? '#CDD9E8' : '#DEE6F0';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(gx + 0.5, 0);
        ctx.lineTo(gx + 0.5, mapH);
        ctx.stroke();
      }
    }

    const kMinY = Math.floor(-sy / pasPx) - 1;
    const kMaxY = Math.ceil((mapH - sy) / pasPx) + 1;
    for (let k = kMinY; k <= kMaxY; k++) {
      const gy = Math.round(sy + k * pasPx);
      if (gy >= 0 && gy < mapH) {
        ctx.strokeStyle = k === 0 ? '#CDD9E8' : '#DEE6F0';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, gy + 0.5);
        ctx.lineTo(mapW, gy + 0.5);
        ctx.stroke();
      }
    }

    ctx.font = '10px sans-serif';
    ctx.fillStyle = '#8294AA';
    for (const radM of [50, 100]) {
      const rPx = radM / mPerPx;
      if (rPx >= 18 && rPx <= Math.max(mapW, mapH) * 0.45) {
        ctx.strokeStyle = '#C0D0E2';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(sx, sy, rPx, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillText(`${radM}m`, sx + rPx - 26, sy - 4);
      }
    }
  }

  return { onlineOk, originX, originY };
}

function dataUrlToUint8Array(dataUrl) {
  const b64 = dataUrl.split(',')[1] || '';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Génère la Carte-Bilan & Timeline GPS complète (1280x860 PNG dataURL + sceaux SHA-256).
 * Fonctionne en mode journalier (dateCible = 'AAAA-MM-JJ') ET en mode global (dateCible = null).
 */
export async function genererCarteBilanGps(pointsGps, {
  dateCible = null,
  synthese = null,
  settings = null,
  offline = false
} = {}) {
  if (!pointsGps || pointsGps.length === 0) return null;
  if (typeof document === 'undefined') return null;

  const siteLat = Number(settings?.gpsLat) || GPS_MAGASIN.lat;
  const siteLon = Number(settings?.gpsLon) || GPS_MAGASIN.lon;
  const rayonM = Number(settings?.gpsRayon) || GPS_MAGASIN.rayonMetres;
  const salNom = settings?.salarieNom || SALARIE_NOM;
  const entNom = settings?.entrepriseNom || ENTREPRISE_NOM;

  const sourceHash = await calculerSourceHashGps(dateCible, pointsGps, synthese);

  const W = 1280;
  const H = 860;
  const HEADER_H = 82;
  const FOOTER_H = 54;
  const PAD = 18;
  const MAP_X = PAD;
  const MAP_Y = HEADER_H + 14;
  const MAP_W = 810;
  const MAP_H = H - HEADER_H - FOOTER_H - 28;
  const SIDE_X = MAP_X + MAP_W + 16;
  const SIDE_Y = MAP_Y;
  const SIDE_W = W - SIDE_X - PAD;
  const SIDE_H = MAP_H;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Fond global
  ctx.fillStyle = PALETTE.bg;
  ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'top';

  // --- 1. BANDEAU SUPÉRIEUR ---
  ctx.fillStyle = PALETTE.navy;
  ctx.fillRect(0, 0, W, HEADER_H);
  ctx.fillStyle = PALETTE.blueSoft;
  ctx.fillRect(0, HEADER_H - 3, W, 3);

  const titleTxt = dateCible
    ? `CARTE-BILAN & CHRONOLOGIE GPS — ${formaterDateFr(dateCible).toUpperCase()}`
    : 'CARTE-BILAN GLOBALE & ZONE DE GÉOLOCALISATION GPS';
  ctx.font = 'bold 21px sans-serif';
  ctx.fillStyle = PALETTE.white;
  ctx.fillText(titleTxt, PAD, 15);

  ctx.font = '13px sans-serif';
  ctx.fillStyle = '#C7D6EC';
  ctx.fillText(
    `${entNom}   |   Salarié : ${salNom}   |   Zone géofencing certifiée (${rayonM} m)`,
    PAD,
    47
  );

  const nbPts = pointsGps.length;
  const nbOk = pointsGps.filter((p) => p.surSite).length;
  const allOk = nbOk === nbPts;
  const badgeBg = allOk ? PALETTE.greenBg : PALETTE.orangeBg;
  const badgeFg = allOk ? PALETTE.green : PALETTE.orange;
  const badgeTxt = allOk
    ? `OK  ${nbOk}/${nbPts} SUR SITE (<=${rayonM}m)`
    : `ALERTE  ${nbOk}/${nbPts} SUR SITE`;

  ctx.font = 'bold 13px sans-serif';
  const bw = Math.ceil(ctx.measureText(badgeTxt).width) + 26;
  drawBadge(ctx, W - PAD - bw, 22, bw, 34, badgeBg, badgeFg, 10);
  ctx.fillStyle = badgeFg;
  ctx.fillText(badgeTxt, W - PAD - bw + 13, 32);

  // --- 2. ZONE CARTE (GAUCHE) ---
  const mapCanvas = document.createElement('canvas');
  mapCanvas.width = MAP_W;
  mapCanvas.height = MAP_H;
  const mctx = mapCanvas.getContext('2d');
  mctx.textBaseline = 'top';

  const { centerLat, centerLon, zoom } = choisirZoomEtCentre(pointsGps, MAP_W, MAP_H, settings);
  const { onlineOk, originX, originY } = await composeMapBackground(
    mctx, MAP_W, MAP_H, centerLat, centerLon, zoom, siteLat, siteLon, offline
  );

  const toPx = (lat, lon) => {
    const w = latLonToWorldPx(lat, lon, zoom);
    return { x: w.x - originX, y: w.y - originY };
  };

  // Cercle de géofencing
  const sitePt = toPx(siteLat, siteLon);
  const mPerPx = (156543.03392 * Math.cos((siteLat * Math.PI) / 180)) / Math.pow(2, zoom);
  const geoRPx = rayonM / Math.max(0.01, mPerPx);

  mctx.save();
  mctx.beginPath();
  mctx.arc(sitePt.x, sitePt.y, geoRPx, 0, Math.PI * 2);
  mctx.fillStyle = 'rgba(37, 99, 235, 0.14)';
  mctx.fill();
  mctx.strokeStyle = 'rgba(37, 99, 235, 0.78)';
  mctx.lineWidth = 2.5;
  mctx.stroke();
  mctx.restore();

  // Polyligne chronologique (en mode journalier ou si <= 60 points pour rester lisible)
  if (pointsGps.length >= 2 && (dateCible || pointsGps.length <= 60)) {
    const ptsXY = pointsGps.map((p) => toPx(p.lat, p.lon));
    mctx.save();
    mctx.lineJoin = 'round';
    mctx.lineCap = 'round';
    mctx.beginPath();
    mctx.moveTo(ptsXY[0].x, ptsXY[0].y);
    for (let i = 1; i < ptsXY.length; i++) mctx.lineTo(ptsXY[i].x, ptsXY[i].y);
    mctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
    mctx.lineWidth = 5;
    mctx.stroke();
    mctx.strokeStyle = 'rgba(15, 23, 42, 0.72)';
    mctx.lineWidth = 2;
    mctx.stroke();
    mctx.restore();
  }

  const { etapes, nbMasques } = selectionnerEtapesTimeline(pointsGps, 12);
  const etapesNums = new Set(etapes.map((e) => e.num));

  // Losange site officiel
  const d = 9;
  mctx.beginPath();
  mctx.moveTo(sitePt.x, sitePt.y - d);
  mctx.lineTo(sitePt.x + d, sitePt.y);
  mctx.lineTo(sitePt.x, sitePt.y + d);
  mctx.lineTo(sitePt.x - d, sitePt.y);
  mctx.closePath();
  mctx.fillStyle = PALETTE.navy;
  mctx.fill();
  mctx.strokeStyle = PALETTE.white;
  mctx.lineWidth = 1.8;
  mctx.stroke();

  // Points intermédiaires discrets
  for (let i = 0; i < pointsGps.length; i++) {
    const num = i + 1;
    if (etapesNums.has(num)) continue;
    const p = pointsGps[i];
    const pt = toPx(p.lat, p.lon);
    if (pt.x >= 6 && pt.x <= MAP_W - 6 && pt.y >= 6 && pt.y <= MAP_H - 6) {
      mctx.beginPath();
      mctx.arc(pt.x, pt.y, 4.8, 0, Math.PI * 2);
      mctx.fillStyle = PALETTE.white;
      mctx.fill();
      mctx.beginPath();
      mctx.arc(pt.x, pt.y, 3.3, 0, Math.PI * 2);
      mctx.fillStyle = p.surSite ? PALETTE.blueSoft : PALETTE.red;
      mctx.fill();
    }
  }

  // Marqueurs numérotés anti-chevauchement
  const placesOccupees = [];
  const ordrePrio = { photo: 0, gps: 1, observation: 1, pause: 2, pause_depart: 2, pause_retour: 2, entree: 3, sortie: 4 };
  const etapesTri = [...etapes].sort((a, b) => (ordrePrio[a.point.categorie] ?? 1) - (ordrePrio[b.point.categorie] ?? 1) || a.num - b.num);

  mctx.font = 'bold 10px sans-serif';
  for (const item of etapesTri) {
    const p = item.point;
    const pt = toPx(p.lat, p.lon);
    let dx = 0;
    let dy = 0;
    for (let t = 0; t < 18; t++) {
      const collision = placesOccupees.some((o) => Math.hypot(pt.x + dx - o.x, pt.y + dy - o.y) < 21);
      if (!collision) break;
      const angle = (t + 1) * 2.39996;
      const distJit = Math.min(38, 14 + (t + 1) * 3);
      dx = Math.cos(angle) * distJit;
      dy = Math.sin(angle) * distJit;
    }
    const mx = Math.max(16, Math.min(MAP_W - 16, pt.x + dx));
    const my = Math.max(46, Math.min(MAP_H - 46, pt.y + dy));
    placesOccupees.push({ x: mx, y: my });

    const rPin = ['entree', 'sortie', 'pause_depart', 'pause_retour'].includes(p.categorie) ? 11 : 9;
    mctx.beginPath();
    mctx.arc(mx, my, rPin + 2, 0, Math.PI * 2);
    mctx.fillStyle = PALETTE.white;
    mctx.fill();
    mctx.beginPath();
    mctx.arc(mx, my, rPin, 0, Math.PI * 2);
    mctx.fillStyle = p.color;
    mctx.fill();

    const numTxt = String(item.num);
    const tw = mctx.measureText(numTxt).width;
    mctx.fillStyle = PALETTE.white;
    mctx.fillText(numTxt, mx - tw / 2, my - 5.5);
  }

  // Badge site officiel au-dessus du cercle géofence
  mctx.font = 'bold 11px sans-serif';
  const siteLbl = `${entNom} — Périmètre ${rayonM} m`;
  const slw = Math.ceil(mctx.measureText(siteLbl).width) + 18;
  const lblX = Math.min(MAP_W - slw - 10, Math.max(10, Math.round(sitePt.x - slw / 2)));
  const lblY = Math.max(44, Math.min(MAP_H - 60, Math.round(sitePt.y - geoRPx - 26)));
  drawBadge(mctx, lblX, lblY, slw, 22, PALETTE.navy, PALETTE.white, 6);
  mctx.fillStyle = PALETTE.white;
  mctx.fillText(siteLbl, lblX + 9, lblY + 5);

  // Rose des vents (haut-droite)
  const nx = MAP_W - 32;
  const ny = 30;
  mctx.beginPath();
  mctx.arc(nx, ny, 18, 0, Math.PI * 2);
  mctx.fillStyle = PALETTE.white;
  mctx.fill();
  mctx.strokeStyle = PALETTE.border;
  mctx.lineWidth = 1;
  mctx.stroke();
  mctx.beginPath();
  mctx.moveTo(nx, ny - 13);
  mctx.lineTo(nx - 5, ny + 3);
  mctx.lineTo(nx, ny - 1);
  mctx.lineTo(nx + 5, ny + 3);
  mctx.closePath();
  mctx.fillStyle = PALETTE.red;
  mctx.fill();
  mctx.font = 'bold 10px sans-serif';
  mctx.fillStyle = PALETTE.navy;
  mctx.fillText('N', nx - 3.5, ny + 3);

  // Barre d'échelle dynamique (bas-gauche)
  let scaleM = 50;
  for (const cand of [20, 50, 100, 200, 500, 1000, 2000]) {
    const px = cand / Math.max(0.01, mPerPx);
    if (px >= 75 && px <= 170) {
      scaleM = cand;
      break;
    }
  }
  const scalePx = Math.max(55, Math.min(180, Math.round(scaleM / Math.max(0.01, mPerPx))));
  const sbX = 14;
  const sbY = MAP_H - 36;
  drawBadge(mctx, sbX - 6, sbY - 6, scalePx + 62, 30, PALETTE.white, PALETTE.border, 6);
  mctx.fillStyle = PALETTE.navy;
  mctx.fillRect(sbX, sbY + 10, scalePx, 5);
  mctx.fillRect(sbX, sbY + 5, 2, 11);
  mctx.fillRect(sbX + scalePx - 2, sbY + 5, 2, 11);
  mctx.font = 'bold 11px sans-serif';
  mctx.fillText(scaleM < 1000 ? `${scaleM} m` : `${scaleM / 1000} km`, sbX + scalePx + 8, sbY + 4);

  // Crédit OSM / Hors-ligne (bas-droite)
  mctx.font = '10px sans-serif';
  const creditTxt = onlineOk
    ? `© OpenStreetMap contributors | Zoom ${zoom}`
    : `Plan métrique géoréférencé (hors-ligne) | Zoom ${zoom}`;
  const cw = Math.ceil(mctx.measureText(creditTxt).width) + 16;
  drawBadge(mctx, MAP_W - cw - 10, MAP_H - 28, cw, 20, PALETTE.white, PALETTE.border, 4);
  mctx.fillStyle = PALETTE.muted;
  mctx.fillText(creditTxt, MAP_W - cw - 2, MAP_H - 23);

  // Légende couleurs (haut-gauche)
  const legItems = [
    { lbl: 'Entrée', col: PALETTE.green },
    { lbl: 'Pause', col: PALETTE.orange },
    { lbl: 'Sortie', col: PALETTE.red },
    { lbl: 'Photo/GPS', col: PALETTE.blue }
  ];
  drawBadge(mctx, 10, 10, 286, 26, PALETTE.white, PALETTE.border, 6);
  let lx = 18;
  mctx.font = '10px sans-serif';
  for (const item of legItems) {
    mctx.beginPath();
    mctx.arc(lx + 5, 23, 5, 0, Math.PI * 2);
    mctx.fillStyle = item.col;
    mctx.fill();
    mctx.fillStyle = PALETTE.slate;
    mctx.fillText(item.lbl, lx + 14, 18);
    lx += Math.ceil(mctx.measureText(item.lbl).width) + 26;
  }

  // Bordure carte & collage sur le canvas global
  mctx.strokeStyle = PALETTE.border;
  mctx.lineWidth = 2;
  mctx.strokeRect(1, 1, MAP_W - 2, MAP_H - 2);
  ctx.drawImage(mapCanvas, MAP_X, MAP_Y);

  // --- 3. PANNEAU LATÉRAL SYNTHÈSE & TIMELINE (DROITE) ---
  drawBadge(ctx, SIDE_X, SIDE_Y, SIDE_W, SIDE_H, PALETTE.white, PALETTE.border, 10);

  let syCur = SIDE_Y + 14;
  ctx.font = 'bold 14px sans-serif';
  ctx.fillStyle = PALETTE.navy;
  ctx.fillText(dateCible ? 'SYNTHÈSE DE LA JOURNÉE' : 'SYNTHÈSE GÉOLOCALISATION', SIDE_X + 16, syCur);
  syCur += 24;

  const dists = pointsGps.map((p) => p.distM);
  const dMin = Math.round(Math.min(...dists));
  const dMax = Math.round(Math.max(...dists));
  const uniqueDays = new Set(pointsGps.map((p) => p.date)).size;

  const kpis = dateCible
    ? [
        {
          lbl: 'ENTRÉE',
          val: (synthese?.heureEntree && synthese.heureEntree !== 'N/A') ? synthese.heureEntree.slice(0, 5) : pointsGps[0].heureHm,
          bg: PALETTE.greenBg,
          fg: PALETTE.green
        },
        {
          lbl: 'SORTIE',
          val: (synthese?.heureSortie && !['N/A', 'En cours'].includes(synthese.heureSortie))
            ? synthese.heureSortie.slice(0, 5)
            : (synthese?.heureSortie === 'En cours' ? 'En cours' : pointsGps[pointsGps.length - 1].heureHm),
          bg: PALETTE.redBg,
          fg: PALETTE.red
        },
        { lbl: 'PAUSE MIDI', val: synthese?.pauseStr || '00h 00m', bg: PALETTE.orangeBg, fg: PALETTE.orange },
        { lbl: 'TEMPS NET', val: synthese?.dureeNetteSeule || '--', bg: PALETTE.blueBg, fg: PALETTE.blue }
      ]
    : [
        { lbl: 'JOURNÉES GPS', val: `${uniqueDays} jour(s)`, bg: PALETTE.blueBg, fg: PALETTE.blue },
        { lbl: 'RELEVÉS GPS', val: `${nbPts} pts`, bg: PALETTE.greenBg, fg: PALETTE.green },
        { lbl: 'TAUX SUR SITE', val: `${Math.round((nbOk / Math.max(1, nbPts)) * 100)} %`, bg: allOk ? PALETTE.greenBg : PALETTE.orangeBg, fg: allOk ? PALETTE.green : PALETTE.orange },
        { lbl: 'RAYON CONTRÔLE', val: `<= ${rayonM} m`, bg: PALETTE.orangeBg, fg: PALETTE.orange }
      ];

  const kpiW = Math.floor((SIDE_W - 42) / 2);
  const kpiH = 46;
  for (let i = 0; i < kpis.length; i++) {
    const colK = i % 2;
    const rowK = Math.floor(i / 2);
    const kx = SIDE_X + 16 + colK * (kpiW + 10);
    const ky = syCur + rowK * (kpiH + 8);
    drawBadge(ctx, kx, ky, kpiW, kpiH, kpis[i].bg, null, 7);
    ctx.font = '10px sans-serif';
    ctx.fillStyle = PALETTE.muted;
    ctx.fillText(kpis[i].lbl, kx + 10, ky + 6);
    ctx.font = 'bold 14px sans-serif';
    ctx.fillStyle = kpis[i].fg;
    ctx.fillText(String(kpis[i].val), kx + 10, ky + 22);
  }

  syCur += 2 * kpiH + 18;
  ctx.font = 'bold 11px sans-serif';
  ctx.fillStyle = PALETTE.slate;
  ctx.fillText(`Relevés GPS : ${nbPts}   |   Dist. site : ${dMin} m à ${dMax} m`, SIDE_X + 16, syCur);
  syCur += 22;

  ctx.strokeStyle = PALETTE.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(SIDE_X + 14, syCur);
  ctx.lineTo(SIDE_X + SIDE_W - 14, syCur);
  ctx.stroke();
  syCur += 12;

  ctx.font = 'bold 14px sans-serif';
  ctx.fillStyle = PALETTE.navy;
  ctx.fillText('FIL CHRONOLOGIQUE DES POSITIONS', SIDE_X + 16, syCur);
  syCur += 24;

  const ligneH = 34;
  if (etapes.length > 1) {
    ctx.strokeStyle = PALETTE.border;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(SIDE_X + 28, syCur + 11);
    ctx.lineTo(SIDE_X + 28, syCur + (etapes.length - 1) * ligneH + 11);
    ctx.stroke();
  }

  for (let i = 0; i < etapes.length; i++) {
    const { num, point: p } = etapes[i];
    const ry = syCur + i * ligneH;
    const cx = SIDE_X + 28;
    const cy = ry + 11;

    ctx.beginPath();
    ctx.arc(cx, cy, 9.5, 0, Math.PI * 2);
    ctx.fillStyle = p.color;
    ctx.fill();
    ctx.strokeStyle = PALETTE.white;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    ctx.font = 'bold 10px sans-serif';
    const nt = String(num);
    const ntw = ctx.measureText(nt).width;
    ctx.fillStyle = PALETTE.white;
    ctx.fillText(nt, cx - ntw / 2, cy - 5.5);

    const timeLabel = dateCible ? p.heureHm : `${p.date.slice(5)} ${p.heureHm}`;
    ctx.font = 'bold 11.5px sans-serif';
    ctx.fillStyle = PALETTE.navy;
    ctx.fillText(timeLabel, SIDE_X + 46, ry + 1);

    const timeW = dateCible ? 46 : 86;
    ctx.font = '11.5px sans-serif';
    ctx.fillStyle = PALETTE.slate;
    ctx.fillText(p.label.slice(0, dateCible ? 20 : 15), SIDE_X + 46 + timeW, ry + 1);

    ctx.font = '10px sans-serif';
    ctx.fillStyle = PALETTE.muted;
    ctx.fillText(`${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}  •  ${Math.round(p.distM)} m`, SIDE_X + 46, ry + 17);

    const stTxt = p.surSite ? 'SUR SITE' : 'HORS';
    const stBg = p.surSite ? PALETTE.greenBg : PALETTE.redBg;
    const stFg = p.surSite ? PALETTE.green : PALETTE.red;
    ctx.font = 'bold 9.5px sans-serif';
    const stw = Math.ceil(ctx.measureText(stTxt).width) + 10;
    const bx = SIDE_X + SIDE_W - 14 - stw;
    drawBadge(ctx, bx, ry + 3, stw, 16, stBg, null, 4);
    ctx.fillStyle = stFg;
    ctx.fillText(stTxt, bx + 5, ry + 6);
  }

  if (nbMasques > 0) {
    ctx.font = '10px sans-serif';
    ctx.fillStyle = PALETTE.muted;
    ctx.fillText(
      `+ ${nbMasques} relevé(s) GPS supplémentaire(s) certifié(s) dans le tableau ci-après`,
      SIDE_X + 16,
      Math.min(SIDE_Y + SIDE_H - 18, syCur + etapes.length * ligneH + 4)
    );
  }

  // --- 4. BANDEAU INFÉRIEUR CRYPTOGRAPHIQUE ---
  const fy = H - FOOTER_H;
  ctx.fillStyle = PALETTE.navyDark;
  ctx.fillRect(0, fy, W, FOOTER_H);

  const fname = dateCible ? `carte_journee_${dateCible}.png` : `carte_globale_${nowParisISO().slice(0, 10)}.png`;
  ctx.font = '11px sans-serif';
  ctx.fillStyle = '#C7D6EC';
  ctx.fillText(
    `Fichier : ${fname}   |   Source : pointage.csv   |   Générée le ${nowParisISO()} (Europe/Paris)`,
    PAD,
    fy + 9
  );
  ctx.font = 'bold 11px monospace';
  ctx.fillStyle = '#7DD3FC';
  ctx.fillText(`Empreinte SHA-256 des données GPS source : ${sourceHash}`, PAD, fy + 29);

  const dataUrl = canvas.toDataURL('image/png');
  const pngBytes = dataUrlToUint8Array(dataUrl);
  const pngSha256 = await sha256Bytes(pngBytes);

  return {
    dataUrl,
    filename: fname,
    pngSha256,
    sourceHash,
    pointsCount: nbPts,
    surSiteCount: nbOk,
    onlineTiles: onlineOk,
    zoom,
    width: W,
    height: H
  };
}

/**
 * Génère une mini-carte haute précision (500x285 PNG dataURL) centrée sur un point GPS clé
 * avec le cercle de géofencing du site et un marqueur de position.
 */
export async function genererMiniCarteGps(point, settings = null, offline = false) {
  if (!point || typeof document === 'undefined') return null;

  const siteLat = Number(settings?.gpsLat) || GPS_MAGASIN.lat;
  const siteLon = Number(settings?.gpsLon) || GPS_MAGASIN.lon;
  const rayonM = Number(settings?.gpsRayon) || GPS_MAGASIN.rayonMetres;

  const W = 500;
  const H = 285;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.textBaseline = 'top';

  const zoom = point.distM <= 350 ? 16 : (point.distM <= 1200 ? 14 : 12);
  const { originX, originY, onlineOk } = await composeMapBackground(
    ctx, W, H, point.lat, point.lon, zoom, siteLat, siteLon, offline
  );

  const toPx = (lat, lon) => {
    const w = latLonToWorldPx(lat, lon, zoom);
    return { x: w.x - originX, y: w.y - originY };
  };

  const sitePt = toPx(siteLat, siteLon);
  const curPt = toPx(point.lat, point.lon);
  const mPerPx = (156543.03392 * Math.cos((siteLat * Math.PI) / 180)) / Math.pow(2, zoom);
  const geoRPx = rayonM / Math.max(0.01, mPerPx);

  // Cercle géofencing
  ctx.beginPath();
  ctx.arc(sitePt.x, sitePt.y, geoRPx, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(37, 99, 235, 0.14)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(37, 99, 235, 0.78)';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Trait entre le site et la position relevée
  ctx.save();
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = point.surSite ? PALETTE.green : PALETTE.red;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(sitePt.x, sitePt.y);
  ctx.lineTo(curPt.x, curPt.y);
  ctx.stroke();
  ctx.restore();

  // Losange du site officiel
  ctx.beginPath();
  ctx.moveTo(sitePt.x, sitePt.y - 7);
  ctx.lineTo(sitePt.x + 7, sitePt.y);
  ctx.lineTo(sitePt.x, sitePt.y + 7);
  ctx.lineTo(sitePt.x - 7, sitePt.y);
  ctx.closePath();
  ctx.fillStyle = PALETTE.navy;
  ctx.fill();
  ctx.strokeStyle = PALETTE.white;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Pin de position relevée
  ctx.beginPath();
  ctx.arc(curPt.x, curPt.y, 12, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.white;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(curPt.x, curPt.y, 9, 0, Math.PI * 2);
  ctx.fillStyle = point.surSite ? PALETTE.green : PALETTE.red;
  ctx.fill();

  // Pastille distance en haut-gauche
  const badgeTxt = `${Math.round(point.distM)} m du site (${point.surSite ? 'SUR SITE' : 'HORS ZONE'})`;
  ctx.font = 'bold 12px sans-serif';
  const bw = Math.ceil(ctx.measureText(badgeTxt).width) + 18;
  drawBadge(
    ctx,
    10,
    10,
    bw,
    24,
    point.surSite ? PALETTE.greenBg : PALETTE.redBg,
    point.surSite ? PALETTE.green : PALETTE.red,
    6
  );
  ctx.fillStyle = point.surSite ? PALETTE.green : PALETTE.red;
  ctx.fillText(badgeTxt, 19, 16);

  // Attribution compacte en bas-droite
  ctx.font = '10px sans-serif';
  const attr = onlineOk ? '© OpenStreetMap' : 'Plan métrique hors-ligne';
  const aw = Math.ceil(ctx.measureText(attr).width) + 12;
  drawBadge(ctx, W - aw - 8, H - 24, aw, 18, 'rgba(255,255,255,0.9)', PALETTE.border, 4);
  ctx.fillStyle = PALETTE.muted;
  ctx.fillText(attr, W - aw - 2, H - 20);

  ctx.strokeStyle = PALETTE.border;
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, W - 2, H - 2);

  return canvas.toDataURL('image/png');
}
