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

/**
 * Construit la liste des prochains rappels intelligents à programmer (aujourd'hui + 6 jours).
 */
export function buildReminderSchedule(events, settings, nowMs = Date.now()) {
  if (!settings?.rappelsActifs) return [];

  const today = todayParisDate(new Date(nowMs));
  const etatToday = obtenirEtatJournee(events || [], today);
  const repos = Array.isArray(settings.joursReposHebdo) ? settings.joursReposHebdo : [0];
  const rayon = Number(settings.gpsRayon) || 200;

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
        if (etatToday.nbPauseDep === 0 && etatToday.nbPauseRet === 0) {
          pushIfFuture(
            hPause,
            'pause',
            '🍔 Rappel Pause Midi',
            'N’oubliez pas de pointer votre Pause Midi pour un calcul net irréprochable.'
          );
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

  return items.slice(0, 18);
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
