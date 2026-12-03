// Recurring calls ("series"). A series is approved once; CallMe then keeps the next WINDOW_DAYS of
// its dates materialized as ordinary one-time schedules ("occurrences"), each with a predictable
// reminder_id "<series_id>-<YYYY-MM-DD>". Dispatch, snooze, keep_calling, receipts, replace and the
// cancel race logic therefore work unchanged: an occurrence is just a normal schedule.
//
//   create_series   new series (Noah approves)            -> series revision 1
//   replace_series  change pattern/time/message/policy     -> revision + 1; future unedited dates follow
//   end_series      stop it (from a date, or now)
//   cancel / replace on an occurrence's reminder_id         -> skip or move one day (series continues)
//
// Occurrence states live on the reminder: active | skipped | replaced | ended | removed | dropped.
import { TZ, MAX_SNOOZES, localParts, iso, inQuietHours, addDays, weekdayOf, localToMs, clock } from './policy.js';
import { normalizePolicy, canonical, sha256 } from './intake.js';

export const WINDOW_DAYS = 7;            // keep this many days of each series materialized
export const CHECKIN_DAYS = 56;          // ask Noah every 8 weeks whether to keep a series
export const KINDS = ['wake', 'leave_by', 'meeting_join', 'check_in'];
export const DAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_WORDS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;     // 80 max, so "<id>-YYYY-MM-DD" stays within 100
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, AT_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const SERIES_KEYS = ['version', 'action', 'command_id', 'series_id', 'label', 'kind', 'message', 'timezone', 'start_date', 'end_date', 'days', 'at', 'at_by_day', 'policy', 'pushover_alert'];
const END_KEYS = ['version', 'action', 'command_id', 'series_id', 'expected_revision', 'end_date'];
export const SERIES_ACTIONS = ['create_series', 'replace_series', 'end_series'];
export const occurrenceId = (seriesId, date) => `${seriesId}-${date}`;

function unknownKeys(o, allowed, where) {
  const extra = Object.keys(o).filter(k => !allowed.includes(k));
  if (extra.length) throw Error(`${where} has fields this version does not accept: ${extra.join(', ')}`);
}
const t12 = at => { const [h, m] = at.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const longDate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });

// ---------- pattern ----------
function parseDays(v) {
  if (v === 'daily') return [0, 1, 2, 3, 4, 5, 6];
  if (v === 'weekdays') return [0, 1, 2, 3, 4];
  if (Array.isArray(v) && v.length && v.every(d => DAY_NAMES.includes(d))) return [...new Set(v.map(d => DAY_NAMES.indexOf(d)))].sort();
  throw Error('"days" must be "daily", "weekdays", or a list such as ["mon","wed"]');
}
export const timeOn = (s, weekday) => (s.at_by_day && s.at_by_day[weekday]) || s.at;
export function coversDate(s, date) {
  return s.days.includes(weekdayOf(date)) && date >= s.start_date && (!s.end_date || date <= s.end_date);
}
export function patternText(s) {
  const d = s.days.join(',');
  const which = d === '0,1,2,3,4,5,6' ? 'Every day' : d === '0,1,2,3,4' ? 'Every weekday' : d === '5,6' ? 'Every weekend day'
    : 'Every ' + s.days.map(i => DAY_WORDS[i]).join(', ').replace(/, ([^,]*)$/, ' and $1');
  const odd = s.days.filter(i => s.at_by_day && s.at_by_day[i] && s.at_by_day[i] !== s.at);
  const times = ` at ${t12(s.at)}` + (odd.length ? ` (${odd.map(i => DAY_WORDS[i].slice(0, 3) + ' ' + t12(s.at_by_day[i])).join(', ')})` : '');
  return `${which}${times}, starting ${longDate(s.start_date)}` + (s.end_date ? `, until ${longDate(s.end_date)}` : '');
}
// The next n dates (on or after fromDate) the series would ring, with their local times.
export function nextDates(s, fromDate, n = 3, limitDays = 400) {
  const out = [];
  for (let i = 0, d = fromDate < s.start_date ? s.start_date : fromDate; out.length < n && i < limitDays; i++, d = addDays(d, 1)) {
    if (s.end_date && d > s.end_date) break;
    if (coversDate(s, d)) out.push({ date: d, at: timeOn(s, weekdayOf(d)) });
  }
  return out;
}

// ---------- intake ----------
export function normalizeSeriesCommand(c, now) {
  if (typeof c.series_id !== 'string' || !ID_RE.test(c.series_id)) throw Error('"series_id" must be 1-80 letters, digits, or . _ : -');
  if (c.action === 'end_series') {
    unknownKeys(c, END_KEYS, 'end_series command');
    if (!Number.isInteger(c.expected_revision) || c.expected_revision < 1) throw Error('"expected_revision" must be the series revision from its receipt');
    if (c.end_date !== undefined && c.end_date !== null && (typeof c.end_date !== 'string' || !DATE_RE.test(c.end_date))) throw Error('"end_date" must look like 2026-12-31');
    return { action: 'end_series', command_id: c.command_id, series_id: c.series_id, expected_revision: c.expected_revision, end_date: c.end_date || null };
  }
  const allowed = c.action === 'replace_series' ? [...SERIES_KEYS, 'expected_revision'] : SERIES_KEYS;
  unknownKeys(c, allowed, c.action + ' command');
  if (c.timezone !== TZ) throw Error(`"timezone" must be "${TZ}"`);
  if (typeof c.label !== 'string' || !c.label.trim() || c.label.length > 80) throw Error('"label" must be 1-80 characters');
  if (typeof c.message !== 'string' || !c.message.trim() || c.message.length > 700) throw Error('"message" must be 1-700 characters (the keypad menu is added after it)');
  if (!KINDS.includes(c.kind)) throw Error(`"kind" must be one of ${KINDS.join(', ')}`);
  if (typeof c.start_date !== 'string' || !DATE_RE.test(c.start_date) || isNaN(Date.parse(c.start_date))) throw Error('"start_date" must look like 2026-12-09');
  const today = localParts(now).date;
  if (c.start_date < today) throw Error('"start_date" must be today or later');
  if (c.end_date !== undefined && c.end_date !== null && (typeof c.end_date !== 'string' || !DATE_RE.test(c.end_date) || c.end_date < c.start_date)) throw Error('"end_date" must look like 2026-12-31 and not be before start_date');
  const days = parseDays(c.days);
  if (typeof c.at !== 'string' || !AT_RE.test(c.at)) throw Error('"at" must be a 24-hour time like "08:00"');
  const at_by_day = {};
  if (c.at_by_day !== undefined) {
    if (!c.at_by_day || typeof c.at_by_day !== 'object' || Array.isArray(c.at_by_day)) throw Error('"at_by_day" must be an object such as {"fri":"07:30"}');
    for (const [k, v] of Object.entries(c.at_by_day)) {
      const i = DAY_NAMES.indexOf(k);
      if (i < 0) throw Error(`"at_by_day" day "${k}" must be one of ${DAY_NAMES.join(', ')}`);
      if (!days.includes(i)) throw Error(`"at_by_day" names ${k}, which is not in "days"`);
      if (typeof v !== 'string' || !AT_RE.test(v)) throw Error(`"at_by_day".${k} must be a 24-hour time like "07:30"`);
      if (v !== c.at) at_by_day[i] = v;
    }
  }
  const policy = normalizePolicy(c.policy);
  if (policy.snooze_minutes && policy.max_snoozes > MAX_SNOOZES) throw Error('"policy.max_snoozes" is over the limit');
  if (!policy.allow_quiet_hours) for (const i of days) {
    const at = at_by_day[i] || c.at;
    if (inQuietHours(at)) throw Error(`${DAY_WORDS[i]} ${t12(at)} is in quiet hours (after 10:30 PM or before 5:00 AM); set "policy.allow_quiet_hours": true only if Noah agreed to it`);
  }
  if (c.pushover_alert !== undefined && typeof c.pushover_alert !== 'boolean') throw Error('"pushover_alert" must be true or false');
  const out = { action: c.action, command_id: c.command_id, series_id: c.series_id, label: c.label.trim(), kind: c.kind, message: c.message.trim(),
    timezone: TZ, start_date: c.start_date, end_date: c.end_date || null, days, at: c.at, at_by_day, policy, pushover_alert: c.pushover_alert === true };
  if (c.action === 'replace_series') {
    if (!Number.isInteger(c.expected_revision) || c.expected_revision < 1) throw Error('"expected_revision" must be the series revision from its receipt');
    out.expected_revision = c.expected_revision;
  }
  return out;
}
export const seriesContent = c => canonical({ label: c.label, kind: c.kind, message: c.message, start_date: c.start_date, end_date: c.end_date,
  days: c.days, at: c.at, at_by_day: c.at_by_day, policy: c.policy, pushover_alert: c.pushover_alert });

// Intake-time conflicts for a series command (returns a problem string, or null).
export async function seriesConflict(env, c) {
  const s = await env.DB.prepare('SELECT * FROM series WHERE series_id=?').bind(c.series_id).first();
  if (c.action === 'create_series') {
    if (s) return s.content_hash === c.content_hash ? `series_id "${c.series_id}" already exists with this content; check its receipt.` : `series_id "${c.series_id}" already exists. Use replace_series to change it.`;
    const staged = await env.DB.prepare("SELECT content_hash FROM commands WHERE action='create_series' AND reminder_id=? AND state='draft_received'").bind(c.series_id).first();
    if (staged) return staged.content_hash === c.content_hash ? `series_id "${c.series_id}" was already proposed with this content under another command_id.` : `series_id "${c.series_id}" is already proposed with different content.`;
    return null;
  }
  if (!s) return `series_id "${c.series_id}" is not an approved series.`;
  if (s.status !== 'active') return `series "${c.series_id}" has ended.`;
  if (s.revision !== c.expected_revision) return `series "${c.series_id}" is at revision ${s.revision}, not ${c.expected_revision}. Check the current receipt; nothing was changed.`;
  return null;
}

// ---------- rows ----------
const fromRow = r => r && ({ ...r, days: r.days.split(',').map(Number), at_by_day: Object.fromEntries((r.at_by_day || '').split(';').filter(Boolean).map(x => { const [d, t] = x.split('='); return [Number(d), t]; })),
  policy: { repeats: r.repeats, snooze_minutes: r.snooze_minutes, max_snoozes: r.max_snoozes, if_unacknowledged: r.until_ack ? 'keep_calling' : r.retry_minutes ? 'retry' : 'none',
    retry_every_minutes: r.retry_minutes, max_retries: r.max_retries, allow_quiet_hours: !!r.late_ok }, pushover_alert: !!r.pushover_alert });
export const getSeries = async (env, id) => fromRow(await env.DB.prepare('SELECT * FROM series WHERE series_id=?').bind(id).first());
export const listSeries = async env => (await env.DB.prepare('SELECT * FROM series ORDER BY status, label').all()).results.map(fromRow);
const atByDayText = m => Object.entries(m).map(([d, t]) => `${d}=${t}`).join(';');
const scheduleCols = (c, p) => [c.label, c.message, p.repeats, p.snooze_minutes, p.max_snoozes, p.retry_every_minutes, p.max_retries, p.if_unacknowledged === 'keep_calling' ? 1 : 0, p.allow_quiet_hours ? 1 : 0];

// ---------- materializing occurrences ----------
// Creates missing occurrences for the next WINDOW_DAYS (and optionally a specific date) of every active,
// switched-on series. An occurrence row is created once per date and never recreated, so a skipped,
// moved or deleted day stays that way. Dates whose call time has already passed are left alone.
export async function materialize(env, now = Date.now(), { seriesId = null, onlyDate = null } = {}) {
  const today = localParts(now).date, made = [];
  const all = seriesId ? [await getSeries(env, seriesId)].filter(Boolean) : await listSeries(env);
  for (const s of all) {
    if (s.status !== 'active' || !s.enabled) continue;
    const dates = onlyDate ? [onlyDate] : Array.from({ length: WINDOW_DAYS }, (_, i) => addDays(today, i));
    for (const date of dates) {
      if (!coversDate(s, date)) continue;
      if (await env.DB.prepare('SELECT 1 FROM occurrences WHERE series_id=? AND occurrence_date=?').bind(s.series_id, date).first()) continue;
      const at = timeOn(s, weekdayOf(date)), ms = localToMs(date, at), rid = occurrenceId(s.series_id, date);
      if (ms === null) {   // the time does not exist on this date (spring-forward): record it, never ring
        await env.DB.prepare("INSERT OR IGNORE INTO occurrences(series_id,occurrence_date,reminder_id,schedule_id,state,created_at) VALUES(?,?,?,?,'dst_gap',?)").bind(s.series_id, date, rid, null, iso(now)).run();
        continue;
      }
      if (ms <= now + 60000) continue;
      const sid = crypto.randomUUID(), p = s.policy;
      const r = await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO occurrences(series_id,occurrence_date,reminder_id,schedule_id,state,created_at) VALUES(?,?,?,?,'scheduled',?)").bind(s.series_id, date, rid, sid, iso(now)),
        env.DB.prepare(`INSERT INTO schedules(id,label,message,repeats,snooze_minutes,max_snoozes,retry_minutes,max_retries,until_ack,late_ok,at,days,once_date,enabled,created_at,revision,reminder_id,source,series_id,occurrence_date,kind,pinned)
          SELECT ?,?,?,?,?,?,?,?,?,?,?,'once',?,1,?,1,?,?,?,?,?,0 WHERE changes()=1`).bind(sid, ...scheduleCols(s, p), at, date, iso(now), rid, 'series:' + s.series_id, s.series_id, date, s.kind),
        env.DB.prepare(`INSERT INTO reminders(reminder_id,content_hash,schedule_id,command_id,call_at,planned_text_at,status,created_at,series_id)
          SELECT ?,?,?,?,?,NULL,'active',?,? WHERE EXISTS (SELECT 1 FROM schedules WHERE id=?)`).bind(rid, s.content_hash, sid, s.command_id, iso(ms), iso(now), s.series_id, sid),
      ]);
      if (r[0].meta.changes) made.push(rid);
    }
  }
  return made;
}

// If reminder_id names a not-yet-materialized date of an active series (within 62 days), materialize it,
// so Instinct can skip or move a day before it enters the 7-day window.
export async function ensureOccurrence(env, reminderId, now = Date.now()) {
  const m = /^(.+)-(\d{4}-\d{2}-\d{2})$/.exec(reminderId || '');
  if (!m) return false;
  const s = await getSeries(env, m[1]);
  if (!s || m[2] > addDays(localParts(now).date, 62)) return false;
  return (await materialize(env, now, { seriesId: s.series_id, onlyDate: m[2] })).length > 0;
}

// The default wake-up occurrence a one-off wake call on `date` would replace (materialized on demand).
export async function defaultWakeOn(env, date, now = Date.now()) {
  for (const s of await listSeries(env)) {
    if (s.kind !== 'wake' || s.status !== 'active' || !s.enabled || !coversDate(s, date)) continue;
    await materialize(env, now, { seriesId: s.series_id, onlyDate: date });
    const o = await env.DB.prepare("SELECT o.reminder_id,o.schedule_id,r.status,s.at FROM occurrences o JOIN reminders r ON r.reminder_id=o.reminder_id JOIN schedules s ON s.id=o.schedule_id WHERE o.series_id=? AND o.occurrence_date=?").bind(s.series_id, date).first();
    if (o && o.status === 'active') return { ...o, series_id: s.series_id, label: s.label };
  }
  return null;
}

// ---------- approval ----------
const notDispatched = sid => `NOT EXISTS (SELECT 1 FROM runs WHERE schedule_id='${sid.replace(/'/g, '')}')`;
export async function approveSeries(env, c, now) {
  const done = async (state, detail, rev = null) => { await env.DB.prepare('UPDATE commands SET state=?,detail=?,decided_at=?,schedule_revision=? WHERE command_id=?').bind(state, detail, iso(now), rev, c.command_id).run(); return { label: (c.label || c.series_id) + ' (series)', text: detail }; };
  const s = await getSeries(env, c.series_id);
  if (c.action === 'create_series') {
    if (s) return done('conflict', 'A series with this series_id already exists; nothing changed.');
    const p = c.policy;
    await env.DB.prepare(`INSERT INTO series(series_id,label,kind,message,repeats,snooze_minutes,max_snoozes,retry_minutes,max_retries,until_ack,late_ok,days,at,at_by_day,start_date,end_date,pushover_alert,enabled,status,revision,command_id,content_hash,checkin_due,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,'active',1,?,?,?,?,?)`).bind(c.series_id, c.label, c.kind, c.message, p.repeats, p.snooze_minutes, p.max_snoozes, p.retry_every_minutes, p.max_retries,
      p.if_unacknowledged === 'keep_calling' ? 1 : 0, p.allow_quiet_hours ? 1 : 0, c.days.join(','), c.at, atByDayText(c.at_by_day), c.start_date, c.end_date, c.pushover_alert ? 1 : 0,
      c.command_id, c.content_hash, addDays(localParts(now).date, CHECKIN_DAYS), iso(now), iso(now)).run();
    await materialize(env, now, { seriesId: c.series_id });
    return done('approved', 'Approved by Noah: ' + patternText(c), 1);
  }
  if (!s || s.status !== 'active') return done('conflict', 'Series is unknown or has ended; nothing changed.');
  if (s.revision !== c.expected_revision) return done('conflict', `Series is at revision ${s.revision}, not ${c.expected_revision}; nothing changed.`);
  const today = localParts(now).date;
  const future = (await env.DB.prepare(`SELECT o.occurrence_date,o.reminder_id,sc.id AS sid,sc.pinned,r.status FROM occurrences o JOIN schedules sc ON sc.id=o.schedule_id
    JOIN reminders r ON r.reminder_id=o.reminder_id WHERE o.series_id=? AND o.occurrence_date>=?`).bind(c.series_id, today).all()).results;
  const stmts = [];
  if (c.action === 'end_series') {
    const from = c.end_date && c.end_date >= today ? c.end_date : null;   // last date that still rings
    stmts.push(env.DB.prepare("UPDATE series SET status='ended',enabled=0,end_date=?,revision=revision+1,updated_at=? WHERE series_id=?").bind(from || today, iso(now), c.series_id));
    for (const o of future) {
      if (o.status !== 'active' || (from && o.occurrence_date <= from)) continue;
      const ms = await occMs(env, o.sid);
      if (ms !== null && ms <= now + 60000) continue;   // ringing now or about to: leave it
      stmts.push(env.DB.prepare(`UPDATE schedules SET enabled=0 WHERE id=? AND ${notDispatched(o.sid)}`).bind(o.sid),
        env.DB.prepare(`UPDATE reminders SET status='ended' WHERE reminder_id=? AND ${notDispatched(o.sid)}`).bind(o.reminder_id));
    }
    await env.DB.batch(stmts);
    await done('ended', `Ended by Noah${from ? '; last call on ' + longDate(from) : ''}.`, s.revision + 1);
    return { label: s.label + ' (series)', text: 'ended' };
  }
  // replace_series: update the series, then bring future unedited, undispatched dates in line.
  const p = c.policy;
  stmts.push(env.DB.prepare(`UPDATE series SET label=?,kind=?,message=?,repeats=?,snooze_minutes=?,max_snoozes=?,retry_minutes=?,max_retries=?,until_ack=?,late_ok=?,days=?,at=?,at_by_day=?,start_date=?,end_date=?,pushover_alert=?,
    revision=revision+1,command_id=?,content_hash=?,updated_at=? WHERE series_id=?`).bind(c.label, c.kind, c.message, p.repeats, p.snooze_minutes, p.max_snoozes, p.retry_every_minutes, p.max_retries,
    p.if_unacknowledged === 'keep_calling' ? 1 : 0, p.allow_quiet_hours ? 1 : 0, c.days.join(','), c.at, atByDayText(c.at_by_day), c.start_date, c.end_date, c.pushover_alert ? 1 : 0, c.command_id, c.content_hash, iso(now), c.series_id));
  for (const o of future) {
    if (o.pinned || o.status !== 'active') continue;          // a day Noah or Instinct changed stays as it is
    const old = await occMs(env, o.sid);
    if (old !== null && old <= now + 60000) continue;
    if (coversDate(c, o.occurrence_date)) {
      const at = timeOn(c, weekdayOf(o.occurrence_date)), ms = localToMs(o.occurrence_date, at);
      if (ms === null || ms <= now + 60000) continue;
      stmts.push(env.DB.prepare(`UPDATE schedules SET label=?,message=?,repeats=?,snooze_minutes=?,max_snoozes=?,retry_minutes=?,max_retries=?,until_ack=?,late_ok=?,at=?,kind=?,revision=revision+1 WHERE id=? AND ${notDispatched(o.sid)}`)
        .bind(...scheduleCols(c, p), at, c.kind, o.sid), env.DB.prepare(`UPDATE reminders SET call_at=?,content_hash=? WHERE reminder_id=? AND ${notDispatched(o.sid)}`).bind(iso(ms), c.content_hash, o.reminder_id));
    } else {
      stmts.push(env.DB.prepare(`UPDATE schedules SET enabled=0 WHERE id=? AND ${notDispatched(o.sid)}`).bind(o.sid),
        env.DB.prepare(`UPDATE reminders SET status='removed' WHERE reminder_id=? AND ${notDispatched(o.sid)}`).bind(o.reminder_id));
    }
  }
  await env.DB.batch(stmts);
  await materialize(env, now, { seriesId: c.series_id });
  await done('approved', 'Approved by Noah: ' + patternText(c), s.revision + 1);
  return { label: c.label + ' (series)', text: 'changed' };
}
async function occMs(env, sid) {
  const s = await env.DB.prepare('SELECT once_date,at FROM schedules WHERE id=?').bind(sid).first();
  return s ? localToMs(s.once_date, s.at) : null;
}

// ---------- the dispatcher side ----------
// An occurrence whose time passed (by 5+ minutes) without being dispatched (master pause, downtime)
// is "dropped": never placed late, and recorded as an event so the series receipt reports it.
export async function sweepDropped(env, now = Date.now()) {
  const rows = (await env.DB.prepare(`SELECT sc.id,sc.once_date,sc.at,sc.reminder_id,sc.series_id FROM schedules sc JOIN reminders r ON r.reminder_id=sc.reminder_id
    WHERE sc.series_id IS NOT NULL AND sc.enabled=1 AND r.status='active' AND NOT EXISTS (SELECT 1 FROM runs WHERE schedule_id=sc.id)`).all()).results;
  const dropped = [];
  for (const o of rows) {
    const ms = localToMs(o.once_date, o.at);
    if (ms === null || ms > now - 5 * 60000) continue;
    const res = await env.DB.batch([
      env.DB.prepare(`UPDATE schedules SET enabled=0 WHERE id=? AND enabled=1 AND NOT EXISTS (SELECT 1 FROM runs WHERE schedule_id=?)`).bind(o.id, o.id),
      env.DB.prepare(`INSERT INTO events(at,schedule_id,reminder_id,fire_key,call_id,kind,call_status,digits,outcome) SELECT ?,?,?,?,NULL,'not_dispatched',NULL,NULL,'dropped' WHERE changes()=1`)
        .bind(iso(now), o.id, o.reminder_id, 'drop|' + o.reminder_id),
      env.DB.prepare(`UPDATE reminders SET status='dropped' WHERE reminder_id=? AND EXISTS (SELECT 1 FROM events WHERE fire_key=?)`).bind(o.reminder_id, 'drop|' + o.reminder_id),
    ]);
    if (res[0].meta.changes) dropped.push(o.reminder_id);
  }
  return dropped;
}

// Calls that should also get a Pushover alert, dispatched in the last 15 minutes and not yet handed out.
// Each is handed to the helper script once (claimed atomically).
export async function dueAlerts(env, now = Date.now()) {
  const rows = (await env.DB.prepare(`SELECT o.series_id,o.occurrence_date,o.reminder_id,s.label,s.message,sc.at,r.started_at FROM occurrences o
    JOIN series s ON s.series_id=o.series_id JOIN schedules sc ON sc.id=o.schedule_id JOIN runs r ON r.schedule_id=sc.id
    WHERE s.pushover_alert=1 AND o.alerted_at IS NULL AND r.started_at>=? AND r.call_id IS NOT NULL`).bind(iso(now - 15 * 60000)).all()).results;
  const out = [];
  for (const a of rows) {
    const c = await env.DB.prepare('UPDATE occurrences SET alerted_at=? WHERE reminder_id=? AND alerted_at IS NULL').bind(iso(now), a.reminder_id).run();
    if (c.meta.changes) out.push({ series_id: a.series_id, occurrence_date: a.occurrence_date, reminder_id: a.reminder_id,
      title: `${t12(a.at)}: ${a.label}`.slice(0, 250), message: a.message.slice(0, 1000) });
  }
  return out;
}

// ---------- receipts and reports ----------
export async function seriesReceipt(env, c, out, now = Date.now()) {
  const s = await getSeries(env, c.reminder_id);
  out.series_id = c.reminder_id;
  if (!s || !['approved', 'ended'].includes(c.state)) return out;
  out.series_revision = s.revision;
  out.pattern = patternText(s);
  out.kind = s.kind;
  const today = localParts(now).date;
  const upcoming = (await env.DB.prepare(`SELECT o.occurrence_date,o.reminder_id,r.status,sc.at,sc.pinned FROM occurrences o LEFT JOIN reminders r ON r.reminder_id=o.reminder_id
    LEFT JOIN schedules sc ON sc.id=o.schedule_id WHERE o.series_id=? AND o.occurrence_date>=? ORDER BY o.occurrence_date`).bind(s.series_id, today).all()).results;
  const next = upcoming.find(o => o.status === 'active' && localToMs(o.occurrence_date, o.at) > now);
  const nd = nextDates(s, today, 3).filter(d => localToMs(d.date, d.at) > now);
  out.call_at = next ? iso(localToMs(next.occurrence_date, next.at)) : nd[0] ? iso(localToMs(nd[0].date, nd[0].at)) : null;
  out.next_dates = nd.map(d => `${d.date} ${d.at}`);
  out.changed_days = upcoming.filter(o => o.status !== 'active' || o.pinned).map(o => ({ date: o.occurrence_date, reminder_id: o.reminder_id, status: o.pinned && o.status === 'active' ? 'edited' : o.status }));
  if (c.action === 'end_series' || s.status === 'ended') out.state = 'ended';
  else if (c.schedule_revision && s.revision > c.schedule_revision) { out.state = 'replaced'; out.detail = `Series changed to revision ${s.revision}.`; }
  else if (!s.enabled) out.state = 'turned_off_by_owner';
  else {
    const settings = await env.DB.prepare('SELECT paused FROM settings WHERE id=1').first();
    out.state = (!settings || settings.paused || !env.CALLME_SECRET) ? 'saved_inactive' : 'armed';
  }
  out.events = (await env.DB.prepare(`SELECT e.at,e.kind,e.call_status,e.digits,e.outcome,e.reminder_id,o.occurrence_date FROM events e JOIN occurrences o ON o.reminder_id=e.reminder_id
    WHERE o.series_id=? AND e.at>=? ORDER BY e.id`).bind(s.series_id, c.decided_at || '').all()).results.map(e => ({ ...e, series_id: s.series_id }));
  return out;
}

export async function standingCalls(env, now = Date.now()) {
  const today = localParts(now).date, out = [];
  for (const s of await listSeries(env)) {
    const occ = (await env.DB.prepare(`SELECT o.occurrence_date,o.reminder_id,o.state AS occ_state,r.status,r.replaced_by,sc.at,sc.pinned FROM occurrences o LEFT JOIN reminders r ON r.reminder_id=o.reminder_id
      LEFT JOIN schedules sc ON sc.id=o.schedule_id WHERE o.series_id=? AND o.occurrence_date>=? AND o.occurrence_date<? ORDER BY o.occurrence_date`).bind(s.series_id, today, addDays(today, WINDOW_DAYS)).all()).results;
    out.push({ series_id: s.series_id, label: s.label, kind: s.kind, pattern: patternText(s), status: s.status, on: !!s.enabled, revision: s.revision,
      message: s.message, policy: s.policy, pushover_alert: s.pushover_alert, checkin_due: s.checkin_due, checkin_overdue: s.status === 'active' && s.checkin_due <= today,
      next_dates: nextDates(s, today, 3).map(d => `${d.date} ${d.at}`),
      changed_days: occ.filter(o => o.occ_state === 'dst_gap' || o.status !== 'active' || o.pinned).map(o => ({ date: o.occurrence_date, reminder_id: o.reminder_id,
        status: o.occ_state === 'dst_gap' ? 'dst_gap' : o.pinned && o.status === 'active' ? 'edited' : o.status, replaced_by: o.replaced_by || null })) });
  }
  return out;
}
export { patternText as describeSeries, t12, longDate };

// ---------- owner actions in the app ----------
// Turn a series off or on. Off: its future, unedited, undispatched days stop (and come back when it is
// turned on again; days whose time passed meanwhile are not backfilled).
export async function setSeriesOn(env, seriesId, on, now = Date.now()) {
  const s = await getSeries(env, seriesId);
  if (!s || s.status !== 'active') return false;
  const today = localParts(now).date;
  const rows = (await env.DB.prepare(`SELECT sc.id,sc.once_date,sc.at FROM occurrences o JOIN schedules sc ON sc.id=o.schedule_id JOIN reminders r ON r.reminder_id=o.reminder_id
    WHERE o.series_id=? AND o.occurrence_date>=? AND sc.pinned=0 AND r.status='active'`).bind(seriesId, today).all()).results;
  const stmts = [env.DB.prepare('UPDATE series SET enabled=?,updated_at=? WHERE series_id=?').bind(on ? 1 : 0, iso(now), seriesId)];
  for (const o of rows) {
    const ms = localToMs(o.once_date, o.at);
    if (ms === null || ms <= now + 60000) continue;
    stmts.push(env.DB.prepare(`UPDATE schedules SET enabled=? WHERE id=? AND ${notDispatched(o.id)}`).bind(on ? 1 : 0, o.id));
  }
  await env.DB.batch(stmts);
  if (on) await materialize(env, now, { seriesId });
  return true;
}
export async function endSeriesByOwner(env, seriesId, now = Date.now()) {
  const s = await getSeries(env, seriesId);
  if (!s || s.status !== 'active') return false;
  const today = localParts(now).date;
  const rows = (await env.DB.prepare(`SELECT sc.id,sc.once_date,sc.at,o.reminder_id FROM occurrences o JOIN schedules sc ON sc.id=o.schedule_id JOIN reminders r ON r.reminder_id=o.reminder_id
    WHERE o.series_id=? AND o.occurrence_date>=? AND r.status='active'`).bind(seriesId, today).all()).results;
  const stmts = [env.DB.prepare("UPDATE series SET status='ended',enabled=0,end_date=?,revision=revision+1,updated_at=? WHERE series_id=?").bind(today, iso(now), seriesId)];
  for (const o of rows) {
    const ms = localToMs(o.once_date, o.at);
    if (ms !== null && ms <= now + 60000) continue;
    stmts.push(env.DB.prepare(`UPDATE schedules SET enabled=0 WHERE id=? AND ${notDispatched(o.id)}`).bind(o.id),
      env.DB.prepare(`UPDATE reminders SET status='ended' WHERE reminder_id=? AND ${notDispatched(o.id)}`).bind(o.reminder_id));
  }
  await env.DB.batch(stmts);
  return true;
}
// The 8-week check-in: "keep it" pushes the next check-in out another 8 weeks.
export async function keepSeries(env, seriesId, now = Date.now()) {
  const r = await env.DB.prepare("UPDATE series SET checkin_due=?,updated_at=? WHERE series_id=? AND status='active'").bind(addDays(localParts(now).date, CHECKIN_DAYS), iso(now), seriesId).run();
  return r.meta.changes > 0;
}
