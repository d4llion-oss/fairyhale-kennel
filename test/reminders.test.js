'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
require('../src/lib/tz');
const { dueToday, pendingReminders, parseTime, timeLabel, GRACE_MS } = require('../src/lib/reminders');
const { parseSchedule } = require('../src/routes/medications');

const d = (s) => new Date(s); // local (kennel) time, no zone suffix

test('daily frequencies are due every day', () => {
  for (const f of ['once_daily', 'twice_daily', 'three_times_daily']) {
    assert.equal(dueToday(f, d('2026-12-01T09:00'), d('2026-12-12T08:00')), true, f);
  }
  assert.equal(dueToday('as_needed', d('2026-12-01T09:00'), d('2026-12-12T08:00')), false);
});

test('every other day / weekly / monthly anchor to the day the med was added', () => {
  const anchor = d('2026-12-01T15:30');
  assert.equal(dueToday('every_other_day', anchor, d('2026-12-01T08:00')), true);
  assert.equal(dueToday('every_other_day', anchor, d('2026-12-02T08:00')), false);
  assert.equal(dueToday('every_other_day', anchor, d('2026-12-03T08:00')), true);
  assert.equal(dueToday('weekly', anchor, d('2026-12-08T08:00')), true);  // Tuesday → Tuesday
  assert.equal(dueToday('weekly', anchor, d('2026-12-09T08:00')), false);
  assert.equal(dueToday('monthly', anchor, d('2027-01-01T08:00')), true);
  assert.equal(dueToday('monthly', anchor, d('2027-01-02T08:00')), false);
  // 31st clamps to the last day of shorter months
  assert.equal(dueToday('monthly', d('2026-01-31T08:00'), d('2026-02-28T08:00')), true);
});

test('time parsing and labels', () => {
  assert.deepEqual(parseTime('08:30'), { h: 8, m: 30 });
  assert.deepEqual(parseTime('18:05:00'), { h: 18, m: 5 });
  assert.equal(parseTime('25:00'), null);
  assert.equal(parseTime('abc'), null);
  assert.equal(timeLabel('08:30:00'), '8:30 AM');
  assert.equal(timeLabel('18:05'), '6:05 PM');
});

test('a dose is reminded once its time arrives, within the grace window, until it is ticked', () => {
  const med = { frequency: 'twice_daily', dose_times: ['08:00:00', '20:00:00'], created_at: d('2026-12-01T09:00') };
  assert.deepEqual(pendingReminders(med, d('2026-12-12T07:59'), 0), []);
  let p = pendingReminders(med, d('2026-12-12T08:00'), 0);
  assert.equal(p.length, 1); assert.equal(p[0].index, 0); assert.equal(p[0].dueAt.getHours(), 8);
  // still inside the grace window, still not given
  assert.equal(pendingReminders(med, new Date(d('2026-12-12T08:00').getTime() + GRACE_MS), 0).length, 1);
  assert.equal(pendingReminders(med, new Date(d('2026-12-12T08:00').getTime() + GRACE_MS + 60000), 0).length, 0);
  // first dose given → the 8:00 slot is satisfied
  assert.deepEqual(pendingReminders(med, d('2026-12-12T08:05'), 1), []);
  // evening dose, first given but second not
  p = pendingReminders(med, d('2026-12-12T20:01'), 1);
  assert.equal(p.length, 1); assert.equal(p[0].index, 1);
  assert.deepEqual(pendingReminders(med, d('2026-12-12T20:01'), 2), []);
});

test('no reminders on days the med is not due, and never for as-needed', () => {
  const eod = { frequency: 'every_other_day', dose_times: ['08:00'], created_at: d('2026-12-01T09:00') };
  assert.equal(pendingReminders(eod, d('2026-12-02T08:00'), 0).length, 0);
  assert.equal(pendingReminders(eod, d('2026-12-03T08:00'), 0).length, 1);
  assert.equal(pendingReminders({ frequency: 'as_needed', dose_times: ['08:00'], created_at: d('2026-12-01T09:00') }, d('2026-12-03T08:00'), 0).length, 0);
});

test('form parsing: times trimmed to the frequency, e-mails validated', () => {
  let s = parseSchedule({ times: ['08:00', '20:00', '23:00'], remind: '1', reminder_emails: 'A@Example.com, b@example.org b@example.org' }, 'twice_daily');
  assert.deepEqual(s, { times: ['08:00', '20:00'], remind: true, emails: ['a@example.com', 'b@example.org'] });
  s = parseSchedule({ times: '09:15' }, 'once_daily');
  assert.deepEqual(s, { times: ['09:15'], remind: false, emails: [] });
  assert.match(parseSchedule({ times: ['99:99'] }, 'once_daily').error, /not a valid time/);
  assert.match(parseSchedule({ remind: '1', reminder_emails: 'nope' }, 'once_daily').error, /not a valid e-mail/);
  assert.match(parseSchedule({ remind: '1', reminder_emails: 'a@b.co' }, 'once_daily').error, /time of day/);
  assert.match(parseSchedule({ remind: '1', times: ['08:00'] }, 'once_daily').error, /at least one e-mail/);
  assert.match(parseSchedule({ times: ['08:00'] }, 'as_needed').error, /no set times/);
  assert.match(parseSchedule({ remind: '1', reminder_emails: 'a@b.co' }, 'as_needed').error, /not "as needed"/);
});
