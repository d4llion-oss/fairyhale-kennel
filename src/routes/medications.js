'use strict';
const express = require('express');
const db = require('../db');
const { audit } = require('../lib/audit');
const { requireLogin } = require('../lib/auth');
const { clean } = require('../lib/helpers');
const lookup = require('../lib/conditions');
const { TZ } = require('../lib/reports');
const reminders = require('../lib/reminders');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FREQUENCIES = {
  once_daily: { label: 'Once daily', perDay: 1 },
  twice_daily: { label: 'Twice daily', perDay: 2 },
  three_times_daily: { label: 'Three times daily', perDay: 3 },
  every_other_day: { label: 'Every other day', perDay: 1 },
  weekly: { label: 'Weekly', perDay: 1 },
  monthly: { label: 'Monthly', perDay: 1 },
  as_needed: { label: 'As needed', perDay: 1 },
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAILS = 5;

/**
 * Read the schedule fields from a form body.
 * times[]: one <input type="time"> per daily dose; blanks are dropped.
 * reminder_emails: comma/space/newline-separated addresses.
 * Returns { times, remind, emails, error }.
 */
function parseSchedule(body, frequency) {
  const perDay = (FREQUENCIES[frequency] || FREQUENCIES.once_daily).perDay;
  let raw = body.times;
  if (raw == null) raw = [];
  if (!Array.isArray(raw)) raw = [raw];
  const times = [];
  for (const t of raw.slice(0, 3)) {
    const s = String(t || '').trim();
    if (!s) continue;
    if (!reminders.parseTime(s)) return { error: `"${s}" is not a valid time.` };
    times.push(s.slice(0, 5));
  }
  if (frequency === 'as_needed' && times.length) return { error: '"As needed" medications have no set times.' };
  const emails = [...new Set(String(body.reminder_emails || '').split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const bad = emails.find((e) => !EMAIL.test(e) || e.length > 254);
  if (bad) return { error: `"${bad}" is not a valid e-mail address.` };
  if (emails.length > MAX_EMAILS) return { error: `At most ${MAX_EMAILS} reminder addresses.` };
  const remind = body.remind === '1' || body.remind === 'on';
  if (remind && frequency === 'as_needed') return { error: 'Reminders need a scheduled frequency, not "as needed".' };
  if (remind && !emails.length) return { error: 'Enter at least one e-mail address to send reminders to.' };
  if (remind && !times.length) return { error: 'Set a time of day so reminders know when to go out.' };
  return { times: times.slice(0, Math.max(perDay, 1)), remind, emails };
}

/** Medications for an animal with today's doses (in the kennel's timezone). */
async function listForAnimal(animalId) {
  const { rows } = await db.query(
    `SELECT m.*, u.display_name AS added_by,
            COALESCE((SELECT json_agg(json_build_object('id', d.id, 'given_at', d.given_at, 'notes', d.notes, 'given_by', gu.display_name) ORDER BY d.given_at)
                      FROM medication_doses d LEFT JOIN users gu ON gu.id = d.given_by
                      WHERE d.medication_id = m.id AND (d.given_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date), '[]'::json) AS today,
            (SELECT MAX(given_at) FROM medication_doses d WHERE d.medication_id = m.id) AS last_given_at,
            (SELECT COUNT(*)::int FROM medication_doses d WHERE d.medication_id = m.id) AS dose_count
     FROM animal_medications m LEFT JOIN users u ON u.id = m.created_by
     WHERE m.animal_id = $1 ORDER BY m.is_active DESC, m.name`, [animalId, TZ]
  );
  return rows.map((m) => ({
    ...m,
    freq: FREQUENCIES[m.frequency],
    expectedToday: m.is_active && m.frequency !== 'as_needed' ? FREQUENCIES[m.frequency].perDay : 0,
    timeLabels: (m.dose_times || []).map(reminders.timeLabel),
    dueToday: m.is_active && m.frequency !== 'as_needed' && reminders.dueToday(m.frequency, new Date(m.created_at), new Date()),
  }));
}

// ---- JSON lookups (mounted at /medications) ----
const lookupRouter = express.Router();
lookupRouter.use(requireLogin);
lookupRouter.get('/suggest', async (req, res) => {
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.json(await lookup.suggest(String(req.query.q || '').slice(0, 80), 'medications'));
});
lookupRouter.get('/summary', async (req, res) => {
  const name = clean(String(req.query.name || '').slice(0, 120));
  if (!name) return res.status(400).json({ error: 'name required' });
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.json(await lookup.summary(name, clean(String(req.query.wiki || '').slice(0, 160)), 'medications'));
});

// ---- Per-animal (mounted at /animals/:id/medications) ----
const perAnimal = express.Router({ mergeParams: true });
perAnimal.use(requireLogin);
perAnimal.param('mid', (req, res, next, id) => (UUID.test(id) ? next() : res.status(404).end()));
perAnimal.param('did', (req, res, next, id) => (UUID.test(id) ? next() : res.status(404).end()));

async function loadAnimal(id) {
  const { rows } = await db.query('SELECT id, name FROM animals WHERE id=$1', [id]);
  return rows[0];
}
async function loadMed(animalId, mid) {
  const { rows } = await db.query('SELECT * FROM animal_medications WHERE id=$1 AND animal_id=$2', [mid, animalId]);
  return rows[0];
}
const back = (animal) => `/animals/${animal.id}#medications`;

perAnimal.post('/', async (req, res, next) => {
  try {
    const animal = await loadAnimal(req.params.id);
    if (!animal) return res.status(404).render('error', { title: 'Not found', status: 404, message: 'Animal not found.' });
    const name = clean(req.body.name);
    const frequency = FREQUENCIES[req.body.frequency] ? req.body.frequency : null;
    if (!name || name.length > 120 || !frequency) {
      req.session.flash = { type: 'error', text: 'Enter a medication name and choose how often it is given.' };
      return res.redirect(back(animal));
    }
    const sched = parseSchedule(req.body, frequency);
    if (sched.error) { req.session.flash = { type: 'error', text: sched.error }; return res.redirect(back(animal)); }
    const wiki = clean(req.body.wiki) || lookup.resolveTitle(name, 'medications');
    const { rows } = await db.query(
      `INSERT INTO animal_medications (animal_id, name, wiki_title, dose, frequency, notes, created_by, dose_times, remind, reminder_emails) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::time[],$9,$10) RETURNING *`,
      [animal.id, lookup.norm(name), wiki, clean(req.body.dose)?.slice(0, 60) || null, frequency, clean(req.body.notes)?.slice(0, 200) || null, req.session.user.id, sched.times, sched.remind, sched.emails]
    );
    const at = sched.times.length ? ` at ${sched.times.map(reminders.timeLabel).join(', ')}` : '';
    await audit(req, { action: 'medication_add', entityType: 'animal', entityId: animal.id, summary: `Added medication "${rows[0].name}" (${rows[0].dose || 'no dose'}, ${FREQUENCIES[frequency].label}${at}${sched.remind ? ', reminders on' : ''}) to ${animal.name}`, after: rows[0] });
    lookup.summary(rows[0].name, wiki, 'medications').catch(() => {});
    req.session.flash = { type: 'success', text: `Added ${rows[0].name}.` };
    res.redirect(back(animal));
  } catch (e) { next(e); }
});

/** Record that a dose was given (the checkbox). */
perAnimal.post('/:mid/doses', async (req, res, next) => {
  try {
    const animal = await loadAnimal(req.params.id);
    const med = animal && (await loadMed(animal.id, req.params.mid));
    if (!med) return res.status(404).render('error', { title: 'Not found', status: 404, message: 'Medication not found.' });
    const notes = clean(req.body.notes)?.slice(0, 200) || null;
    const { rows } = await db.query('INSERT INTO medication_doses (medication_id, animal_id, given_by, notes) VALUES ($1,$2,$3,$4) RETURNING *', [med.id, animal.id, req.session.user.id, notes]);
    await audit(req, { action: 'medication_given', entityType: 'animal', entityId: animal.id, summary: `Gave ${med.name}${med.dose ? ' ' + med.dose : ''} to ${animal.name}${notes ? ' — ' + notes : ''}`, after: rows[0] });
    req.session.flash = { type: 'success', text: `${med.name} marked as given.` };
    res.redirect(back(animal));
  } catch (e) { next(e); }
});

/** Undo a dose recorded by mistake (today only). */
perAnimal.post('/:mid/doses/:did/delete', async (req, res, next) => {
  try {
    const animal = await loadAnimal(req.params.id);
    const med = animal && (await loadMed(animal.id, req.params.mid));
    if (!med) return res.redirect('/animals');
    const { rows } = await db.query(
      `DELETE FROM medication_doses WHERE id=$1 AND medication_id=$2 AND (given_at AT TIME ZONE $3)::date = (now() AT TIME ZONE $3)::date RETURNING *`,
      [req.params.did, med.id, TZ]
    );
    if (rows[0]) {
      await audit(req, { action: 'medication_dose_undo', entityType: 'animal', entityId: animal.id, summary: `Removed a dose record of ${med.name} for ${animal.name} (given ${new Date(rows[0].given_at).toLocaleTimeString('en-US', { timeZone: TZ })})`, before: rows[0] });
      req.session.flash = { type: 'success', text: 'Dose record removed (noted in the audit log).' };
    }
    res.redirect(back(animal));
  } catch (e) { next(e); }
});

perAnimal.post('/:mid/notes', async (req, res, next) => {
  try {
    const animal = await loadAnimal(req.params.id);
    const med = animal && (await loadMed(animal.id, req.params.mid));
    if (!med) return res.redirect('/animals');
    const notes = clean(req.body.notes)?.slice(0, 200) || null;
    const dose = clean(req.body.dose)?.slice(0, 60) || null;
    const frequency = FREQUENCIES[req.body.frequency] ? req.body.frequency : med.frequency;
    const sched = parseSchedule(req.body, frequency);
    if (sched.error) { req.session.flash = { type: 'error', text: sched.error }; return res.redirect(back(animal)); }
    const { rows } = await db.query('UPDATE animal_medications SET notes=$1, dose=$2, frequency=$3, dose_times=$4::time[], remind=$5, reminder_emails=$6 WHERE id=$7 RETURNING *', [notes, dose, frequency, sched.times, sched.remind, sched.emails, med.id]);
    await audit(req, { action: 'medication_update', entityType: 'animal', entityId: animal.id, summary: `Updated ${med.name} for ${animal.name}`, before: med, after: rows[0] });
    req.session.flash = { type: 'success', text: `${med.name} updated.` };
    res.redirect(back(animal));
  } catch (e) { next(e); }
});

/** Send a test reminder e-mail now, to the medication's listed addresses. */
perAnimal.post('/:mid/reminders/test', async (req, res, next) => {
  try {
    const animal = await loadAnimal(req.params.id);
    const med = animal && (await loadMed(animal.id, req.params.mid));
    if (!med) return res.redirect('/animals');
    const mailer = require('../lib/mailer');
    if (!mailer.enabled) {
      req.session.flash = { type: 'error', text: 'E-mail is not configured on the server yet (EMAIL_PROVIDER is off), so nothing was sent.' };
      return res.redirect(back(animal));
    }
    if (!med.reminder_emails.length) {
      req.session.flash = { type: 'error', text: 'Add at least one reminder e-mail address first.' };
      return res.redirect(back(animal));
    }
    const time = med.dose_times[0] || new Date().toTimeString().slice(0, 5);
    try {
      await reminders.sendReminder({ ...med, animal_name: animal.name }, { index: 0, time, dueAt: new Date() }, { test: true });
      await audit(req, { action: 'medication_reminder_test', entityType: 'animal', entityId: animal.id, summary: `Sent a test reminder for ${med.name} (${animal.name}) to ${med.reminder_emails.join(', ')}` });
      req.session.flash = { type: 'success', text: `Test reminder sent to ${med.reminder_emails.join(', ')}.` };
    } catch (e) {
      req.session.flash = { type: 'error', text: `Sending failed: ${e.message}` };
    }
    res.redirect(back(animal));
  } catch (e) { next(e); }
});

/** Stop (archive) or resume a medication. History is kept. */
perAnimal.post('/:mid/active', async (req, res, next) => {
  try {
    const animal = await loadAnimal(req.params.id);
    const med = animal && (await loadMed(animal.id, req.params.mid));
    if (!med) return res.redirect('/animals');
    const active = req.body.active === '1';
    const { rows } = await db.query('UPDATE animal_medications SET is_active=$1, ended_at=CASE WHEN $1 THEN NULL ELSE now() END WHERE id=$2 RETURNING *', [active, med.id]);
    await audit(req, { action: active ? 'medication_resume' : 'medication_stop', entityType: 'animal', entityId: animal.id, summary: `${active ? 'Resumed' : 'Stopped'} ${med.name} for ${animal.name}`, before: med, after: rows[0] });
    req.session.flash = { type: 'success', text: `${med.name} ${active ? 'resumed' : 'stopped'}.` };
    res.redirect(back(animal));
  } catch (e) { next(e); }
});

perAnimal.post('/:mid/delete', async (req, res, next) => {
  try {
    const animal = await loadAnimal(req.params.id);
    const med = animal && (await loadMed(animal.id, req.params.mid));
    if (!med) return res.redirect('/animals');
    const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM medication_doses WHERE medication_id=$1', [med.id]);
    if (rows[0].n > 0) {
      req.session.flash = { type: 'error', text: `${med.name} has ${rows[0].n} recorded dose${rows[0].n === 1 ? '' : 's'}; stop it instead of deleting so the history is kept.` };
      return res.redirect(back(animal));
    }
    await db.query('DELETE FROM animal_medications WHERE id=$1', [med.id]);
    await audit(req, { action: 'medication_remove', entityType: 'animal', entityId: animal.id, summary: `Removed medication "${med.name}" from ${animal.name}`, before: med });
    req.session.flash = { type: 'success', text: 'Medication removed.' };
    res.redirect(back(animal));
  } catch (e) { next(e); }
});

perAnimal.get('/:mid/history', async (req, res, next) => {
  try {
    const animal = await loadAnimal(req.params.id);
    const med = animal && (await loadMed(animal.id, req.params.mid));
    if (!med) return res.status(404).render('error', { title: 'Not found', status: 404, message: 'Medication not found.' });
    const { rows } = await db.query('SELECT d.*, u.display_name AS given_by_name FROM medication_doses d LEFT JOIN users u ON u.id=d.given_by WHERE d.medication_id=$1 ORDER BY d.given_at DESC LIMIT 500', [med.id]);
    const sentLog = await db.query('SELECT * FROM medication_reminders WHERE medication_id=$1 ORDER BY due_at DESC LIMIT 100', [med.id]);
    res.render('animals/medication-history', { title: `${med.name} — ${animal.name}`, animal, med: { ...med, freq: FREQUENCIES[med.frequency], timeLabels: (med.dose_times || []).map(reminders.timeLabel) }, doses: rows, remindersSent: sentLog.rows, tz: TZ });
  } catch (e) { next(e); }
});

module.exports = { lookup: lookupRouter, perAnimal, listForAnimal, FREQUENCIES, parseSchedule };
