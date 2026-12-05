/**
 * Module de rappels intelligents de pointage (Android natif via PointageReminders + repli Web).
 *
 * Fonctionnement :
 * - Programme les rappels d'Entrée, Pause Midi et Sortie Soir (sur site < 200 m) sur les 7 prochains jours.
 * - Exclut automatiquement les jours de repos hebdomadaire configurés.
 * - Annule automatiquement les rappels d'aujourd'hui dès que l'étape correspondante est pointée.
 */

import { registerPlugin } from '@capacitor/core';
import {
  ACTIONS,
  TIMEZONE_PARIS,
  nowParisISO,
  todayParisDate,
  weekdayMondayZero
} from './constants.js';
import { obtenirEtatJournee } from './audit.js';
import { isNativePlatform } from './native.js';

const PointageReminders = registerPlugin('PointageReminders');
const webTimers = [];

function clearWebTimers() {
  while (webTimers.length > 0) {
    clearTimeout(webTimers.pop());
  }
}

/**
 * Convertit une date 'YYYY-MM-DD' + heure 'HH:MM' en fuseau Europe/Paris vers un timestamp Epoch (ms).
 */
export function parisDateTimeToEpochMs(dateStr, hhmmStr) {
  const dm = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const tm = String(hhmmStr || '').match(/^(\d{1,2}):(\d{2})/);
  if (!dm || !tm) return 0;

  const y = Number(dm[1]);
  const mo = Number(dm[2]);
  const d = Number(dm[3]);
  const hh = Number(tm[1]);
  const mm = Number(tm[2]);

  // Point de départ UTC puis correction exacte du décalage Europe/Paris (gère heure d'hiver/été)
  let guess = Date.UTC(y, mo - 1, d, hh, mm, 0);
  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: TIMEZONE_PARIS,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).formatToParts(new Date(guess));

    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const hVal = map.hour === '24' ? 0 : Number(map.hour);
    const renderedAsUtc = Date.UTC(
      Number(map.year),
      Number(map.month) - 1,
      Number(map.day),
      hVal,
      Number(map.minute),
      Number(map.second)
    );
    const desiredAsUtc = Date.UTC(y, mo - 1, d, hh, mm, 0);
    const diff = desiredAsUtc - renderedAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function addDaysISO(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
}

function addMinutesToHHMM(hhmm, deltaMin) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const total = Number(m[1]) * 60 + Number(m[2]) + deltaMin;
  if (total < 0 || total >= 24 * 60) return null;
  const hh = String(Math.floor(total / 60)).padStart(2, '0');
  const mm = String(total % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function findLastPauseDepartHHMM(events, dateStr) {
  let found = null;
  for (const ev of events || []) {
    if (ev?.date !== dateStr) continue;
    const act = String(ev.action || '').toLowerCase();
    if (act.includes('pause') && (act.includes('départ') || act.includes('depart'))) {
      const t = String(ev.dateHeure || '').split(/\s+/)[1] || '';
      if (t.length >= 5) found = t.slice(0, 5);
    }
  }
  return found;
}

/**
 * Construit la liste des prochains rappels intelligents à programmer (aujourd'hui + 6 jours).
 */
export function buildReminderSchedule(events, settings, nowMs = Date.now()) {
  if (!settings?.rappelsActifs) return [];

  const today = todayParisDate(new Date(nowMs));
  const etatToday = obtenirEtatJournee(events || [], today);
  const repos = Array.isArray(settings.joursReposHebdo) ? settings.joursReposHebdo : [0];
  const rayon = Number(settings.gpsRayon) || 200;
  const pauseMin = Math.max(15, Math.min(180, Number(settings.pauseContratMin ?? 60)));

  const hEntree = settings.rappelEntreeHeure || '09:05';
  const hPause = settings.rappelPauseHeure || '13:00';
  const hSortie = settings.rappelSortieHeure || '19:50';
  const rappel2 = settings.rappelSortieRappel2 !== false;

  const items = [];
  let nextId = 1001;

  for (let offset = 0; offset < 7; offset++) {
    const dStr = addDaysISO(today, offset);
    const wd = weekdayMondayZero(dStr);
    const estRepos = repos.includes(wd);

    // Jour de repos : ne programmer de rappel que si aujourd'hui une Entrée a malgré tout été pointée
    if (estRepos && !(offset === 0 && etatToday.aEntree && !etatToday.estCloturee)) {
      continue;
    }

    const pushIfFuture = (hhmm, kind, title, body) => {
      if (!hhmm) return;
      const triggerAtMs = parisDateTimeToEpochMs(dStr, hhmm);
      if (triggerAtMs > nowMs + 15000) {
        items.push({
          id: nextId++,
          date: dStr,
          heure: hhmm,
          kind,
          title,
          body,
          triggerAtMs
        });
      }
    };

    if (offset === 0) {
      // Aujourd'hui : piloté en temps réel par l'état réel de la journée
      if (!etatToday.estCloturee) {
        if (!etatToday.aEntree) {
          pushIfFuture(
            hEntree,
            'entree',
            '🟢 Rappel Entrée (Matin)',
            `Pensez à pointer votre Entrée sur site (< ${rayon} m) avec photo justificative.`
          );
        }
        if (etatToday.enPause) {
          // Rappel intelligent : retour de pause oublié après la durée contractuelle + 10 min
          const hPauseDep = findLastPauseDepartHHMM(events, today);
          const hRetourOubli = addMinutesToHHMM(hPauseDep, pauseMin + 10);
          pushIfFuture(
            hRetourOubli,
            'pause_retour_oubli',
            '⏰ Retour de Pause non pointé !',
            `Votre pause a dépassé ${pauseMin} min. Pensez à pointer votre Retour de Pause.`
          );
        } else if (etatToday.nbPauseDep === 0 && etatToday.nbPauseRet === 0) {
          pushIfFuture(
            hPause,
            'pause',
            '🍔 Rappel Pause Midi',
            'N’oubliez pas de pointer votre Pause Midi pour un calcul net irréprochable.'
          );
          // Alerte intelligente Art. L. 3121-16 : 6h05 de service continu sans pause pointée
          if (etatToday.aEntree && etatToday.heureEntree) {
            const hPause6h = addMinutesToHHMM(etatToday.heureEntree.slice(0, 5), 365);
            if (hPause6h && hPause6h !== hPause) {
              pushIfFuture(
                hPause6h,
                'pause_oubli_6h',
                '⚠️ 6h travaillées sans Pause Midi pointée',
                'Pensez à pointer votre Pause Midi (ou consignez un refus de pause en Incident).'
              );
            }
          }
        }
        pushIfFuture(
          hSortie,
          'sortie',
          `🔴 Rappel Sortie Soir — Avant de quitter les ${rayon} m`,
          `Pensez à clôturer votre journée avant de quitter le périmètre de ${rayon} m du magasin !`
        );
        if (rappel2) {
          const hSortie2 = addMinutesToHHMM(hSortie, 20);
          pushIfFuture(
            hSortie2,
            'sortie_relance',
            '⚠️ Journée toujours ouverte !',
            'Votre Sortie (Soir) n’est pas encore pointée. Clôturez votre journée pour la sceller SHA-256.'
          );
          // Relance de sécurité supplémentaire (+45 min) si une Entrée est active et non clôturée
          if (etatToday.aEntree) {
            const hSortie3 = addMinutesToHHMM(hSortie, 45);
            pushIfFuture(
              hSortie3,
              'sortie_relance_urgente',
              '🚨 Oubli de Sortie Soir détecté !',
              'Vous avez pointé votre Entrée ce matin mais pas encore la Sortie. Clôturez maintenant.'
            );
          }
        }
      }
    } else {
      // Jours suivants (hors repos) : filet de sécurité Entrée + Sortie
      pushIfFuture(
        hEntree,
        'entree',
        '🟢 Rappel Entrée (Matin)',
        `Pensez à pointer votre Entrée sur site (< ${rayon} m).`
      );
      pushIfFuture(
        hSortie,
        'sortie',
        `🔴 Rappel Sortie Soir — Sur site (< ${rayon} m)`,
        `Pensez à clôturer votre journée avant de quitter les ${rayon} m du magasin.`
      );
    }
  }

  return items.slice(0, 20);
}

/**
 * Évalue en direct si l'utilisateur semble avoir oublié un pointage clé aujourd'hui
 * (Retour de pause dépassé, Sortie non pointée après l'heure prévue / > 10h, ou 6h sans pause).
 */
export function evaluerAlerteOubliEnDirect(events, settings, nowMs = Date.now()) {
  const today = todayParisDate(new Date(nowMs));
  const etat = obtenirEtatJournee(events || [], today);
  if (!etat.aEntree || etat.estCloturee) return null;

  const pauseMin = Math.max(15, Math.min(180, Number(settings?.pauseContratMin ?? 60)));
  const hSortie = settings?.rappelSortieHeure || '19:50';

  // 1. Retour de pause oublié (en pause depuis plus de pauseContratMin + 15 min)
  if (etat.enPause) {
    const hPauseDep = findLastPauseDepartHHMM(events, today);
    if (hPauseDep) {
      const depMs = parisDateTimeToEpochMs(today, hPauseDep);
      const elapsedMin = Math.floor((nowMs - depMs) / 60000);
      if (depMs > 0 && elapsedMin >= pauseMin + 15) {
        return {
          level: 'warn',
          kind: 'pause_retour_oubli',
          title: `⏰ Retour de Pause oublié ? (${elapsedMin} min écoulées)`,
          message: `Pause commencée à ${hPauseDep} (durée prévue : ${pauseMin} min). Pointez votre retour si vous avez repris le travail.`,
          actionLabel: '🍔 Pointer Retour Pause',
          actionValue: ACTIONS.PAUSE_RETOUR
        };
      }
    }
  }

  // 2. Sortie soir oubliée (heure actuelle >= rappelSortieHeure OU > 10h15 depuis l'Entrée)
  const sortieRefMs = parisDateTimeToEpochMs(today, hSortie);
  const entreeMs = etat.heureEntree ? parisDateTimeToEpochMs(today, etat.heureEntree.slice(0, 5)) : 0;
  const elapsedWorkMin = entreeMs > 0 ? Math.floor((nowMs - entreeMs) / 60000) : 0;

  if ((sortieRefMs > 0 && nowMs >= sortieRefMs) || elapsedWorkMin >= 615) {
    const hrs = Math.floor(elapsedWorkMin / 60);
    const mins = elapsedWorkMin % 60;
    return {
      level: 'danger',
      kind: 'sortie_oubli',
      title: `🚨 Sortie (Soir) non pointée (${hrs}h${String(mins).padStart(2, '0')} depuis l’Entrée)`,
      message: `Entrée pointée à ${etat.heureEntree?.slice(0, 5) || '--:--'}. Pensez à clôturer votre journée avant de quitter le périmètre GPS du magasin.`,
      actionLabel: '🔴 Clôturer (Sortie Soir)',
      actionValue: ACTIONS.SORTIE
    };
  }

  // 3. Pause Midi non pointée après 6h de service continu (Art. L. 3121-16)
  if (etat.nbPauseDep === 0 && etat.nbPauseRet === 0 && elapsedWorkMin >= 360) {
    const hrs = Math.floor(elapsedWorkMin / 60);
    const mins = elapsedWorkMin % 60;
    return {
      level: 'warn',
      kind: 'pause_oubli_6h',
      title: `🍔 ${hrs}h${String(mins).padStart(2, '0')} de service sans Pause Midi pointée`,
      message: 'Au-delà de 6h continues (Art. L. 3121-16), pensez à pointer votre Pause Midi ou à consigner un Incident si elle vous est refusée.',
      actionLabel: '🍔 Pointer Pause Midi',
      actionValue: ACTIONS.PAUSE_DEPART
    };
  }

  return null;
}

export async function checkReminderPermission() {
  if (isNativePlatform()) {
    try {
      const res = await PointageReminders.checkPermission();
      return Boolean(res?.granted);
    } catch {
      return false;
    }
  }
  if (typeof Notification !== 'undefined') {
    return Notification.permission === 'granted';
  }
  return false;
}

export async function requestReminderPermission() {
  if (isNativePlatform()) {
    try {
      const res = await PointageReminders.requestPermission();
      return Boolean(res?.granted);
    } catch {
      return false;
    }
  }
  if (typeof Notification !== 'undefined') {
    const res = await Notification.requestPermission();
    return res === 'granted';
  }
  return false;
}

export async function reprogrammerRappelsPointage(events, settings) {
  const items = buildReminderSchedule(events, settings);

  if (isNativePlatform()) {
    try {
      if (!settings?.rappelsActifs || items.length === 0) {
        await PointageReminders.cancelAll();
        return { ok: true, count: 0, items: [], mode: 'android_native' };
      }
      const perm = await PointageReminders.checkPermission();
      if (!perm?.granted) {
        return { ok: false, permissionDenied: true, count: 0, items, mode: 'android_native' };
      }
      await PointageReminders.scheduleReminders({ items });
      return { ok: true, count: items.length, items, mode: 'android_native' };
    } catch (err) {
      return { ok: false, error: err?.message || String(err), count: 0, items, mode: 'android_native' };
    }
  }

  // Repli Web (session ouverte dans le navigateur)
  clearWebTimers();
  const nowMs = Date.now();
  const canWebNotify = typeof Notification !== 'undefined' && Notification.permission === 'granted';
  for (const it of items) {
    const delay = it.triggerAtMs - nowMs;
    if (delay > 0 && delay <= 24 * 3600 * 1000 && canWebNotify) {
      const t = setTimeout(() => {
        try {
          new Notification(it.title, { body: it.body });
        } catch {
          // Ignorer
        }
      }, delay);
      webTimers.push(t);
    }
  }
  return { ok: true, count: items.length, items, mode: 'web' };
}

export async function envoyerNotificationTest(settings) {
  const rayon = Number(settings?.gpsRayon) || 200;
  const title = '🛡️ Rappels Pointage Prud’hommes actifs';
  const body = `Notification opérationnelle (${nowParisISO().slice(11, 16)}). Vous serez alerté avant de quitter les ${rayon} m !`;

  if (isNativePlatform()) {
    const granted = await requestReminderPermission();
    if (!granted) {
      throw new Error('Autorisation de notification refusée dans Android.');
    }
    await PointageReminders.sendTestNotification({ title, body });
    return { ok: true, mode: 'android_native' };
  }

  if (typeof Notification !== 'undefined') {
    const granted = await requestReminderPermission();
    if (granted) {
      new Notification(title, { body });
      return { ok: true, mode: 'web' };
    }
  }
  return { ok: true, mode: 'toast_fallback', title, body };
}
