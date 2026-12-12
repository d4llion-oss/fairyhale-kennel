'use strict';
// Medication reminders. Once a minute, look for active medications that have
// "remind" switched on, and e-mail the listed addresses when a scheduled dose
// time has arrived and that dose has not been ticked off yet.
//
// All clock maths is in kennel local time: src/lib/tz.js sets process.env.TZ,
// so Date's local getters/setters already run in the kennel's zone.

const db = require('../db');
const mailer = require('./mailer');
const { TZ } = require('./tz');

const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://kennel.fairyhale.com').replace(/\/$/, '');
// A dose time still counts as "just now" for this long, so a restart or a slow
// tick doesn't lose a reminder, but nobody is e-mailed hours late.
const GRACE_MS = 20 * 60 * 1000;

const PER_DAY = { once_daily: 1, twice_daily: 2, three_times_daily: 3, every_other_day: 1, weekly: 1, monthly: 1, as_needed: 0 };

/** Calendar-day difference between two local dates (ignores time of day). */
function dayDiff(a, b) {
  const ua = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const ub = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((ub - ua) / 86400000);
}

/**
 * Is a medication due on `today`? Daily frequencies are due every day; the
 * others are anchored to the day the medication was added.
 * @param {string} frequency  med_frequency value
 * @param {Date} anchor       when the medication was added (local)
 * @param {Date} today        the day in question (local)
 */
function dueToday(frequency, anchor, today) {
  switch (frequency) {
    case 'once_daily': case 'twice_daily': case 'three_times_daily': return true;
    case 'every_other_day': return dayDiff(anchor, today) % 2 === 0;
    case 'weekly': return anchor.getDay() === today.getDay();
    case 'monthly': {
      const lastOfMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
      return today.getDate() === Math.min(anchor.getDate(), lastOfMonth);
    }
    default: return false;
  }
}

/** 'HH:MM[:SS]' -> { h, m } or null. */
function parseTime(s) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  return h < 24 && min < 60 ? { h, m: min } : null;
}

function timeLabel(s) {
  const t = parseTime(s);
  if (!t) return '';
  return new Date(2000, 0, 1, t.h, t.m).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/**
 * Which of a medication's dose times should be reminded about right now?
 * Returns [{ index, time, dueAt }] — dose `index` (0-based) is due at `dueAt`,
 * within the grace window, and fewer than index+1 doses have been given today.
 * @param {{frequency:string, dose_times:string[], created_at:Date|string}} med
 * @param {Date} now
 * @param {number} givenToday  doses already recorded today
 */
function pendingReminders(med, now, givenToday) {
  const perDay = PER_DAY[med.frequency] || 0;
  if (!perDay || !dueToday(med.frequency, new Date(med.created_at), now)) return [];
  const out = [];
  const times = (med.dose_times || []).slice(0, perDay).map(parseTime);
  times.forEach((t, index) => {
    if (!t) return;
    const dueAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), t.h, t.m, 0, 0);
    const age = now - dueAt;
    if (age < 0 || age > GRACE_MS) return;
    if (givenToday > index) return; // this dose (by order) is already ticked
    out.push({ index, time: med.dose_times[index], dueAt });
  });
  return out;
}

async function sendReminder(med, r, { test = false } = {}) {
  const msg = mailer.reminderMessage({
    animalName: med.animal_name,
    medName: med.name,
    dose: med.dose,
    timeLabel: timeLabel(r.time),
    doseIndex: r.index + 1,
    perDay: PER_DAY[med.frequency] || 1,
    notes: med.notes,
    link: `${PUBLIC_URL}/animals/${med.animal_id}#medications`,
    test,
  });
  await mailer.send({ to: med.reminder_emails, ...msg });
}

/** One scheduler pass. Exported so it can be driven by tests or a manual trigger. */
async function tick(now = new Date()) {
  const { rows } = await db.query(
    `SELECT m.*, a.name AS animal_name,
            (SELECT COUNT(*)::int FROM medication_doses d WHERE d.medication_id = m.id
               AND (d.given_at AT TIME ZONE $1)::date = ($2::timestamptz AT TIME ZONE $1)::date) AS given_today
     FROM animal_medications m JOIN animals a ON a.id = m.animal_id
     WHERE m.is_active AND a.is_active AND m.remind
       AND cardinality(m.reminder_emails) > 0 AND cardinality(m.dose_times) > 0
       AND m.frequency <> 'as_needed'`, [TZ, now]
  );
  let sent = 0;
  for (const med of rows) {
    for (const r of pendingReminders(med, now, med.given_today)) {
      // Claim this (medication, due time) first; the UNIQUE constraint makes a
      // double send impossible even if two ticks overlap.
      const claim = await db.query(
        `INSERT INTO medication_reminders (medication_id, animal_id, due_at, recipients, status)
         VALUES ($1,$2,$3,$4,'pending') ON CONFLICT (medication_id, due_at) DO NOTHING RETURNING id`,
        [med.id, med.animal_id, r.dueAt, med.reminder_emails]
      );
      if (!claim.rows[0]) continue;
      let status = 'sent', detail = null;
      if (!mailer.enabled) { status = 'skipped'; detail = 'EMAIL_PROVIDER is off'; }
      else {
        try { await sendReminder(med, r); sent++; }
        catch (e) { status = 'failed'; detail = String(e.message || e).slice(0, 500); console.error(`Reminder for ${med.animal_name}/${med.name} failed:`, detail); }
      }
      await db.query('UPDATE medication_reminders SET status=$1, detail=$2, sent_at=now() WHERE id=$3', [status, detail, claim.rows[0].id]);
    }
  }
  return sent;
}

let timer = null;
function start() {
  if (timer || process.env.REMINDERS_ENABLED === 'false') return;
  console.log(`Medication reminders: ${mailer.enabled ? `on via ${mailer.provider}` : 'e-mail not configured (EMAIL_PROVIDER=off); due doses will be logged as skipped'}`);
  const run = () => tick().catch((e) => console.error('Reminder tick failed:', e.message));
  timer = setInterval(run, 60 * 1000);
  timer.unref();
  setTimeout(run, 5000).unref();
}

module.exports = { start, tick, dueToday, pendingReminders, parseTime, timeLabel, sendReminder, PER_DAY, GRACE_MS };
