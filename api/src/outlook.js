// Read-only mirror of an Outlook calendar, from its published ICS link
// (Outlook → Settings → Calendar → Shared calendars → Publish a calendar).
//
// Every OUTLOOK_SYNC_MINUTES the feed is fetched, recurrences are expanded
// into concrete occurrences for a window around today, and the whole set
// replaces what was stored before. Edits happen in Outlook, never here.
// If a fetch fails, the last good copy stays on the calendar.

import ICAL from 'ical.js';
import { q, pool } from './db.js';

const PAST_DAYS = 120;
const FUTURE_DAYS = 550;
const MAX_PER_SERIES = 1000;

// Outlook names zones the Windows way. It ships a VTIMEZONE for each one it
// uses, which ical.js registers, so this map is only a safety net.
const WINDOWS_ZONES = {
  'GMT Standard Time': 'Europe/London',
  'Greenwich Standard Time': 'Atlantic/Reykjavik',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Eastern Standard Time': 'America/New_York',
  'Pacific Standard Time': 'America/Los_Angeles',
  UTC: 'UTC'
};

export const outlookUrl = () =>
  String(process.env.OUTLOOK_ICS_URL || '').trim().replace(/^webcal:\/\//i, 'https://');

export const outlookCalendar = () => process.env.OUTLOOK_CALENDAR || 'matt';

const status = { lastSync: null, lastError: null, count: 0, syncing: false };

export function outlookStatus() {
  return {
    configured: Boolean(outlookUrl()),
    calendar: outlookCalendar(),
    every_minutes: syncMinutes(),
    last_sync: status.lastSync,
    last_error: status.lastError,
    count: status.count
  };
}

function syncMinutes() {
  const n = Number(process.env.OUTLOOK_SYNC_MINUTES);
  return Number.isFinite(n) && n >= 5 ? n : 15;
}

export async function ensureOutlookSchema() {
  await q(`CREATE TABLE IF NOT EXISTS outlook_events (
    id          TEXT PRIMARY KEY,
    uid         TEXT NOT NULL,
    title       TEXT NOT NULL,
    description TEXT,
    location    TEXT,
    starts_at   TIMESTAMPTZ NOT NULL,
    ends_at     TIMESTAMPTZ NOT NULL,
    all_day     BOOLEAN NOT NULL DEFAULT FALSE,
    synced_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS outlook_events_range_idx ON outlook_events (starts_at, ends_at)');
  const { rows } = await q('SELECT count(*)::int AS n, max(synced_at) AS at FROM outlook_events');
  status.count = rows[0].n;
  status.lastSync = rows[0].at ? new Date(rows[0].at).toISOString() : null;
}

/** Register the feed's VTIMEZONEs, plus IANA aliases for Windows names it lacks. */
function registerZones(vcal) {
  for (const vtz of vcal.getAllSubcomponents('vtimezone')) {
    const tzid = vtz.getFirstPropertyValue('tzid');
    if (tzid && !ICAL.TimezoneService.has(tzid)) {
      ICAL.TimezoneService.register(new ICAL.Timezone({ component: vtz, tzid }));
    }
  }
}

/**
 * A time as a JS Date. Zoned times convert through their zone; floating
 * times, and zones we can't resolve, are read in the container's TZ.
 */
function toDate(time) {
  const tzid = time.timezone || time.zone?.tzid;
  if (tzid && tzid !== 'floating' && !ICAL.TimezoneService.has(tzid) && WINDOWS_ZONES[tzid]) {
    return zonedToDate(time, WINDOWS_ZONES[tzid]);
  }
  return time.toJSDate();
}

/** Wall-clock time in an IANA zone → instant, without a tz library. */
function zonedToDate(t, zone) {
  const guess = Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(new Date(guess)).map((p) => [p.type, p.value])
  );
  const asZone = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return new Date(guess - (asZone - guess));
}

const clip = (s, n) => (s == null || s === '' ? null : String(s).slice(0, n));

/** One stored row from an event (or an occurrence's start/end). */
function row(ev, start, end, idSuffix) {
  const allDay = start.isDate;
  let startsAt;
  let endsAt;
  if (allDay) {
    // Local midnight to 23:59:59 on the last day, matching how the
    // dashboard stores its own all-day events. DTEND is exclusive.
    startsAt = start.toJSDate();
    const last = end ? end.toJSDate() : new Date(startsAt.getTime() + 864e5);
    endsAt = new Date(Math.max(last.getTime() - 1000, startsAt.getTime()));
  } else {
    startsAt = toDate(start);
    endsAt = end ? toDate(end) : startsAt;
    if (endsAt < startsAt) endsAt = startsAt;
  }

  // Private appointments stay private on a kitchen wall.
  const priv = String(ev.component.getFirstPropertyValue('class') || '').toUpperCase() === 'PRIVATE';
  return {
    id: 'outlook:' + ev.uid + (idSuffix ? ':' + idSuffix : ''),
    uid: ev.uid,
    title: priv ? 'Busy' : clip(ev.summary, 300) || '(no title)',
    description: priv ? null : clip(ev.description, 2000),
    location: priv ? null : clip(ev.location, 300),
    starts_at: startsAt,
    ends_at: endsAt,
    all_day: allDay
  };
}

const cancelled = (comp) =>
  String(comp.getFirstPropertyValue('status') || '').toUpperCase() === 'CANCELLED';

/** Parse an ICS document into concrete occurrences overlapping the window. */
export function parseOutlook(text, now = new Date()) {
  const vcal = new ICAL.Component(ICAL.parse(text));
  registerZones(vcal);

  const winStart = new Date(now.getTime() - PAST_DAYS * 864e5);
  const winEnd = new Date(now.getTime() + FUTURE_DAYS * 864e5);
  const overlaps = (r) => r.ends_at >= winStart && r.starts_at <= winEnd;

  // Group masters with their modified occurrences (RECURRENCE-ID).
  const masters = new Map();
  const exceptions = [];
  for (const comp of vcal.getAllSubcomponents('vevent')) {
    const ev = new ICAL.Event(comp);
    if (!ev.uid || !ev.startDate) continue;
    if (comp.hasProperty('recurrence-id')) exceptions.push(ev);
    else masters.set(ev.uid, ev);
  }
  const orphans = [];
  for (const ex of exceptions) {
    const master = masters.get(ex.uid);
    if (master && master.isRecurring()) master.relateException(ex);
    else orphans.push(ex);
  }

  const out = [];
  for (const ev of masters.values()) {
    if (cancelled(ev.component)) continue;
    if (!ev.isRecurring()) {
      const r = row(ev, ev.startDate, ev.endDate);
      if (overlaps(r)) out.push(r);
      continue;
    }
    const it = ev.iterator();
    for (let i = 0, next; i < MAX_PER_SERIES && (next = it.next()); i++) {
      const occ = ev.getOccurrenceDetails(next);
      const item = occ.item; // the exception's own event when overridden
      if (cancelled(item.component)) continue;
      const r = row(item, occ.startDate, occ.endDate, next.toICALString());
      if (r.starts_at > winEnd) break;
      if (overlaps(r)) out.push(r);
    }
  }
  // A changed occurrence whose series isn't in the feed: show it as is.
  for (const ex of orphans) {
    if (cancelled(ex.component)) continue;
    const r = row(ex, ex.startDate, ex.endDate, ex.recurrenceId?.toICALString());
    if (overlaps(r)) out.push(r);
  }

  // Ids must be unique for the primary key.
  const seen = new Set();
  return out.filter((r) => (seen.has(r.id) ? false : seen.add(r.id)));
}

/** Fetch, parse and replace the stored copy. Safe to call concurrently. */
export async function syncOutlook(log) {
  const url = outlookUrl();
  if (!url || status.syncing) return outlookStatus();
  status.syncing = true;
  try {
    const res = await fetch(url, {
      headers: { Accept: 'text/calendar' },
      signal: AbortSignal.timeout(30_000)
    });
    if (!res.ok) throw new Error(`Outlook feed returned ${res.status} ${res.statusText}`);
    const text = await res.text();
    if (!text.includes('BEGIN:VCALENDAR')) throw new Error('Outlook feed is not an ICS calendar');
    const rows = parseOutlook(text);

    // Replace atomically, so the calendar never shows a half-written set.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM outlook_events');
      for (let i = 0; i < rows.length; i += 200) {
        const chunk = rows.slice(i, i + 200);
        const vals = [];
        const tuples = chunk.map((r) => {
          vals.push(r.id, r.uid, r.title, r.description, r.location, r.starts_at, r.ends_at, r.all_day);
          const b = vals.length - 8;
          return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8})`;
        });
        await client.query(
          `INSERT INTO outlook_events (id, uid, title, description, location, starts_at, ends_at, all_day)
           VALUES ${tuples.join(',')}`,
          vals
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    status.lastSync = new Date().toISOString();
    status.lastError = null;
    status.count = rows.length;
    log?.info(`outlook: synced ${rows.length} occurrences`);
  } catch (err) {
    status.lastError = err.cause?.message ? `${err.message}: ${err.cause.message}` : err.message;
    log?.warn(`outlook sync failed: ${err.message}`);
  } finally {
    status.syncing = false;
  }
  return outlookStatus();
}

/** Stored Outlook occurrences overlapping [start, end], shaped like dashboard events. */
export async function outlookBetween(start, end) {
  if (!outlookUrl()) return [];
  const { rows } = await q(
    `SELECT o.id, o.title, o.description, o.location, o.starts_at, o.ends_at, o.all_day,
            c.slug AS calendar, c.colour, c.label AS calendar_label
       FROM outlook_events o
       LEFT JOIN calendars c ON c.slug = $3
      WHERE o.ends_at >= $1 AND o.starts_at <= $2`,
    [start, end, outlookCalendar()]
  );
  return rows.map((r) => ({
    ...r,
    calendar: r.calendar || outlookCalendar(),
    colour: r.colour || '#0078d4',
    calendar_label: r.calendar_label || 'Outlook',
    source: 'outlook',
    read_only: true,
    recur_freq: null
  }));
}
