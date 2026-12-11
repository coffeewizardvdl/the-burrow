import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type DB } from '../server/db.ts';
import { rid } from '../server/lib/ids.ts';
import { allMigrations } from '../server/modules/index.ts';
import { configureHomeAssistant, HomeAssistantClient } from '../server/ha.ts';
import { feedConfig, feedRow, liveFeeds, seedFeeds } from '../server/modules/calendar/feeds.ts';
import {
  HA_CALENDAR_MISCONFIGURED,
  HA_CALENDAR_NO_HOUSE,
  haEventId,
} from '../server/modules/calendar/ha-source.ts';
import { dormantReason, syncFeed } from '../server/modules/calendar/sync.ts';
import { isCalendarDemo } from '../server/demo/index.ts';
import { seedUsers } from '../server/seed.ts';

const NOW = Date.parse('2026-12-11T16:00:00Z');
const ENV = [
  'BURROW_CAL_FAMILY_HA_ENTITY',
  'BURROW_HASS_URL',
  'BURROW_HASS_TOKEN',
  'BURROW_HA_URL',
  'BURROW_HA_TOKEN',
  'BURROW_CAL_CLIENT_ID',
  'BURROW_CAL_CLIENT_SECRET',
  'BURROW_CAL_FAMILY_REFRESH_TOKEN',
  'BURROW_CAL_FAMILY_CALENDAR_ID',
  'BURROW_CAL_WORK_REFRESH_TOKEN',
  'BURROW_TZ',
  'BURROW_DEMO_MODE',
] as const;
const saved = new Map<string, string | undefined>();

/** What HA's GET /api/calendars/<entity> answers for a CalDAV (iCloud) calendar. */
const HA_EVENTS = [
  { start: { date: '2026-12-12' }, end: { date: '2026-12-13' }, summary: 'Recital', description: null, location: null, uid: 'A1@icloud', recurrence_id: null, rrule: null },
  { start: { dateTime: '2026-12-12T10:00:00-07:00' }, end: { dateTime: '2026-12-12T11:00:00-07:00' }, summary: 'Coffee', description: null, location: 'Cafe\n1 Main St', uid: 'B2@icloud', recurrence_id: null, rrule: null },
  { start: { dateTime: '2026-12-14T19:00:00-07:00' }, end: { dateTime: '2026-12-14T20:00:00-07:00' }, summary: 'Small group', uid: 'C3@icloud', recurrence_id: '20261214T190000', rrule: 'FREQ=WEEKLY' },
  { start: { dateTime: '2026-12-21T19:00:00-07:00' }, end: { dateTime: '2026-12-21T20:00:00-07:00' }, summary: 'Small group', uid: 'C3@icloud', recurrence_id: '20261221T190000', rrule: 'FREQ=WEEKLY' },
  { start: { dateTime: '2026-12-15T09:00:00-07:00' }, end: { dateTime: '2026-12-15T09:30:00-07:00' }, summary: '', uid: null },
  { summary: 'no start at all', uid: 'D4@icloud' },
];

let tmp = '';
let seen: { url: string; auth: string | null }[] = [];

function freshDb(): DB {
  const db = openDb(join(tmp, `${rid('ha')}.sqlite`), allMigrations());
  seedUsers(db);
  seedFeeds(db, NOW);
  return db;
}

/** The house's shared client, answering every request with `body` (never started: no socket). */
function answer(status: number, body: unknown): void {
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof globalThis.fetch;
  configureHomeAssistant(new HomeAssistantClient('http://ha.test:8123', 'ha-token', { fetch }));
}

function configureHA(): void {
  process.env.BURROW_CAL_FAMILY_HA_ENTITY = 'calendar.home';
  process.env.BURROW_HASS_URL = 'http://ha.test:8123/';
  process.env.BURROW_HASS_TOKEN = 'ha-token';
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'burrow-calendar-ha-'));
  for (const name of ENV) saved.set(name, process.env[name]);
});
beforeEach(() => {
  for (const name of ENV) delete process.env[name];
  process.env.BURROW_TZ = 'America/Edmonton';
  seen = [];
});
afterEach(() => configureHomeAssistant(null));
afterAll(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe('family feed from a Home Assistant calendar', () => {
  test('the entity setting makes the family feed an HA feed that needs no OAuth client', () => {
    configureHA();
    const family = feedConfig('family');
    expect(family.source).toBe('ha');
    expect(family.haEntity).toBe('calendar.home');
    expect(family.configured).toBe(true);
    expect(liveFeeds().map((f) => f.id)).toEqual(['family']);
    expect(dormantReason()).toBeNull();
  });

  test('mirrors timed, all-day and repeating events through toRow', async () => {
    configureHA();
    answer(200, HA_EVENTS);
    const db = freshDb();
    const outcome = await syncFeed(db, 'family', NOW);
    expect(outcome).toEqual({ feed: 'family', result: 'synced', events: 5 });

    expect(seen).toHaveLength(1);
    expect(seen[0]!.auth).toBe('Bearer ha-token');
    const url = new URL(seen[0]!.url);
    expect(url.origin + url.pathname).toBe('http://ha.test:8123/api/calendars/calendar.home');
    expect(Date.parse(url.searchParams.get('start')!)).toBeLessThan(NOW);
    expect(Date.parse(url.searchParams.get('end')!)).toBeGreaterThan(NOW);

    const rows = db
      .query<{ id: string; title: string; all_day: number; start_at: number | null; start_date: string | null; end_date: string | null; location: string | null }, []>(
        "SELECT id, title, all_day, start_at, start_date, end_date, location FROM calendar_events WHERE feed_id = 'family' ORDER BY COALESCE(start_date, '') , start_at",
      )
      .all();
    const byTitle = (title: string) => rows.filter((r) => r.title === title);
    expect(byTitle('Recital')[0]).toMatchObject({ all_day: 1, start_date: '2026-12-12', end_date: '2026-12-13' });
    expect(byTitle('Coffee')[0]).toMatchObject({ all_day: 0, start_at: Date.parse('2026-12-12T17:00:00Z'), location: 'Cafe\n1 Main St' });
    expect(byTitle('Small group')).toHaveLength(2);
    expect(new Set(byTitle('Small group').map((r) => r.id)).size).toBe(2);
    expect(byTitle('(No title)')).toHaveLength(1);
    expect(rows.every((r) => r.id.startsWith('family:ha'))).toBe(true);
    expect(feedRow(db, 'family')?.state).toBe('connected');
    expect(isCalendarDemo(db)).toBe(false);
  });

  test('ids are stable across syncs, and a deleted event leaves the mirror', async () => {
    configureHA();
    const db = freshDb();
    answer(200, HA_EVENTS);
    await syncFeed(db, 'family', NOW);
    const first = db.query<{ id: string }, []>("SELECT id FROM calendar_events WHERE feed_id='family' ORDER BY id").all();
    answer(200, HA_EVENTS.slice(1));
    await syncFeed(db, 'family', NOW + 1000);
    const second = db.query<{ id: string }, []>("SELECT id FROM calendar_events WHERE feed_id='family' ORDER BY id").all();
    expect(second).toHaveLength(first.length - 1);
    expect(second.every((row) => first.some((f) => f.id === row.id))).toBe(true);
    expect(haEventId(HA_EVENTS[0]!)).toBe(haEventId({ ...HA_EVENTS[0]!, summary: 'Renamed' }));
  });

  test('a refused token disconnects the feed; a server error backs off', async () => {
    configureHA();
    const db = freshDb();
    answer(500, { message: 'boom' });
    expect((await syncFeed(db, 'family', NOW)).result).toBe('retrying');
    expect(feedRow(db, 'family')?.next_attempt_at).toBeGreaterThan(NOW);

    answer(401, { message: 'no' });
    const refused = await syncFeed(db, 'family', NOW);
    expect(refused.result).toBe('disconnected');
    expect(refused.error).not.toContain('ha-token');
    expect(feedRow(db, 'family')?.state).toBe('disconnected');
  });

  test('a body that is not a list never empties the mirror', async () => {
    configureHA();
    const db = freshDb();
    answer(200, HA_EVENTS);
    await syncFeed(db, 'family', NOW);
    answer(200, { not: 'a list' });
    expect((await syncFeed(db, 'family', NOW + 1000)).result).toBe('retrying');
    const n = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM calendar_events WHERE feed_id='family'").get()!.n;
    expect(n).toBe(5);
  });

  test('a malformed entity or a missing house is named on the Keeper desk, never reached for', async () => {
    process.env.BURROW_CAL_FAMILY_HA_ENTITY = 'home';
    process.env.BURROW_HASS_URL = 'http://ha.test:8123';
    process.env.BURROW_HASS_TOKEN = 'ha-token';
    answer(200, HA_EVENTS);
    const db = freshDb();
    expect(feedRow(db, 'family')).toMatchObject({ state: 'disconnected', last_error: HA_CALENDAR_MISCONFIGURED });
    expect(dormantReason()).toBe(HA_CALENDAR_MISCONFIGURED);

    process.env.BURROW_CAL_FAMILY_HA_ENTITY = 'calendar.home';
    delete process.env.BURROW_HASS_TOKEN;
    const other = freshDb();
    expect(feedRow(other, 'family')).toMatchObject({ state: 'disconnected', last_error: HA_CALENDAR_NO_HOUSE });
    expect((await syncFeed(other, 'family', NOW)).result).toBe('disconnected');
    expect(seen).toHaveLength(0);
  });

  test('a paused HA feed is never read', async () => {
    configureHA();
    const db = freshDb();
    db.query("UPDATE calendar_feeds SET state = 'paused' WHERE id = 'family'").run();
    answer(200, HA_EVENTS);
    expect((await syncFeed(db, 'family', NOW)).result).toBe('paused');
    expect(seen).toHaveLength(0);
  });
});
