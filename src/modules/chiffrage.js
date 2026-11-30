/**
 * Moteur de chiffrage financier des créances prud'homales.
 * Portage exact de chiffrage_prudhommes.py (Art. L. 3245-1, L. 3121-28, L. 3141-24, L. 8223-1, Art. 700 CPC).
 */

import { calculerSyntheseJournee } from './audit.js';
import { getISOWeekInfo, weekdayMondayZero } from './constants.js';
import { parseTimestampMs } from './csv_io.js';

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

export function auditerEtChiffrerCreances(
  events,
  {
    tauxHoraireBrut = 12.0,
    salaireMensuelBrut = null,
    anneesArrieres = 3.0,
    heuresContratHebdo = 35,
    joursTravailContrat = 5,
    joursReposHebdo = [0],
    typeContrat = 'CDI'
  } = {}
) {
  let taux = Number(tauxHoraireBrut) || 12.0;
  const hContrat = Math.max(1, Math.min(48, Number(heuresContratHebdo) || 35));
  const jContrat = Math.max(1, Math.min(7, Number(joursTravailContrat) || 5));
  const reposSet = new Set(Array.isArray(joursReposHebdo) ? joursReposHebdo : [0]);
  const heuresMensuellesContrat = round2((hContrat * 52) / 12);

  let salaire = salaireMensuelBrut ? Number(salaireMensuelBrut) : round2(taux * heuresMensuellesContrat);
  if (salaireMensuelBrut && !tauxHoraireBrut) {
    taux = round2(salaire / (heuresMensuellesContrat || 151.67));
  }
  const taux25 = round2(taux * 1.25);
  const taux50 = round2(taux * 1.50);

  const parDate = new Map();
  for (const ev of events) {
    if (!parDate.has(ev.date)) parDate.set(ev.date, []);
    parDate.get(ev.date).push(ev);
  }

  const semaines = new Map();
  let totalHeuresGlobal = 0;
  const joursDep10h = [];
  const violationsRepos11h = [];
  const dimanchesTravailles = [];
  const joursTravaillesSurRepos = [];
  let prevSortieMs = null;
  let prevSortieDate = null;
  let prevSortieHeure = '';

  for (const [dStr, evs] of [...parDate.entries()].sort()) {
    const synth = calculerSyntheseJournee(evs);
    const hTrav = synth.dureeDecimale || 0;
    const { key, week } = getISOWeekInfo(dStr);
    const wd = weekdayMondayZero(dStr);
    if (hTrav > 10) {
      joursDep10h.push({ date: dStr, heures: round2(hTrav), depassement: round2(hTrav - 10) });
    }
    if (hTrav > 0 && wd === 6) {
      dimanchesTravailles.push({ date: dStr, heures: round2(hTrav) });
    }
    if (hTrav > 0 && reposSet.has(wd)) {
      joursTravaillesSurRepos.push({ date: dStr, heures: round2(hTrav) });
    }

    const entreeMs = /^\d{2}:\d{2}/.test(synth.heureEntree || '') ? parseTimestampMs(`${dStr} ${synth.heureEntree}`) : 0;
    if (prevSortieMs && entreeMs > prevSortieMs) {
      const reposH = (entreeMs - prevSortieMs) / 3600000;
      const dayDiff = Math.round((parseTimestampMs(`${dStr} 12:00:00`) - parseTimestampMs(`${prevSortieDate} 12:00:00`)) / 86400000);
      if (dayDiff === 1 && reposH > 0 && reposH < 11) {
        violationsRepos11h.push({
          dateVeille: prevSortieDate,
          sortieVeille: prevSortieHeure.slice(0, 5),
          dateLendemain: dStr,
          entreeLendemain: synth.heureEntree.slice(0, 5),
          reposHeures: round2(reposH),
          manqueHeures: round2(11 - reposH)
        });
      }
    }
    if (/^\d{2}:\d{2}/.test(synth.heureSortie || '')) {
      prevSortieMs = parseTimestampMs(`${dStr} ${synth.heureSortie}`);
      prevSortieDate = dStr;
      prevSortieHeure = synth.heureSortie;
    } else {
      prevSortieMs = null;
      prevSortieDate = null;
    }
    if (!semaines.has(key)) {
      semaines.set(key, {
        key,
        numSemaine: week,
        totalHeures: 0,
        heuresSup25: 0,
        heuresSup50: 0,
        depassement48h: 0,
        nbJoursTravailles: 0,
        violationReposHebdo: false
      });
    }
    const s = semaines.get(key);
    if (hTrav > 0) s.nbJoursTravailles++;
    s.totalHeures = round2(s.totalHeures + hTrav);
    totalHeuresGlobal = round2(totalHeuresGlobal + hTrav);
  }

  let echantillonSup25 = 0;
  let echantillonSup50 = 0;
  let heuresComplementairesEchantillon = 0;
  const semCompletes25 = [];
  const semCompletes50 = [];
  const semCompletesTotal = [];
  const semainesDep48 = [];
  const semainesViolRepos = [];
  const semainesDepJoursContrat = [];
  const semainesRequalifTempsPlein = [];

  // Heures sup déjà intégrées au contrat (ex: contrat 39h => 4h à +25% déjà payées)
  const dejaPayees25 = hContrat > 35 ? Math.min(hContrat - 35, 8) : 0;
  const dejaPayees50 = hContrat > 43 ? (hContrat - 43) : 0;

  for (const s of semaines.values()) {
    const hTot = s.totalHeures;
    if (hContrat < 35 && hTot > hContrat) {
      heuresComplementairesEchantillon = round2(heuresComplementairesEchantillon + Math.min(hTot, 35) - hContrat);
      if (hTot >= 35) semainesRequalifTempsPlein.push([s.key, hTot]);
    }
    if (hTot > 35) {
      const exc = hTot - 35;
      const brut25 = Math.min(exc, 8);
      const brut50 = Math.max(0, exc - 8);
      s.heuresSup25 = round2(Math.max(0, brut25 - dejaPayees25));
      s.heuresSup50 = round2(Math.max(0, brut50 - dejaPayees50));
    }
    echantillonSup25 += s.heuresSup25;
    echantillonSup50 += s.heuresSup50;

    const seuilSemaineComplete = Math.min(5, jContrat);
    if (s.nbJoursTravailles >= seuilSemaineComplete) {
      semCompletes25.push(s.heuresSup25);
      semCompletes50.push(s.heuresSup50);
      semCompletesTotal.push(hTot);
    }
    if (hTot > 48) {
      s.depassement48h = round2(hTot - 48);
      semainesDep48.push([s.key, hTot]);
    }
    if (s.nbJoursTravailles > 6) {
      s.violationReposHebdo = true;
      semainesViolRepos.push(s.key);
    }
    if (s.nbJoursTravailles > jContrat) {
      semainesDepJoursContrat.push([s.key, s.nbJoursTravailles]);
    }
  }

  const moyHeuresSemaineReelle = semCompletesTotal.length
    ? round2(semCompletesTotal.reduce((a, b) => a + b, 0) / semCompletesTotal.length)
    : 0;
  const ecartHeuresSemaine = round2(Math.max(0, moyHeuresSemaineReelle - hContrat));

  // Contrôle strict des séquences de jours consécutifs travaillés (> 6 jours = Art. L. 3132-1),
  // y compris à cheval sur deux semaines ISO
  const workedDaysSorted = [...parDate.entries()]
    .map(([dStr, evs]) => ({ dStr, h: calculerSyntheseJournee(evs).dureeDecimale || 0 }))
    .filter((x) => x.h > 0)
    .map((x) => x.dStr)
    .sort();
  const sequencesPlus6Jours = [];
  if (workedDaysSorted.length > 0) {
    let startD = workedDaysSorted[0];
    let prevD = workedDaysSorted[0];
    let streak = 1;
    for (let i = 1; i < workedDaysSorted.length; i++) {
      const curD = workedDaysSorted[i];
      const diffDays = Math.round(
        (parseTimestampMs(`${curD} 12:00:00`) - parseTimestampMs(`${prevD} 12:00:00`)) / 86400000
      );
      if (diffDays === 1) {
        streak++;
      } else {
        if (streak > 6) sequencesPlus6Jours.push([startD, prevD, streak]);
        startD = curD;
        streak = 1;
      }
      prevD = curD;
    }
    if (streak > 6) sequencesPlus6Jours.push([startD, prevD, streak]);
  }
  const aViolationReposHebdo = semainesViolRepos.length > 0 || sequencesPlus6Jours.length > 0;

  // Aucune valeur fictive codée en dur s'il y a 0 semaine complète
  const moySup25 = semCompletes25.length
    ? semCompletes25.reduce((a, b) => a + b, 0) / semCompletes25.length
    : 0;
  const moySup50 = semCompletes50.length
    ? semCompletes50.reduce((a, b) => a + b, 0) / semCompletes50.length
    : 0;

  const estProjection = anneesArrieres > 0;
  const nbSemaines = estProjection ? Math.round(anneesArrieres * 47) : semaines.size;
  const totalSup25 = round2(estProjection ? nbSemaines * moySup25 : echantillonSup25);
  const totalSup50 = round2(estProjection ? nbSemaines * moySup50 : echantillonSup50);
  const totalSup = round2(totalSup25 + totalSup50);

  const montantSup25 = round2(totalSup25 * taux25);
  const montantSup50 = round2(totalSup50 * taux50);
  const totalRappelHS = round2(montantSup25 + montantSup50);
  const cpAfferents = round2(totalRappelHS * 0.10);
  const travailDissimule = round2(salaire * 6);

  // Dommages & intérêts STRICTEMENT conditionnés aux infractions réellement constatées
  let di48h = 0;
  let di10h = 0;
  let diRepos = 0;
  let art700 = 2500;
  if (estProjection) {
    const coef = Math.max(1, anneesArrieres);
    di48h = semainesDep48.length ? round2(2000 + (coef - 1) * 2000) : 0;
    di10h = joursDep10h.length ? round2(1500 + (coef - 1) * 1000) : 0;
    diRepos = aViolationReposHebdo ? round2(1500 + (coef - 1) * 1000) : 0;
    art700 = round2(2500 + (coef - 1) * 500);
  } else {
    di48h = semainesDep48.length ? 2000 : 0;
    di10h = joursDep10h.length ? 1500 : 0;
    diRepos = aViolationReposHebdo ? 1500 : 0;
    art700 = 2500;
  }

  const totalRappelsEtCp = round2(totalRappelHS + cpAfferents);
  const totalDommagesInterets = round2(di48h + di10h + diRepos);
  const totalGlobal = round2(totalRappelsEtCp + travailDissimule + totalDommagesInterets + art700);

  // Infractions Code du Travail & Contrepartie Obligatoire en Repos (COR > 220h/an)
  const hsAnnuellesEstimees = round2((moySup25 + moySup50) * 47);
  const depassementContingentAn = round2(Math.max(0, hsAnnuellesEstimees - 220));
  const corHeures50 = estProjection
    ? round2(depassementContingentAn * 0.50 * anneesArrieres)
    : round2(Math.max(0, (echantillonSup25 + echantillonSup50) - 220) * 0.50);
  const corMontant50 = round2(corHeures50 * taux * 1.10);
  const corMontant100 = round2(corMontant50 * 2);

  return {
    parametres: {
      tauxHoraireBase: taux,
      salaireMensuelBrut: salaire,
      tauxSup25: taux25,
      tauxSup50: taux50,
      typeContrat,
      heuresContratHebdo: hContrat,
      joursTravailContrat: jContrat
    },
    comparaisonContrat: {
      typeContrat,
      heuresContratHebdo: hContrat,
      joursTravailContrat: jContrat,
      moyHeuresSemaineReelle,
      ecartHeuresSemaine,
      nbSemainesDepJoursContrat: semainesDepJoursContrat.length,
      nbJoursTravaillesSurRepos: joursTravaillesSurRepos.length,
      joursTravaillesSurRepos,
      estTempsPartiel: hContrat < 35,
      nbSemainesRequalifTempsPlein: semainesRequalifTempsPlein.length,
      heuresComplementairesEchantillon
    },
    infractionsCodeTravail: {
      depassement10hJour: {
        nbJours: joursDep10h.length,
        maxHeures: joursDep10h.length ? Math.max(...joursDep10h.map((x) => x.heures)) : 0,
        jours: joursDep10h
      },
      violationRepos11h: {
        nbCas: violationsRepos11h.length,
        cas: violationsRepos11h
      },
      dimanchesTravailles: {
        nbDimanches: dimanchesTravailles.length,
        dates: dimanchesTravailles.map((x) => x.date)
      },
      contingent220hCor: {
        hsAnnuellesEstimees,
        depassementAnnuel: depassementContingentAn,
        corHeures50,
        corMontant50AvecCp: corMontant50,
        corMontant100AvecCp: corMontant100
      }
    },
    arrieres: {
      annees: anneesArrieres,
      estProjection,
      nbSemaines,
      libellePeriode: estProjection
        ? `${anneesArrieres} an(s) (${nbSemaines} semaines travaillées — Art. L. 3245-1)`
        : `Période constatée (${parDate.size} journées auditées)`,
      moySup25Semaine: round2(moySup25),
      moySup50Semaine: round2(moySup50)
    },
    echantillon: {
      totalHeuresNettes: totalHeuresGlobal,
      nombreJournees: parDate.size,
      heuresSup25: round2(echantillonSup25),
      heuresSup50: round2(echantillonSup50),
      semainesDep48: semainesDep48.length,
      semainesViolRepos: semainesViolRepos.length
    },
    postes: (() => {
      const list = [
        {
          titre: 'Rappel Heures Sup. +25 % (36e à 43e heure)',
          fondement: 'Art. L. 3121-28 & L. 3121-36 C. Trav.',
          assiette: `${totalSup25.toFixed(2)} h @ ${taux25.toFixed(2)} €`,
          montant: montantSup25
        },
        {
          titre: 'Rappel Heures Sup. +50 % (au-delà de 43h)',
          fondement: 'Art. L. 3121-28 & L. 3121-36 C. Trav.',
          assiette: `${totalSup50.toFixed(2)} h @ ${taux50.toFixed(2)} €`,
          montant: montantSup50
        },
        {
          titre: 'Congés payés afférents (+10 %)',
          fondement: 'Art. L. 3141-24 C. Trav.',
          assiette: '10 % des rappels HS',
          montant: cpAfferents
        },
        {
          titre: 'Indemnité forfaitaire Travail Dissimulé (6 mois)',
          fondement: 'Art. L. 8223-1 & L. 8221-5 C. Trav.',
          assiette: `6 × ${salaire.toFixed(2)} € brut`,
          montant: travailDissimule
        }
      ];
      if (di48h > 0) {
        list.push({
          titre: 'D&I — Dépassement plafond absolu 48h/semaine',
          fondement: 'Art. L. 3121-20 & Cass. Soc. 26/01/2022',
          assiette: `${semainesDep48.length} sem. constatées > 48h (moy. ${moyHeuresSemaineReelle.toFixed(2)}h)`,
          montant: di48h
        });
      }
      if (di10h > 0) {
        const maxJ10 = Math.max(...joursDep10h.map((x) => x.heures));
        list.push({
          titre: 'D&I — Dépassement durée max. 10h/jour',
          fondement: 'Art. L. 3121-18 & Cass. Soc. 11/05/2023',
          assiette: `${joursDep10h.length} journées > 10h (max ${maxJ10.toFixed(2)}h)`,
          montant: di10h
        });
      }
      if (diRepos > 0) {
        list.push({
          titre: 'D&I — Privation du repos hebdomadaire (>6j consécutifs)',
          fondement: 'Art. L. 3132-1 & Cass. Soc. 14/12/2022',
          assiette: `${semainesViolRepos.length + sequencesPlus6Jours.length} infraction(s) constatée(s)`,
          montant: diRepos
        });
      }
      list.push({
        titre: 'Frais irrépétibles d’avocat (Article 700 CPC)',
        fondement: 'Art. 700 du Code de procédure civile',
        assiette: 'Forfait frais de défense',
        montant: art700
      });
      return list.map((item, idx) => ({ num: idx + 1, ...item }));
    })(),
    totaux: {
      totalSup25,
      totalSup50,
      totalSup,
      totalRappelsEtCp,
      travailDissimule,
      totalDommagesInterets,
      art700,
      totalGlobal
    },
    semaines: [...semaines.values()].sort((a, b) => a.key.localeCompare(b.key))
  };
}
