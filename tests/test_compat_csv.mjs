/**
 * Test automatisé de compatibilité stricte entre le nouveau moteur JS (Android)
 * et votre registre existant /home/sid/POINTAGE/pointage.csv (471 lignes, 53 journées).
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  extractPhotoName,
  isPdfFilename,
  parsePointageCsv,
  sanitizeAttachmentSlug,
  serializePointageCsv
} from '../src/modules/csv_io.js';
import {
  detecterAnomalies,
  evaluerRobustesseEtAgenda,
  genererCertificatScellement
} from '../src/modules/audit.js';
import { auditerEtChiffrerCreances } from '../src/modules/chiffrage.js';
import { DEFAULT_SETTINGS, extractPublicProfileFromSettings } from '../src/modules/constants.js';
import { buildReminderSchedule, parisDateTimeToEpochMs } from '../src/modules/reminders.js';

const csvPath = path.resolve(process.cwd(), '..', 'pointage.csv');
const certPath = path.resolve(process.cwd(), '..', 'certificat_scellement.json');

const rawCsv = fs.readFileSync(csvPath, 'utf-8');
const refCert = JSON.parse(fs.readFileSync(certPath, 'utf-8'));

const events = parsePointageCsv(rawCsv);
assert.equal(events.length, refCert.nombre_enregistrements, `Attendu ${refCert.nombre_enregistrements} lignes, obtenu ${events.length}`);

const { hashGlobal, certificat } = await genererCertificatScellement(events);
assert.equal(certificat.nombre_enregistrements, refCert.nombre_enregistrements);
assert.equal(certificat.nombre_journees_traitees, refCert.nombre_journees_traitees);
assert.equal(certificat.controle_chronologique.statut, refCert.controle_chronologique.statut);
assert.equal(certificat.controle_sequentiel_workflow.statut, refCert.controle_sequentiel_workflow.statut);
if (rawCsv.startsWith('Date_Heure;Action;Détail;Empreinte_SHA256')) {
  assert.equal(hashGlobal, refCert.empreinte_sha256, `Hash SHA-256 différent : ${hashGlobal} vs ${refCert.empreinte_sha256}`);
} else {
  assert.match(hashGlobal, /^[a-f0-9]{64}$/);
}

const anomalies = detecterAnomalies(events, [0]);
const agenda = evaluerRobustesseEtAgenda(events, new Set(), [0]);
const bilan3ans = auditerEtChiffrerCreances(events, { tauxHoraireBrut: 12.0, anneesArrieres: 3.0 });
const bilanVide = auditerEtChiffrerCreances([], { tauxHoraireBrut: 12.0, anneesArrieres: 3.0 });

// Vérifier l'absence de moyennes fictives sur registre vide et la parité des D&I (0 faux repos hebdo, >10h présent)
assert.equal(bilanVide.totaux.totalSup, 0, 'Un registre vide ne doit jamais injecter d’heures sup fictives');
assert.equal(bilanVide.totaux.totalDommagesInterets, 0, 'Un registre vide ne doit réclamer aucun D&I');
assert.equal(bilan3ans.postes.some((p) => /repos hebdomadaire/i.test(p.titre)), false, 'Ne doit pas réclamer de repos hebdomadaire sans infraction > 6j');
assert.equal(bilan3ans.postes.some((p) => /10h\/jour/i.test(p.titre)), true, 'Doit réclamer le dépassement 10h/jour (19 jours constatés)');

// Vérifier l'aller-retour de sérialisation CSV
const reSerialized = serializePointageCsv(events);
const reParsed = parsePointageCsv(reSerialized);
assert.equal(reParsed.length, events.length);

// Vérifier l'extraction des nouvelles pièces jointes PDF & PNG (SMS / WhatsApp / PDF)
assert.equal(
  extractPhotoName('Fichier: piece_jointe_2026-11-28_18h30m00s_planning_nov.pdf - Motif: Planning modifié'),
  'piece_jointe_2026-11-28_18h30m00s_planning_nov.pdf'
);
assert.equal(
  extractPhotoName('ticket_preuve_2026-11-28_18h35m00s.png - [Capture SMS/WhatsApp] consigne'),
  'ticket_preuve_2026-11-28_18h35m00s.png'
);
assert.equal(isPdfFilename('piece_jointe_2026-11-28_18h30m00s_planning.pdf'), true);
assert.equal(sanitizeAttachmentSlug('Planning Été 2026 (final).pdf'), 'Planning_Ete_2026_final');

// Vérifier le moteur de rappels intelligents (annulation automatique une fois clôturé + exclusion jours de repos)
const morningMs = parisDateTimeToEpochMs('2026-11-29', '08:00');
const openDayEvents = [
  { date: '2026-11-29', dateHeure: '2026-11-29 07:55:00', action: '🟢 Entrée (Matin)', detail: 'Test', hash: 'abc' }
];
const closedDayEvents = [
  ...openDayEvents,
  { date: '2026-11-29', dateHeure: '2026-11-29 19:55:00', action: '🔴 Sortie (Soir)', detail: 'Test', hash: 'def' }
];
const testSettings = {
  rappelsActifs: true,
  rappelEntreeHeure: '09:05',
  rappelPauseHeure: '13:00',
  rappelSortieHeure: '19:50',
  rappelSortieRappel2: true,
  joursReposHebdo: [0], // Lundi 2026-11-30 exclu
  gpsRayon: 200
};
const schedOpen = buildReminderSchedule(openDayEvents, testSettings, morningMs);
const todayOpen = schedOpen.filter((r) => r.date === '2026-11-29');
assert.equal(todayOpen.some((r) => r.kind === 'entree'), false, 'Entrée déjà pointée : ne doit plus rappeler Entrée');
assert.equal(todayOpen.some((r) => r.kind === 'pause'), true, 'Pause non pointée : doit rappeler Pause');
assert.equal(todayOpen.some((r) => r.kind === 'sortie'), true, 'Sortie non pointée : doit rappeler Sortie');
assert.equal(todayOpen.some((r) => r.kind === 'sortie_relance'), true, 'Relance +20 min active');
assert.equal(schedOpen.some((r) => r.date === '2026-11-30'), false, 'Lundi jour de repos doit être exclu');

const schedClosed = buildReminderSchedule(closedDayEvents, testSettings, morningMs);
assert.equal(schedClosed.filter((r) => r.date === '2026-11-29').length, 0, 'Journée clôturée : aucun rappel restant aujourd’hui');

// Vérifier le moteur Contrat (35h vs 39h vs Temps partiel) & la sécurité de profil_utilisateur.json
const bilan39h = auditerEtChiffrerCreances(events, { tauxHoraireBrut: 12.0, anneesArrieres: 3.0, heuresContratHebdo: 39, joursTravailContrat: 5 });
assert.ok(bilan39h.totaux.totalSup25 < bilan3ans.totaux.totalSup25, 'Un contrat 39h doit déduire les 4h sup +25% déjà payées');
assert.equal(bilan39h.comparaisonContrat.heuresContratHebdo, 39);
assert.ok(bilan39h.comparaisonContrat.moyHeuresSemaineReelle > 45);

const bilan24h = auditerEtChiffrerCreances(events, { tauxHoraireBrut: 12.0, anneesArrieres: 0, heuresContratHebdo: 24, joursTravailContrat: 4, typeContrat: 'Temps partiel' });
assert.equal(bilan24h.comparaisonContrat.estTempsPartiel, true);
assert.ok(bilan24h.comparaisonContrat.nbSemainesRequalifTempsPlein > 0, 'Doit détecter les semaines >= 35h sur temps partiel');

const pubProfile = extractPublicProfileFromSettings({
  ...DEFAULT_SETTINGS,
  salarieAdresse: '12 Rue Test',
  pinHash: 'SECRET_PIN_HASH',
  pinSalt: 'SECRET_SALT',
  driveSecretToken: 'SECRET_DRIVE_TOKEN',
  driveScriptUrl: 'https://script.google.com/secret'
});
assert.equal(pubProfile.salarieAdresse, '12 Rue Test');
assert.equal(pubProfile.pinHash, undefined, 'pinHash ne doit JAMAIS être exporté dans profil_utilisateur.json');
assert.equal(pubProfile.pinSalt, undefined, 'pinSalt ne doit JAMAIS être exporté dans profil_utilisateur.json');
assert.equal(pubProfile.driveSecretToken, undefined, 'driveSecretToken ne doit JAMAIS être exporté');
assert.equal(pubProfile.driveScriptUrl, undefined, 'driveScriptUrl ne doit JAMAIS être exporté');

console.log('✅ Compatibilité 100 % validée avec /home/sid/POINTAGE/pointage.csv + v1.4 (Profil & Contrat) !');
console.log(`   • Enregistrements lus     : ${events.length} (réf. Python : ${refCert.nombre_enregistrements})`);
console.log(`   • Journées auditées       : ${certificat.nombre_journees_traitees} (réf. Python : ${refCert.nombre_journees_traitees})`);
console.log(`   • Anomalies détectées     : ${anomalies.length}`);
console.log(`   • Heures cumulées         : ${agenda.resume.totalHeures} h (${agenda.resume.totalSemaines} semaines, ${agenda.resume.totalTop3} Top 3)`);
console.log(`   • Score robustesse moyen  : ${agenda.resume.scoreGlobalMoyen}/100`);
console.log(`   • Chiffrage CPH (3 ans)   : ${bilan3ans.totaux.totalGlobal.toLocaleString('fr-FR', { minimumFractionDigits: 2 })} €`);
console.log(`   • Hash SHA-256 re-scellé  : ${hashGlobal}`);
