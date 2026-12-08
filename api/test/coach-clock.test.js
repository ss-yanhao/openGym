/* The Coach's idea of "today".
 *
 * A payload is built on a server whose clock is UTC, for a person who is usually not in it: at
 * 00:30 in Tokyo the day has turned and the server still said yesterday, and nothing told the
 * model which weekday it was, so it worked the day out of the date itself or, worse, carried the
 * day of an older answer over into a new one. meta.today and meta.weekday are read in the zone
 * the app already keeps with the person's reminders, and the per-profile cap follows that same
 * day rather than the server's.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tempData, sampleState } from './helpers.mjs';

const DIR = tempData();
const payload = await import('../coach/core/payload.js');
const jobs = await import('../coach/jobs.js');
const { handleFor } = await import('../coach/handle.js');

// 23:10 UTC on a Tuesday: Wednesday already in Tokyo and Shanghai, still Tuesday in Lisbon.
const LATE = Date.parse('2026-12-08T23:10:00Z');
const metaAt = (tz, over) => payload.build(sampleState(over), { handle: handleFor('uid-clock'), kind: 'review', now: LATE, tz }).meta;

test('meta.today is the day where the person is, not the server\'s UTC day', () => {
  assert.equal(metaAt('Asia/Shanghai').today, '2026-12-09');
  assert.equal(metaAt('Asia/Tokyo').today, '2026-12-09');
  assert.equal(metaAt('Europe/Lisbon').today, '2026-12-08');
  assert.equal(metaAt('UTC').today, '2026-12-08');
});

test('meta.weekday is that day\'s weekday, numbered the way plan.week numbers days', () => {
  // 0 = Sunday, the numbering plan.week and the create prompt already use.
  assert.equal(metaAt('Asia/Shanghai').weekday, 3);
  assert.equal(metaAt('Europe/Lisbon').weekday, 2);
  // Read back off the date the payload carries, so the two can never disagree.
  for (const tz of ['Pacific/Kiritimati', 'Pacific/Midway', 'Asia/Kolkata', 'America/Sao_Paulo']) {
    const m = metaAt(tz);
    assert.equal(m.weekday, new Date(m.today + 'T12:00:00Z').getUTCDay(), tz);
  }
});

test('without a zone the payload keeps the UTC day it always had', () => {
  // Every client that sends none, and every scheduled job on a profile with no reminder set.
  for (const tz of [undefined, null, '', 'not a zone', 'Mars/Olympus']) {
    const m = metaAt(tz);
    assert.equal(m.today, '2026-12-08');
    assert.equal(m.weekday, 2);
  }
});

test('the zone never reaches the payload, only the day it produces', () => {
  const S = sampleState({ reminder: { on: true, time: '08:00', tz: 'Asia/Shanghai' } });
  const json = JSON.stringify(payload.build(S, { handle: handleFor('uid-clock'), kind: 'review', now: LATE }));
  assert.ok(!json.includes('Asia/Shanghai'), 'the payload carries no device data');
  assert.ok(!('timeZone' in JSON.parse(json).meta), 'no zone key either');
});

test('zoneOf reads the zone the app keeps, and refuses anything else', () => {
  assert.equal(payload.zoneOf(sampleState({ reminder: { tz: 'Asia/Shanghai' } })), 'Asia/Shanghai');
  // A profile that never set a reminder still has the check-in one (api/server.js reads both).
  assert.equal(payload.zoneOf(sampleState({ checkinReminder: { tz: 'Europe/Berlin' } })), 'Europe/Berlin');
  assert.equal(payload.zoneOf(sampleState({ reminder: { tz: 'Europe/Berlin' }, checkinReminder: { tz: 'Asia/Shanghai' } })), 'Europe/Berlin');
  // Numbers, objects and over-long strings are not zones.
  assert.equal(payload.zoneOf(sampleState({ reminder: { tz: 42 } })), null);
  assert.equal(payload.zoneOf(sampleState()), null);
  assert.equal(payload.zoneOf(null), null);
  assert.equal(payload.zoneTag('x'.repeat(64)), null);
  assert.equal(payload.zoneTag('Asia/Shanghai'), 'Asia/Shanghai');
  assert.equal(payload.zoneTag('Asia/NotACity'), null);
});

/* ---------- the per-profile cap follows the same day ---------- */

const userFile = uid => DIR + '/coach/' + uid + '.json';
const writeUser = (uid, rec) => {
  fs.mkdirSync(DIR + '/coach', { recursive: true });
  fs.writeFileSync(userFile(uid), JSON.stringify({ daily: null, current: null, pending: null, history: [], ...rec }), 'utf8');
};
const todayIn = tz => payload.clockIn(Date.now(), tz).date;

test('a count from another day is not spent today, and today\'s is', () => {
  const uid = 'u-cap-day';
  writeUser(uid, { daily: { date: todayIn('Asia/Shanghai'), count: 4 } });
  assert.equal(jobs.capState(uid, 'Asia/Shanghai').used, 4);
  // The same record, read a day earlier or later anywhere: the date is what decides.
  writeUser(uid, { daily: { date: '2020-01-01', count: 4 } });
  assert.equal(jobs.capState(uid, 'Asia/Shanghai').used, 0);
  assert.equal(jobs.capState(uid, 'UTC').used, 0);
});

test('capState reads the profile\'s own zone when the caller names none', () => {
  const uid = 'u-cap-zone';
  writeUser(uid, { daily: { date: todayIn('Asia/Shanghai'), count: 2 } });
  fs.writeFileSync(DIR + '/state-' + uid + '.json', JSON.stringify({ reminder: { tz: 'Asia/Shanghai' } }), 'utf8');
  assert.equal(jobs.userZone(uid), 'Asia/Shanghai');
  assert.deepEqual(jobs.capState(uid), jobs.capState(uid, 'Asia/Shanghai'));
  assert.equal(jobs.capState(uid).used, 2);
  // No state at all: no zone, and the UTC day as before.
  assert.equal(jobs.userZone('u-cap-nobody'), null);
  assert.equal(jobs.capState('u-cap-nobody').used, 0);
});
/* ---------- the scheduled tick asks on the person's clock, in every cadence ---------- */

const cfgStore = await import('../coach/config.js');
const cadence = await import('../coach/cadence.js');
const { forcePrivilegeVerdict } = await import('../coach/adapters/spawn.js');
cfgStore.save({ enabled: true, provider: 'fixture' });
forcePrivilegeVerdict({ ok: true, dropped: false, why: 'pinned by the test suite' });

// The clock the tick reads, as api/server.js userNow() hands it over.
const { mock } = await import('node:test');
function tickWith(uids, onNow) {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const t = cadence.startCadence({ users: () => uids.map(id => ({ id })), userNow: onNow });
    mock.timers.tick(61000);
    clearInterval(t);
  } finally { mock.timers.reset(); }
}

test('every mode reads the person\'s clock, not only the weekly slot', () => {
  // everyWorkouts has no weekday slot, and the tick used to hand it a null clock and a null zone.
  const seen = [];
  const S = sampleState({ reminder: { on: false, time: '08:00', tz: 'Asia/Shanghai' } });
  S.coach.cadence = { everyWorkouts: 1 };
  S.coach.cadenceFor = cadence.cadenceTarget(cfgStore.load());
  fs.writeFileSync(DIR + '/state-u-clock.json', JSON.stringify(S), 'utf8');
  tickWith(['u-clock'], tz => { seen.push(tz); return { date: '2026-12-09', hhmm: '08:00', weekday: 3 }; });
  assert.deepEqual(seen, ['Asia/Shanghai']);
});

test('a profile with no zone asks in UTC, as it always did', () => {
  const seen = [];
  const S = sampleState();
  S.coach.cadence = { everyWorkouts: 1 };
  S.coach.cadenceFor = cadence.cadenceTarget(cfgStore.load());
  fs.writeFileSync(DIR + '/state-u-noclock.json', JSON.stringify(S), 'utf8');
  tickWith(['u-noclock'], tz => { seen.push(tz); return { date: '2026-12-09', hhmm: '08:00', weekday: 3 }; });
  assert.deepEqual(seen, ['UTC']);
});
