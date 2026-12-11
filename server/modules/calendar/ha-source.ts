/**
 * The family feed, read from a Home Assistant calendar instead of Google.
 *
 * For a household whose calendar is not a Google one (iCloud through HA's
 * CalDAV integration, an HA Local Calendar, Outlook, …): set
 * `BURROW_CAL_FAMILY_HA_ENTITY=calendar.home` and the family feed mirrors that
 * entity through the house's own Home Assistant (`BURROW_HASS_URL` /
 * `BURROW_HASS_TOKEN`), with no second credential.
 *
 * Everything downstream is the Google mirror's: the same window, the same
 * atomic `replaceWindow`, the same pause, stale and backoff rules, the same
 * export. HA's `GET /api/calendars/<entity>` already answers in Google's
 * `start: { date | dateTime }` shape, so each event goes through `toRow`
 * unchanged. Read-only: nothing here writes to the calendar, and wall adds
 * stay on the Google wall writer (dormant without its own key).
 *
 * Never passes an upstream URL, token or response body to a log or a caller:
 * every failure is a fixed sentence.
 */
import { HA_CALENDAR_ENTITY, type HACalendarReply } from '../../ha.ts';
import { GoogleError, type GoogleEvent } from './google.ts';

export { HA_CALENDAR_ENTITY };

/** The one read this feed needs from the house client (`HomeAssistantClient.calendarEvents`). */
export type HACalendarReader = {
  calendarEvents(entityId: string, start: string, end: string): Promise<HACalendarReply>;
};
/** A house calendar listing this many instances in 90 days is not a house calendar. */
const MAX_EVENTS = 5_000;

function envValue(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

/** The HA calendar entity the family feed mirrors, or null when unset or malformed. */
export function haCalendarEntity(): string | null {
  const entity = envValue('BURROW_CAL_FAMILY_HA_ENTITY');
  return entity && HA_CALENDAR_ENTITY.test(entity) ? entity : null;
}

/** Whether `BURROW_CAL_FAMILY_HA_ENTITY` is set at all (even to something malformed). */
export function haCalendarRequested(): boolean {
  return envValue('BURROW_CAL_FAMILY_HA_ENTITY') !== null;
}

/** The house's Home Assistant, as the rest of the Burrow reads it. */
export function haCalendarHouse(): { baseUrl: string; token: string } | null {
  const baseUrl = envValue('BURROW_HASS_URL') ?? envValue('BURROW_HA_URL');
  const token = envValue('BURROW_HASS_TOKEN') ?? envValue('BURROW_HA_TOKEN');
  if (!baseUrl || !token) return null;
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token };
}

export const HA_CALENDAR_MISCONFIGURED =
  'BURROW_CAL_FAMILY_HA_ENTITY must name a calendar entity, e.g. calendar.home';
export const HA_CALENDAR_NO_HOUSE =
  'BURROW_CAL_FAMILY_HA_ENTITY needs BURROW_HASS_URL and BURROW_HASS_TOKEN';

type HADate = { date?: unknown; dateTime?: unknown } | string | undefined;
type HAEvent = {
  summary?: unknown;
  location?: unknown;
  uid?: unknown;
  recurrence_id?: unknown;
  start?: HADate;
  end?: HADate;
};

/** HA sends `{ dateTime }` / `{ date }`; tolerate a bare string as older cores did. */
function when(value: HADate): { date?: string; dateTime?: string } | undefined {
  if (typeof value === 'string') {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? { date: value } : { dateTime: value };
  }
  if (!value || typeof value !== 'object') return undefined;
  if (typeof value.date === 'string') return { date: value.date };
  if (typeof value.dateTime === 'string') return { dateTime: value.dateTime };
  return undefined;
}

/**
 * A stable id for one instance. CalDAV gives every event a `uid` and every
 * occurrence of a repeating one a `recurrence_id`; an event without a uid
 * falls back to its title and start, which is stable until it is edited.
 */
export function haEventId(event: HAEvent): string | null {
  const start = when(event.start);
  const startKey = start?.dateTime ?? start?.date;
  if (!startKey) return null;
  const uid = typeof event.uid === 'string' && event.uid ? event.uid : null;
  const recurrence = typeof event.recurrence_id === 'string' && event.recurrence_id ? event.recurrence_id : null;
  const key = uid ? `uid|${uid}|${recurrence ?? startKey}` : `nouid|${String(event.summary ?? '')}|${startKey}`;
  return `ha${new Bun.CryptoHasher('sha256').update(key).digest('hex').slice(0, 40)}`;
}

/** One HA event in the shape `toRow` reads, or null when it has no start. */
export function haToGoogle(event: HAEvent): GoogleEvent | null {
  const id = haEventId(event);
  const start = when(event.start);
  if (!id || !start) return null;
  return {
    id,
    status: 'confirmed',
    summary: typeof event.summary === 'string' ? event.summary : undefined,
    location: typeof event.location === 'string' ? event.location : undefined,
    start,
    end: when(event.end),
  };
}

/** List the entity's events between two instants, as Google-shaped events. */
export async function listHAEvents(
  house: HACalendarReader,
  entity: string,
  window: { timeMin: string; timeMax: string },
): Promise<GoogleEvent[]> {
  let reply: HACalendarReply;
  try {
    reply = await house.calendarEvents(entity, window.timeMin, window.timeMax);
  } catch {
    throw new GoogleError('retry', 'Home Assistant did not answer the calendar read');
  }
  if (reply.status === 401 || reply.status === 403) {
    throw new GoogleError('auth', 'Home Assistant refused the calendar read: check BURROW_HASS_TOKEN', reply.status);
  }
  if (reply.status === 404 || reply.status === 400) {
    throw new GoogleError('auth', 'Home Assistant has no such calendar: check BURROW_CAL_FAMILY_HA_ENTITY', reply.status);
  }
  if (reply.status !== 200) {
    throw new GoogleError('retry', `Home Assistant answered the calendar read with ${reply.status}`, reply.status);
  }
  const body = reply.body;
  if (!Array.isArray(body)) throw new GoogleError('retry', 'Home Assistant sent a calendar reply that is not a list');
  if (body.length > MAX_EVENTS) throw new GoogleError('other', 'Home Assistant sent more calendar events than a house calendar holds');
  return body
    .map((item) => (item && typeof item === 'object' ? haToGoogle(item as HAEvent) : null))
    .filter((event): event is GoogleEvent => event !== null);
}
