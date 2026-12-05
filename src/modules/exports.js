/**
 * Génération 100 % locale (sur le téléphone, sans serveur) des PDFs juridiques
 * et archives ZIP Avocat + Top 3 VIP avec manifestes SHA-256.
 */

import { jsPDF } from 'jspdf';
import JSZip from 'jszip';
import {
  ENTREPRISE_ADRESSE,
  ENTREPRISE_NOM,
  SALARIE_NOM,
  extractPublicProfileFromSettings,
  nowParisISO
} from './constants.js';
import {
  calculerSyntheseJournee,
  evaluerRobustesseEtAgenda,
  genererCertificatScellement
} from './audit.js';
import { auditerEtChiffrerCreances } from './chiffrage.js';
import { sha256Bytes } from './crypto.js';
import { isPdfFilename } from './csv_io.js';
import { getAllPhotosMeta, getPhoto, getPhotoNamesSet } from './db.js';
import { recupererPhotoDepuisDriveSiAbsente } from './drive_sync.js';
import { blobToBase64, partagerOuTelechargerBlob } from './native.js';
import {
  extrairePointsGps,
  genererCarteBilanGps,
  genererMiniCarteGps,
  selectionner3GpsCibles
} from './geo_map.js';

function cleanPdfText(str) {
  return String(str ?? '')
    .replace(/€/g, 'EUR')
    .replace(/[’‘]/g, "'")
    .replace(/[“”«»]/g, '"')
    .replace(/[—–]/g, '-')
    .replace(/[^\x20-\xFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function drawHeader(doc, title, subtitle, accentRgb = [59, 130, 246]) {
  doc.setFillColor(20, 30, 45);
  doc.rect(0, 0, 210, 26, 'F');
  doc.setFillColor(...accentRgb);
  doc.rect(0, 26, 210, 2, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text(cleanPdfText(title), 105, 11, { align: 'center' });

  doc.setTextColor(203, 213, 225);
  doc.setFont('helvetica', 'italic');
  doc.setFontSize(8);
  doc.text(cleanPdfText(subtitle), 105, 19, { align: 'center' });
}

function drawFooters(doc, hashGlobal, settings = null) {
  const salNom = settings?.salarieNom || SALARIE_NOM;
  const entNom = settings?.entrepriseNom || ENTREPRISE_NOM;
  const total = doc.getNumberOfPages();
  for (let i = 1; i <= total; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(7.5);
    doc.setTextColor(120, 130, 145);
    doc.text(
      cleanPdfText(`${salNom} c/ ${entNom} | Sceau SHA-256 : ${hashGlobal.slice(0, 16)}... | Page ${i}/${total}`),
      105,
      290,
      { align: 'center' }
    );
  }
}

/**
 * 1. Génère le Rapport Officiel de Pointage Certifié (global ou d'une journée).
 */
export async function buildRapportPointagePdfBlob(events, { dateCible = null, includePhotos = true, includeGeoMap = true, settings = null } = {}) {
  const { hashGlobal } = await genererCertificatScellement(events);
  const filtered = dateCible ? events.filter((e) => e.date === dateCible) : events;
  const synth = dateCible ? calculerSyntheseJournee(filtered) : null;
  const salNom = settings?.salarieNom || SALARIE_NOM;
  const entNom = settings?.entrepriseNom || ENTREPRISE_NOM;
  const entAdr = settings?.entrepriseAdresse || ENTREPRISE_ADRESSE;
  const rayon = Number(settings?.gpsRayon) || 200;

  const doc = new jsPDF({ orientation: 'p', unit: 'mm', format: 'a4' });
  drawHeader(
    doc,
    'DOSSIER DE PREUVE - RELEVE DE POINTAGE CERTIFIE',
    `Tracabilite geolocalisee (${rayon}m) et scellee par empreinte cryptographique SHA-256`
  );

  let y = 34;
  doc.setTextColor(30, 41, 59);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  const contratTxt = settings?.typeContrat ? ` (${settings.typeContrat} ${settings.heuresContratHebdo || 35}h / ${settings.joursTravailContrat || 5}j)` : '';
  doc.text(cleanPdfText(`Salarie : ${salNom}${settings?.salariePoste ? ` - ${settings.salariePoste}` : ''}${contratTxt}`), 12, y); y += 5;
  const coordParts = [settings?.salarieAdresse, settings?.salarieTelephone, settings?.salarieEmail].filter(Boolean);
  if (coordParts.length > 0) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.2);
    doc.text(cleanPdfText(`Coordonnees : ${coordParts.join(' | ')}`), 12, y); y += 4.5;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
  }
  doc.text(cleanPdfText(`Etablissement : ${entNom}${entAdr ? ` - ${entAdr}` : ''}${settings?.entrepriseSiret ? ` (${settings.entrepriseSiret})` : ''}`), 12, y); y += 5;
  if (dateCible) {
    doc.text(cleanPdfText(`Journee auditee : ${dateCible}`), 12, y); y += 5;
  }
  doc.setFont('helvetica', 'normal');
  doc.text(cleanPdfText(`Edition : ${nowParisISO()} (Europe/Paris) | Enregistrements : ${filtered.length}`), 12, y); y += 6;

  // Boîte Sceau SHA-256
  doc.setFillColor(240, 253, 244);
  doc.setDrawColor(134, 239, 172);
  doc.rect(12, y, 186, 12, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(22, 101, 52);
  doc.text('SCELLE GLOBAL D\'INTEGRITE DU REGISTRE SOURCE (pointage.csv) :', 15, y + 4.5);
  doc.setFont('courier', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text(`SHA-256: ${hashGlobal}`, 15, y + 9.5);
  y += 16;

  if (synth && !synth.estEnCours) {
    doc.setFillColor(241, 245, 249);
    doc.setDrawColor(203, 213, 225);
    doc.rect(12, y, 186, 14, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text(cleanPdfText(`Temps de travail effectif net : ${synth.dureeNetteSeule} (${synth.dureeDecimale.toFixed(2)} h)`), 15, y + 5.5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.text(cleanPdfText(`Entree : ${synth.heureEntree}  |  Pause : ${synth.pauseStr}  |  Sortie : ${synth.heureSortie}`), 15, y + 11);
    y += 18;
  }

  // En-tête tableau
  const drawTableHeader = () => {
    doc.setFillColor(30, 41, 59);
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.rect(12, y, 186, 7, 'F');
    doc.text('Date / Heure', 14, y + 4.8);
    doc.text('Action', 48, y + 4.8);
    doc.text('Detail factuel', 88, y + 4.8);
    doc.text('Sceau SHA-256', 166, y + 4.8);
    y += 7;
  };
  drawTableHeader();

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  const photoNames = [];
  const seenPhotoNames = new Set();

  for (let i = 0; i < filtered.length; i++) {
    const ev = filtered[i];
    if (y > 274) {
      doc.addPage();
      drawHeader(doc, 'DOSSIER DE PREUVE - RELEVE DE POINTAGE CERTIFIE', 'Suite chronologique scellee SHA-256');
      y = 33;
      drawTableHeader();
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.2);
    }
    if (i % 2 === 1) {
      doc.setFillColor(248, 250, 252);
      doc.rect(12, y, 186, 5.5, 'F');
    }
    doc.setDrawColor(226, 232, 240);
    doc.rect(12, y, 186, 5.5, 'S');
    doc.setTextColor(15, 23, 42);
    doc.text(cleanPdfText(ev.dateHeure).slice(0, 19), 13.5, y + 3.8);
    doc.text(cleanPdfText(ev.action).slice(0, 24), 48, y + 3.8);
    doc.text(cleanPdfText(ev.detail).slice(0, 62), 88, y + 3.8);
    doc.setFont('courier', 'normal');
    doc.text(ev.hash ? `${ev.hash.slice(0, 14)}...` : 'N/A', 166, y + 3.8);
    doc.setFont('helvetica', 'normal');
    y += 5.5;

    if (ev.photoName && !seenPhotoNames.has(ev.photoName)) {
      seenPhotoNames.add(ev.photoName);
      photoNames.push({ name: ev.photoName, dateHeure: ev.dateHeure, action: ev.action, hash: ev.hash });
    }
  }

  // --- ANNEXE GÉOGRAPHIQUE & GEOFENCING (CARTE-BILAN AUTOMATIQUE + 3 CARTES CLÉS + RELEVÉS GPS) ---
  const pointsGps = includeGeoMap ? extrairePointsGps(filtered, settings) : [];
  if (includeGeoMap && pointsGps.length > 0) {
    const nbSurSite = pointsGps.filter((p) => p.surSite).length;
    const siteLat = Number(settings?.gpsLat) || 48.9065;
    const siteLon = Number(settings?.gpsLon) || 2.4864;

    doc.addPage();
    drawHeader(
      doc,
      'ANNEXE GEOGRAPHIQUE & GEOFENCING CERTIFIE',
      `Carte-bilan automatique, zone de geolocalisation (${rayon}m) et points cles GPS`,
      [41, 128, 185]
    );
    y = 33;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.2);
    doc.setTextColor(71, 85, 105);
    const introGeo = cleanPdfText(
      `Zone officielle : ${entNom} (Lat ${siteLat.toFixed(5)}, Lon ${siteLon.toFixed(5)} - rayon ${rayon} m). ` +
      `${nbSurSite}/${pointsGps.length} releve(s) GPS certifies dans le perimetre. ` +
      `Carte-bilan chronologique generee automatiquement avec empreinte SHA-256 et 3 points cartographiques cles.`
    );
    const introLines = doc.splitTextToSize(introGeo, 180);
    doc.text(introLines, 15, y);
    y += introLines.length * 4 + 3;

    // 1. Carte-bilan journalière / globale pleine largeur (1280x860 -> 174x116.9 mm)
    let carteBilan = null;
    try {
      carteBilan = await genererCarteBilanGps(pointsGps, {
        dateCible,
        synthese: synth,
        settings
      });
    } catch {
      carteBilan = null;
    }

    if (carteBilan?.dataUrl) {
      const cbX = 15;
      const cbW = 180;
      const cbImgW = 174;
      const cbImgH = cbImgW * (860 / 1280); // ~116.9 mm
      const cbCardH = cbImgH + 20;

      if (y + cbCardH > 276) {
        doc.addPage();
        drawHeader(doc, 'ANNEXE GEOGRAPHIQUE & GEOFENCING CERTIFIE', 'Carte-bilan automatique GPS', [41, 128, 185]);
        y = 33;
      }

      doc.setFillColor(245, 248, 252);
      doc.setDrawColor(41, 128, 185);
      doc.rect(cbX, y, cbW, cbCardH, 'FD');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.setTextColor(27, 42, 74);
      const cbTitle = dateCible
        ? `CARTE-BILAN & TIMELINE GPS AUTOMATIQUE (${dateCible})  |  ${carteBilan.surSiteCount}/${carteBilan.pointsCount} releves sur site`
        : `CARTE-BILAN GLOBALE & ZONE DE GEOLOCALISATION  |  ${carteBilan.surSiteCount}/${carteBilan.pointsCount} releves sur site`;
      doc.text(cleanPdfText(cbTitle), cbX + 3, y + 5);

      doc.addImage(carteBilan.dataUrl, 'PNG', cbX + 3, y + 7.5, cbImgW, cbImgH, undefined, 'FAST');

      const yMeta = y + 7.5 + cbImgH + 4.2;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7);
      doc.setTextColor(52, 73, 94);
      doc.text('Sceau PNG SHA-256 :', cbX + 3, yMeta);
      doc.setFont('courier', 'bold');
      doc.setFontSize(6.6);
      doc.setTextColor(41, 128, 185);
      doc.text(String(carteBilan.pngSha256 || 'N/A'), cbX + 31, yMeta);

      doc.setFont('helvetica', 'italic');
      doc.setFontSize(6.8);
      doc.setTextColor(100, 110, 120);
      doc.text(
        cleanPdfText(`Archive : ${carteBilan.filename}  |  Empreinte source GPS : ${String(carteBilan.sourceHash || '').slice(0, 24)}...`),
        cbX + 3,
        yMeta + 4.2
      );

      y += cbCardH + 6;
    }

    // 2. Les 3 cartes clés (Ouverture, Césure, Fermeture)
    const cibles3 = selectionner3GpsCibles(pointsGps, synth);
    const colW = 85;
    const colXs = [15, 110];
    const cardH = 74;

    for (let rowStart = 0; rowStart < cibles3.length; rowStart += 2) {
      const batch = cibles3.slice(rowStart, rowStart + 2);
      if (y + cardH > 276) {
        doc.addPage();
        drawHeader(doc, 'ANNEXE GEOGRAPHIQUE & GEOFENCING CERTIFIE', 'Points cartographiques cles (Ouverture, Cesure, Fermeture)', [41, 128, 185]);
        y = 33;
      }

      for (let colIdx = 0; colIdx < batch.length; colIdx++) {
        const { label: labelCible, point: pt } = batch[colIdx];
        const cx = colXs[colIdx];

        doc.setFillColor(248, 250, 252);
        doc.setDrawColor(210, 220, 230);
        doc.rect(cx, y, colW, cardH, 'FD');

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8);
        doc.setTextColor(41, 128, 185);
        doc.text(cleanPdfText(`Point cle : ${labelCible}`), cx + 2.5, y + 4.5);

        let miniDataUrl = null;
        try {
          miniDataUrl = await genererMiniCarteGps(pt, settings);
        } catch {
          miniDataUrl = null;
        }

        const imgX = cx + 2;
        const imgY = y + 6.5;
        const imgW = 81;
        const imgH = 46;
        if (miniDataUrl) {
          doc.addImage(miniDataUrl, 'PNG', imgX, imgY, imgW, imgH, undefined, 'FAST');
        } else {
          doc.setFillColor(239, 244, 250);
          doc.rect(imgX, imgY, imgW, imgH, 'F');
          doc.setFont('helvetica', 'italic');
          doc.setFontSize(7.5);
          doc.setTextColor(127, 140, 141);
          doc.text('Apercu carte indisponible', imgX + imgW / 2, imgY + 23, { align: 'center' });
        }

        const yTxt = imgY + imgH + 4.5;
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7.5);
        doc.setTextColor(44, 62, 80);
        doc.text(cleanPdfText(`Horodatage : ${pt.dateHeure}`), cx + 2.5, yTxt);

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.8);
        doc.setTextColor(71, 85, 105);
        doc.text(cleanPdfText(`Action : ${pt.label}`).slice(0, 44), cx + 2.5, yTxt + 4.2);

        doc.setFont('courier', 'normal');
        doc.setFontSize(6.6);
        doc.text(`Lat ${pt.lat.toFixed(5)}, Lon ${pt.lon.toFixed(5)}`, cx + 2.5, yTxt + 8.4);

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7);
        if (pt.surSite) {
          doc.setTextColor(22, 163, 74);
        } else {
          doc.setTextColor(220, 38, 38);
        }
        doc.text(
          cleanPdfText(`Distance site : ${Math.round(pt.distM)} m - ${pt.surSite ? 'SUR SITE VALIDE' : 'HORS ZONE'}`),
          cx + 2.5,
          yTxt + 12.6
        );
      }

      y += cardH + 5;
    }

    // 3. Tableau récapitulatif complet de tous les relevés GPS de la sélection
    const drawGeoTableHeader = () => {
      doc.setFillColor(27, 42, 74);
      doc.setTextColor(255, 255, 255);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.rect(15, y, 180, 6.5, 'F');
      doc.text('Horodatage', 17, y + 4.4);
      doc.text('Evenement', 50, y + 4.4);
      doc.text('Coordonnees WGS84', 96, y + 4.4);
      doc.text('Distance', 146, y + 4.4);
      doc.text('Zone', 168, y + 4.4);
      y += 6.5;
    };

    if (y > 248) {
      doc.addPage();
      drawHeader(doc, 'ANNEXE GEOGRAPHIQUE & GEOFENCING CERTIFIE', 'Releve integral des positions GPS certifiees', [41, 128, 185]);
      y = 33;
    } else {
      y += 2;
    }

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(27, 42, 74);
    doc.text(cleanPdfText(`RELEVE INTEGRAL DES POSITIONS GPS (${pointsGps.length} point(s) certifies)`), 15, y);
    y += 4;
    drawGeoTableHeader();

    for (let i = 0; i < pointsGps.length; i++) {
      const pt = pointsGps[i];
      if (y > 276) {
        doc.addPage();
        drawHeader(doc, 'ANNEXE GEOGRAPHIQUE & GEOFENCING CERTIFIE', 'Suite du releve integral des positions GPS', [41, 128, 185]);
        y = 33;
        drawGeoTableHeader();
      }
      if (i % 2 === 1) {
        doc.setFillColor(248, 250, 252);
        doc.rect(15, y, 180, 5.2, 'F');
      }
      doc.setDrawColor(226, 232, 240);
      doc.rect(15, y, 180, 5.2, 'S');
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7);
      doc.setTextColor(15, 23, 42);
      doc.text(cleanPdfText(pt.dateHeure).slice(0, 19), 17, y + 3.6);
      doc.text(cleanPdfText(pt.label).slice(0, 24), 50, y + 3.6);
      doc.setFont('courier', 'normal');
      doc.text(`${pt.lat.toFixed(5)}, ${pt.lon.toFixed(5)}`, 96, y + 3.6);
      doc.setFont('helvetica', 'normal');
      doc.text(`${Math.round(pt.distM)} m`, 146, y + 3.6);
      doc.setFont('helvetica', 'bold');
      if (pt.surSite) {
        doc.setTextColor(22, 163, 74);
        doc.text('SUR SITE', 168, y + 3.6);
      } else {
        doc.setTextColor(220, 38, 38);
        doc.text('HORS ZONE', 168, y + 3.6);
      }
      y += 5.2;
    }
  }

  // Annexe photos (pour rapport journalier ou jusqu'à 20 clichés en mode global mobile)
  if (includePhotos && photoNames.length > 0) {
    const limitPhotos = dateCible ? photoNames : photoNames.slice(0, 20);
    let addedPage = false;
    for (const p of limitPhotos) {
      const { record: rec } = await recupererPhotoDepuisDriveSiAbsente(p.name, p.hash, p.dateHeure);
      if (!rec?.blob) continue;
      if (isPdfFilename(p.name) || rec.blob.type === 'application/pdf') {
        if (!addedPage || y > 245) {
          doc.addPage();
          drawHeader(doc, 'ANNEXE DES PREUVES & PIECES JOINTES SCELLEES', 'Cliches et documents originaux conserves avec sceau SHA-256');
          y = 34;
          addedPage = true;
        }
        doc.setFillColor(254, 242, 242);
        doc.setDrawColor(248, 113, 113);
        doc.rect(15, y, 180, 22, 'FD');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8.5);
        doc.setTextColor(153, 27, 27);
        doc.text(cleanPdfText(`PIECE JOINTE PDF SCELLEE : ${p.name}`), 18, y + 6.5);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        doc.setTextColor(30, 41, 59);
        doc.text(cleanPdfText(`${p.dateHeure} | ${p.action} | Incluse dans Pieces_Jointes_PDF_SMS/`), 18, y + 12.5);
        doc.setFont('courier', 'normal');
        doc.setFontSize(7);
        doc.text(`SHA-256 : ${p.hash || rec.hash || 'N/A'}`, 18, y + 18);
        y += 26;
        continue;
      }
      if (!addedPage || y > 180) {
        doc.addPage();
        drawHeader(doc, 'ANNEXE DES PREUVES & PIECES JOINTES SCELLEES', 'Cliches originaux conserves localement avec sceau SHA-256');
        y = 34;
        addedPage = true;
      }
      try {
        const b64 = await blobToBase64(rec.blob);
        const isPng = rec.blob.type === 'image/png' || /\.png$/i.test(p.name);
        const dataUrl = `data:${rec.blob.type || (isPng ? 'image/png' : 'image/jpeg')};base64,${b64}`;
        doc.setFillColor(248, 250, 252);
        doc.setDrawColor(203, 213, 225);
        doc.rect(15, y, 180, 92, 'FD');
        // Respect strict du ratio portrait / paysage sans déformation
        let drawW = 120;
        let drawH = 72;
        try {
          const props = doc.getImageProperties(dataUrl);
          if (props?.width > 0 && props?.height > 0) {
            const ratio = props.width / props.height;
            if (ratio >= 120 / 72) {
              drawW = 120;
              drawH = 120 / ratio;
            } else {
              drawH = 72;
              drawW = 72 * ratio;
            }
          }
        } catch {
          // Garder dimensions par défaut si propriétés non lisibles
        }
        const drawX = 15 + (180 - drawW) / 2;
        const drawY = y + 3 + (72 - drawH) / 2;
        doc.addImage(dataUrl, isPng ? 'PNG' : 'JPEG', drawX, drawY, drawW, drawH, undefined, 'MEDIUM');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8);
        doc.setTextColor(15, 23, 42);
        doc.text(cleanPdfText(`${p.dateHeure} | ${p.action} | ${p.name}`), 18, y + 81);
        doc.setFont('courier', 'normal');
        doc.setFontSize(7);
        doc.text(`SHA-256 : ${p.hash || rec.hash || 'N/A'}`, 18, y + 87);
        y += 96;
      } catch {
        // Ignorer image non décodable
      }
    }
  }

  drawFooters(doc, hashGlobal, settings);
  return doc.output('blob');
}

/**
 * 2. Génère le Bordereau Chiffré PDF (Pièce n° 4).
 */
export async function buildChiffragePdfBlob(events, params, settings = null) {
  const { hashGlobal } = await genererCertificatScellement(events);
  const bilan = auditerEtChiffrerCreances(events, params);
  const salNom = settings?.salarieNom || SALARIE_NOM;
  const entNom = settings?.entrepriseNom || ENTREPRISE_NOM;
  const cphTitre = (settings?.tribunalCph || "CONSEIL DE PRUD'HOMMES DE BOBIGNY").toUpperCase();
  const doc = new jsPDF({ orientation: 'p', unit: 'mm', format: 'a4' });

  drawHeader(
    doc,
    `${cphTitre} - PIECE N 4`,
    'Bordereau detaille des creances salariales & indemnitaires (Art. L. 3245-1)',
    [217, 119, 6]
  );

  let y = 34;
  const coordParts = [settings?.salarieAdresse, settings?.salarieTelephone, settings?.salarieEmail].filter(Boolean);
  const boxH = coordParts.length > 0 ? 27 : 22;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.rect(12, y, 186, boxH, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(15, 23, 42);
  doc.text(cleanPdfText(`DEMANDEUR : ${salNom}`), 15, y + 6);
  doc.text(cleanPdfText(`DEFENDEUR : ${entNom}`), 108, y + 6);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.text(cleanPdfText(`Periode : ${bilan.arrieres.libellePeriode}`), 15, y + 12);
  doc.text(
    cleanPdfText(`Base : ${bilan.parametres.salaireMensuelBrut.toFixed(2)} EUR/mois (${bilan.parametres.tauxHoraireBase.toFixed(2)} EUR/h) | Contrat : ${bilan.parametres.typeContrat} ${bilan.parametres.heuresContratHebdo}h / ${bilan.parametres.joursTravailContrat}j`),
    15,
    y + 18
  );
  if (coordParts.length > 0) {
    doc.setFontSize(7.2);
    doc.text(cleanPdfText(`Coordonnees demandeur : ${coordParts.join(' | ')}`), 15, y + 23.5);
  }
  y += boxH + 5;

  // Encadré Total
  doc.setFillColor(254, 252, 232);
  doc.setDrawColor(217, 119, 6);
  doc.rect(12, y, 186, 18, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(180, 83, 9);
  doc.text('TOTAL GENERAL DES PRETENTIONS PECUNIAIRES (CPH)', 105, y + 5.5, { align: 'center' });
  doc.setFontSize(15);
  doc.setTextColor(15, 23, 42);
  doc.text(`${bilan.totaux.totalGlobal.toLocaleString('fr-FR', { minimumFractionDigits: 2 })} EUR`, 105, y + 14, { align: 'center' });
  y += 23;

  // Tableau des 7 postes
  doc.setFillColor(30, 41, 59);
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.rect(12, y, 186, 7, 'F');
  doc.text('N', 15, y + 4.8);
  doc.text('Chef de Demande & Fondement', 24, y + 4.8);
  doc.text('Assiette', 122, y + 4.8);
  doc.text('Montant', 194, y + 4.8, { align: 'right' });
  y += 7;

  for (const p of bilan.postes) {
    doc.setDrawColor(226, 232, 240);
    doc.rect(12, y, 186, 10, 'S');
    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.text(String(p.num), 15, y + 6);
    doc.text(cleanPdfText(p.titre), 24, y + 4.5);
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(6.8);
    doc.setTextColor(100, 116, 139);
    doc.text(cleanPdfText(p.fondement), 24, y + 8.5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(51, 65, 85);
    doc.text(cleanPdfText(p.assiette), 122, y + 6);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.2);
    doc.setTextColor(15, 23, 42);
    doc.text(`${p.montant.toLocaleString('fr-FR', { minimumFractionDigits: 2 })} EUR`, 194, y + 6, { align: 'right' });
    y += 10;
  }

  y += 5;
  const inf = bilan.infractionsCodeTravail;
  if (inf) {
    doc.setFillColor(255, 251, 235);
    doc.setDrawColor(245, 158, 11);
    doc.rect(12, y, 186, 22, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.8);
    doc.setTextColor(180, 83, 9);
    doc.text('INFRACTIONS COMPLEMENTAIRES DETECTEES (MOBILISABLES PAR L\'AVOCAT) :', 15, y + 5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.3);
    doc.setTextColor(30, 41, 59);
    doc.text(
      cleanPdfText(`- Depassement > 10h/jour (L.3121-18) : ${inf.depassement10hJour.nbJours} jour(s) (max ${inf.depassement10hJour.maxHeures.toFixed(2)}h)  |  Repos < 11h (L.3131-1) : ${inf.violationRepos11h.nbCas} cas  |  Dimanches : ${inf.dimanchesTravailles.nbDimanches}`),
      15,
      y + 11.5
    );
    doc.text(
      cleanPdfText(`- Contingent 220h/an & COR (L.3121-30) : ${inf.contingent220hCor.corHeures50.toFixed(1)}h de COR (50%, <=20 sal.) = +${inf.contingent220hCor.corMontant50AvecCp.toLocaleString('fr-FR', { minimumFractionDigits: 2 })} EUR (CP inclus)`),
      15,
      y + 17.5
    );
    y += 26;
  }

  doc.setFillColor(240, 253, 244);
  doc.setDrawColor(134, 239, 172);
  doc.rect(12, y, 186, 13, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(22, 101, 52);
  doc.text('GARANTIE D\'INALTERABILITE SHA-256 (pointage.csv) :', 15, y + 5);
  doc.setFont('courier', 'normal');
  doc.setTextColor(15, 23, 42);
  doc.text(hashGlobal, 15, y + 10);

  drawFooters(doc, hashGlobal, settings);
  return doc.output('blob');
}

/**
 * 3. Génère le PDF Synthèse Top 3 Preuves Hebdomadaires.
 */
export async function buildTop3PdfBlob(events, joursReposHebdo = [0], settings = null) {
  const photoNames = await getPhotoNamesSet();
  const audit = evaluerRobustesseEtAgenda(events, photoNames, joursReposHebdo);
  const { hashGlobal } = await genererCertificatScellement(events);
  const doc = new jsPDF({ orientation: 'p', unit: 'mm', format: 'a4' });

  drawHeader(
    doc,
    'SELECTION AUTOMATISEE - TOP 3 PREUVES PAR SEMAINE (CPH)',
    'Scoring forensique /100 pts (Photos SHA-256, GPS <200m, Sequence, Amplitude)',
    [16, 185, 129]
  );

  let y = 34;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text(
    cleanPdfText(`${audit.resume.totalTop3} journees d'elite sur ${audit.resume.totalSemaines} semaines | Score moyen : ${audit.resume.scoreGlobalMoyen}/100`),
    12,
    y
  );
  y += 7;

  const semaines = Object.values(audit.semainesIso).sort((a, b) => a.key.localeCompare(b.key));
  for (const sem of semaines) {
    if (y > 250) {
      doc.addPage();
      drawHeader(doc, 'SELECTION AUTOMATISEE - TOP 3 PREUVES PAR SEMAINE', 'Suite', [16, 185, 129]);
      y = 34;
    }
    doc.setFillColor(30, 41, 59);
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.rect(12, y, 186, 6, 'F');
    doc.text(
      cleanPdfText(`${sem.label} | Total : ${sem.totalHeures.toFixed(2)}h (HS +25%: ${sem.heuresSup25.toFixed(2)}h | HS +50%: ${sem.heuresSup50.toFixed(2)}h)`),
      15,
      y + 4.2
    );
    y += 6;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    for (const j of sem.top3Jours) {
      doc.setDrawColor(226, 232, 240);
      doc.rect(12, y, 186, 5.8, 'S');
      doc.setTextColor(15, 23, 42);
      doc.text(`#${j.rangTop3} (${j.grade})`, 14, y + 4);
      doc.text(cleanPdfText(`${j.date} (${j.jourCourt})`), 34, y + 4);
      doc.text(`${j.heureEntree.slice(0, 5)} -> ${j.heureSortie.slice(0, 5)}`, 68, y + 4);
      doc.text(`${j.dureeDecimale.toFixed(2)} h`, 102, y + 4);
      doc.text(`${j.nbPhotos} Ph / ${j.nbGps} GPS`, 122, y + 4);
      doc.setTextColor(22, 101, 52);
      doc.text(`${j.scoreRobustesse}/100`, 152, y + 4);
      doc.setFont('courier', 'normal');
      doc.setTextColor(71, 85, 105);
      doc.text(j.hashPrincipal ? `${j.hashPrincipal.slice(0, 14)}...` : 'Scelle', 168, y + 4);
      doc.setFont('helvetica', 'normal');
      y += 5.8;
    }
    y += 3;
  }

  drawFooters(doc, hashGlobal, settings);
  return doc.output('blob');
}

/**
 * 4. Construit et partage le Kit Avocat complet (.ZIP) avec MANIFESTE_SHA256_COMPLET.sha256.
 */
export async function exporterKitAvocatZip(events, settings, onProgress = () => {}) {
  const zip = new JSZip();
  onProgress('Scellement SHA-256 du registre...');
  const { csvContent, sha256FileContent, certificat } = await genererCertificatScellement(events);
  const photoNames = await getPhotoNamesSet();
  const audit = evaluerRobustesseEtAgenda(events, photoNames, settings.joursReposHebdo);

  zip.file('pointage.csv', csvContent);
  zip.file('Piece_3_scellement_global.sha256', sha256FileContent);
  zip.file('Piece_3_certificat_scellement.json', JSON.stringify(certificat, null, 2));
  zip.file('profil_utilisateur.json', JSON.stringify(extractPublicProfileFromSettings(settings), null, 2));

  // Récapitulatif Excel UTF-8 BOM
  const recapLines = ['Date;Heure Entree;Heure Sortie;Temps de Pause;Duree Totale (heures)'];
  let totalH = 0;
  for (const j of Object.values(audit.joursEvalues).sort((a, b) => a.date.localeCompare(b.date))) {
    if (j.isClosed) totalH += j.dureeDecimale;
    recapLines.push(`${j.date};${j.heureEntree};${j.heureSortie};${j.pauseStr};${j.dureeDecimale.toFixed(2)}`);
  }
  recapLines.push(`TOTAL;;;;${totalH.toFixed(2)}`);
  zip.file('Recapitulatif_Heures.csv', '\uFEFF' + recapLines.join('\n') + '\n');

  onProgress('Génération des pièces PDF (Pointages, Chiffrage, Top 3)...');
  const pdfGlobal = await buildRapportPointagePdfBlob(events, { includePhotos: false, settings });
  zip.file('Piece_1_Rapport_Prudhommes_Global.pdf', pdfGlobal);

  const pdfChiffrage = await buildChiffragePdfBlob(events, {
    tauxHoraireBrut: settings.tauxHoraireBrut,
    salaireMensuelBrut: settings.salaireMensuelBrut,
    anneesArrieres: settings.anneesArrieres,
    heuresContratHebdo: settings.heuresContratHebdo,
    joursTravailContrat: settings.joursTravailContrat,
    joursReposHebdo: settings.joursReposHebdo,
    typeContrat: settings.typeContrat
  }, settings);
  zip.file('Piece_4_Bordereau_Chiffrage_Creances.pdf', pdfChiffrage);

  const pdfTop3 = await buildTop3PdfBlob(events, settings.joursReposHebdo, settings);
  zip.file('Piece_5_Synthese_Top3_Preuves_Hebdo.pdf', pdfTop3);

  // Inclusion des pièces jointes PDF / captures SMS & incidents (chargement Blob 1 par 1 pour économiser la RAM)
  const allAttachments = await getAllPhotosMeta();
  const incidentAttachmentNames = new Set(
    events
      .filter((e) => /INCIDENT|OBSERVATION|PI[ÈE]CE JOINTE/i.test(e.action || '') && e.photoName)
      .map((e) => e.photoName)
  );
  for (const att of allAttachments) {
    if (!att?.hasBlob || !att?.name) continue;
    if (isPdfFilename(att.name) || att.name.startsWith('piece_jointe_') || incidentAttachmentNames.has(att.name)) {
      const fullRec = await getPhoto(att.name);
      if (fullRec?.blob) {
        zip.file(`Pieces_Jointes_PDF_SMS/${att.name}`, fullRec.blob);
      }
    }
  }

  // Manifeste SHA-256 intégral de l'archive
  onProgress('Calcul du manifeste SHA-256 de l’archive...');
  const manifestLines = [];
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const bytes = await entry.async('uint8array');
    const h = await sha256Bytes(bytes);
    manifestLines.push(`${h}  ${name}`);
  }
  zip.file('MANIFESTE_SHA256_COMPLET.sha256', manifestLines.join('\n') + '\n');

  onProgress('Compression de l’archive ZIP...');
  const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const filename = `Dossier_Prudhommes_${nowParisISO().slice(0, 10)}.zip`;
  await partagerOuTelechargerBlob(zipBlob, filename, 'application/zip');
  return filename;
}

export async function exporterPdfDirect(blob, filename) {
  return partagerOuTelechargerBlob(blob, filename, 'application/pdf');
}
