import { HttpError } from './lib/http.ts';
import { musicIdType } from './lib/music-identity.ts';
import { isTimerIntent, type TimerIntent } from './modules/map/timer-start.ts';

export const HA_ENTITY_COOLDOWN_MS = 1_500;
export const HA_MOMENTARY_COOLDOWN_MS = 250;
export const HA_ACTOR_LIMIT = 12;
export const HA_MOMENTARY_ACTOR_LIMIT = 40;
export const HA_ACTOR_WINDOW_MS = 10_000;
export const HA_POLL_INTERVAL_MS = 15_000;
export const HA_RECONNECT_MAX_MS = 60_000;
export const HA_SUBSCRIPTION_ACK_TIMEOUT_MS = 5_000;
export const HA_HEARTBEAT_INTERVAL_MS = 15_000;
export const HA_HEARTBEAT_TIMEOUT_MS = 5_000;
export const DEFAULT_SONOS_SPEAKERS = [
  'starter_kitchen',
  'starter_dining_room',
  'starter_living_room',
  'starter_study',
  'starter_playroom',
  'starter_primary_bedroom',
  'starter_kids_room_1',
  'starter_kids_room_2',
].map((id) => `media_player.${id}`);

export function configuredSonosSpeakers(raw = process.env.BURROW_MUSIC_SPEAKERS): string[] {
  const trimmed = raw?.trim();
  if (trimmed) {
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          const keys = parsed
            .filter((item): item is string => typeof item === 'string' && /^media_player\.[a-z0-9_]+$/.test(item.trim()))
            .map((item) => item.trim());
          if (keys.length > 0) return keys;
        } else if (parsed && typeof parsed === 'object') {
          const keys = Object.entries(parsed as Record<string, unknown>)
            .filter(([k, v]) => /^media_player\.[a-z0-9_]+$/.test(k) && typeof v === 'string' && v.trim().length > 0)
            .map(([k]) => k);
          if (keys.length > 0) return keys;
        }
      } catch {
        // Fall through
      }
    } else {
      const keys = trimmed
        .split(',')
        .map((part) => part.split('=')[0]?.trim() ?? '')
        .filter((id) => /^media_player\.[a-z0-9_]+$/.test(id));
      if (keys.length > 0) return keys;
    }
  }
  return [...DEFAULT_SONOS_SPEAKERS];
}

function speakerListProxy(): string[] {
  return new Proxy([] as string[], {
    get(_target, prop) {
      const active = configuredSonosSpeakers();
      const val = Reflect.get(active, prop, active);
      return typeof val === 'function' ? val.bind(active) : val;
    },
    has(_target, prop) {
      return Reflect.has(configuredSonosSpeakers(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(configuredSonosSpeakers());
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (prop === 'length') {
        return { value: configuredSonosSpeakers().length, writable: true, enumerable: false, configurable: false };
      }
      return Object.getOwnPropertyDescriptor(configuredSonosSpeakers(), prop);
    },
  });
}

export const HA_SONOS_SPEAKERS = speakerListProxy();
export const MUSIC_SONOS_SPEAKERS = speakerListProxy();
export type HASync = { mode: 'push' | 'poll' | 'offline'; fresh: boolean; last_success: string | null };

/** Stream bounds apply even when an upstream omits or lies about Content-Length. */
export async function boundedHABytes(response: Response, max: number): Promise<Uint8Array> {
  if (!response.body || Number(response.headers.get('content-length')) > max) throw new Error('Invalid upstream body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      length += part.value.length; if (length > max) throw new Error('Upstream body too large');
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

const HA_RECONNECT_BASE_MS = 1_000;
const HA_ENTITY_ID = /^[a-z0-9_]+\.[a-z0-9_]+$/;

export type HAState = {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
  context?: unknown;
};

export type HACommandRefusal =
  | {
      ok: false;
      reason: 'not_allowed';
      message: 'That command is not available.';
    }
  | {
      ok: false;
      reason: 'entity_cooldown';
      message: 'That device needs a moment.';
      retryAfterMs: number;
    }
  | {
      ok: false;
      reason: 'actor_budget';
      message: 'Let’s give the house a moment.';
      retryAfterMs: number;
    };

export type HACommandResult = { ok: true; state?: HAState } | HACommandRefusal;

type TimerHandle = unknown;
type WebSocketConstructor = new (url: string | URL, protocols?: string | string[]) => WebSocket;

export type HAClientOptions = {
  fetch?: typeof fetch;
  WebSocket?: WebSocketConstructor;
  now?: () => number;
  setTimeout?: (callback: () => void, delay: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
  setInterval?: (callback: () => void, delay: number) => TimerHandle;
  clearInterval?: (handle: TimerHandle) => void;
};

const ALLOWED_SERVICES = new Map<string, ReadonlySet<string>>([
  ['light', new Set(['turn_on', 'turn_off', 'toggle'])],
  ['switch', new Set(['turn_on', 'turn_off', 'toggle'])],
  ['media_player', new Set(['media_play', 'media_pause', 'media_play_pause', 'turn_on', 'turn_off', 'volume_set', 'volume_mute', 'media_next_track', 'media_previous_track', 'media_seek', 'shuffle_set', 'repeat_set'])],
  ['music_assistant', new Set(['play_media', 'get_queue'])],
  ['scene', new Set(['turn_on'])],
  ['script', new Set(['turn_on'])],
  ['automation', new Set(['trigger'])],
  ['remote', new Set(['send_command'])],
]);

function validServiceData(
  domain: string,
  service: string,
  value: Record<string, unknown> | undefined,
): boolean {
  const data = value ?? {};
  if (Object.getPrototypeOf(data) !== Object.prototype) return false;
  const keys = Object.keys(data).toSorted();
  if (domain === 'music_assistant') {
    if (service === 'get_queue') return keys.length === 0;
    return keys.join() === 'enqueue,media_id,media_type'
      && typeof data.media_id === 'string' && musicIdType(data.media_id) !== null
      && ['track', 'album', 'artist', 'playlist'].includes(String(data.media_type))
      && musicIdType(data.media_id) === data.media_type
      && typeof data.enqueue === 'string' && ['play', 'replace', 'next', 'add'].includes(data.enqueue);
  }
  if (domain === 'media_player' && service === 'media_seek') return keys.join() === 'seek_position' && typeof data.seek_position === 'number' && Number.isFinite(data.seek_position) && data.seek_position >= 0 && data.seek_position <= 86400;
  if (domain === 'media_player' && service === 'shuffle_set') return keys.join() === 'shuffle' && typeof data.shuffle === 'boolean';
  if (domain === 'media_player' && service === 'repeat_set') return keys.join() === 'repeat' && typeof data.repeat === 'string' && ['off', 'all', 'one'].includes(data.repeat);
  if (domain === 'light' && service === 'turn_on') {
    if (keys.some(key => !['brightness', 'color_temp_kelvin', 'rgb_color'].includes(key))) return false;
    if ('brightness' in data && (!Number.isInteger(data.brightness) || Number(data.brightness) < 1 || Number(data.brightness) > 255)) return false;
    if ('rgb_color' in data && 'color_temp_kelvin' in data) return false;
    if ('color_temp_kelvin' in data && (!Number.isInteger(data.color_temp_kelvin) || Number(data.color_temp_kelvin) < 1_000 || Number(data.color_temp_kelvin) > 10_000)) return false;
    if ('rgb_color' in data && (!Array.isArray(data.rgb_color) || data.rgb_color.length !== 3
      || data.rgb_color.some(channel => !Number.isInteger(channel) || channel < 0 || channel > 255))) return false;
    return true;
  }
  if (domain === 'media_player' && service === 'volume_set') {
    return keys.join() === 'volume_level' && typeof data.volume_level === 'number'
      && Number.isFinite(data.volume_level) && data.volume_level >= 0 && data.volume_level <= 1;
  }
  if (domain === 'media_player' && service === 'volume_mute') {
    return keys.join() === 'is_volume_muted' && typeof data.is_volume_muted === 'boolean';
  }
  if (domain === 'remote' && service === 'send_command') {
    return keys.join() === 'command' && typeof data.command === 'string'
      && /^[a-z_]{1,40}$/.test(data.command);
  }
  return keys.length === 0;
}

/** A weather entity the forecast read may name. */
export const HA_WEATHER_ENTITY = /^weather\.[a-z0-9_]+$/;
/** A calendar entity the Calendar's HA feed may name (`calendar/ha-source.ts`). */
export const HA_CALENDAR_ENTITY = /^calendar\.[a-z0-9_]+$/;
/** A house calendar's 90-day window, with room to spare. */
const HA_CALENDAR_MAX_BYTES = 4 * 1024 * 1024;
export type HACalendarReply = { status: number; body: unknown };
/** Home Assistant's fifteen sky conditions (homeassistant/components/weather/const.py, ATTR_CONDITION_*). */
export const HA_WEATHER_CONDITIONS = [
  'clear-night', 'cloudy', 'exceptional', 'fog', 'hail', 'lightning', 'lightning-rainy', 'partlycloudy',
  'pouring', 'rainy', 'snowy', 'snowy-rainy', 'sunny', 'windy', 'windy-variant',
] as const;
export type HAWeatherCondition = (typeof HA_WEATHER_CONDITIONS)[number];
export const isWeatherCondition = (value: unknown): value is HAWeatherCondition =>
  typeof value === 'string' && (HA_WEATHER_CONDITIONS as readonly string[]).includes(value);
/** One day of a daily forecast, as checked: `temperature` is the high and `templow` the low, in the entity's unit. */
export type HAForecastDay = { datetime: string; condition: HAWeatherCondition | null; temperature: number | null; templow: number | null };
/** The most days one answer may carry; a daily forecast is a week or ten days. */
export const HA_FORECAST_MAX_DAYS = 16;

const finiteOrNull = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 200 ? value : null;

/**
 * `{ changed_states, service_response: { <entity>: { forecast: [...] } } }`
 * from `weather.get_forecasts?return_response`, narrowed to the four fields the
 * wall reads; null for anything else. A day without a readable time is
 * dropped, an unknown sky becomes null, and a number out of range is null.
 */
export function forecastDays(entityId: string, answer: unknown): HAForecastDay[] | null {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  const response = (answer as { service_response?: unknown }).service_response;
  if (!response || typeof response !== 'object' || Array.isArray(response)) return null;
  const entry = (response as Record<string, unknown>)[entityId];
  const list = entry && typeof entry === 'object' && !Array.isArray(entry) ? (entry as { forecast?: unknown }).forecast : undefined;
  if (!Array.isArray(list)) return null;
  const days: HAForecastDay[] = [];
  for (const item of list.slice(0, HA_FORECAST_MAX_DAYS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { datetime, condition, temperature, templow } = item as Record<string, unknown>;
    if (typeof datetime !== 'string' || datetime.length > 40 || !Number.isFinite(Date.parse(datetime))) continue;
    days.push({
      datetime: new Date(datetime).toISOString(),
      condition: isWeatherCondition(condition) ? condition : null,
      temperature: finiteOrNull(temperature),
      templow: finiteOrNull(templow),
    });
  }
  return days;
}

export class MusicServiceError extends Error {
  constructor(readonly status: number) { super('Speaker did not accept the music command.'); }
}

export class HomeAssistantClient {
  private readonly authority: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly WebSocketCtor: WebSocketConstructor;
  private readonly now: () => number;
  private readonly setTimeoutFn: (callback: () => void, delay: number) => TimerHandle;
  private readonly clearTimeoutFn: (handle: TimerHandle) => void;
  private readonly setIntervalFn: (callback: () => void, delay: number) => TimerHandle;
  private readonly clearIntervalFn: (handle: TimerHandle) => void;
  private cache = new Map<string, HAState>();
  private readonly entityCommands = new Map<string, number>();
  private readonly actorCommands = new Map<string, number[]>();
  private readonly momentaryActorCommands = new Map<string, number[]>();

  private socket: WebSocket | undefined;
  private reconnectTimer: TimerHandle | undefined;
  private pollTimer: TimerHandle | undefined;
  private subscriptionAckTimer: TimerHandle | undefined;
  private heartbeatTimer: TimerHandle | undefined;
  private heartbeatTimeoutTimer: TimerHandle | undefined;
  private pendingPingId: number | undefined;
  private reconnectAttempt = 0;
  private subscriptionId = 0;
  private pendingSubscriptionId: number | undefined;
  private activeSubscriptionId: number | undefined;
  private lifecycle = 0;
  private stateEpoch = 0;
  private entityEpochs = new Map<string, number>();
  private refreshSequence = 0;
  private appliedRefresh = 0;
  private lastSuccess: number | undefined;
  private syncHealthy = false;
  private pushReady = false;
  private started = false;
  private stopped = true;
  private readonly registryRequests = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private musicPairing: { expires: number; pairs: Map<string, string> } | undefined;
  private pairingRead: Promise<Map<string, string>> | undefined;

  constructor(baseUrl: string, token: string, options: HAClientOptions = {}) {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new TypeError('Home Assistant URL must use http or https');
    }
    if (!token) throw new TypeError('Home Assistant token is required');

    this.authority = parsed.origin;
    this.token = token;
    this.fetchFn = options.fetch ?? fetch;
    this.WebSocketCtor = options.WebSocket ?? WebSocket;
    this.now = options.now ?? Date.now;
    this.setTimeoutFn = options.setTimeout ?? ((callback, delay) => setTimeout(callback, delay));
    this.clearTimeoutFn = options.clearTimeout
      ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.setIntervalFn = options.setInterval ?? ((callback, delay) => setInterval(callback, delay));
    this.clearIntervalFn = options.clearInterval
      ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
  }

  async start(): Promise<void> {
    if (this.started) return;
    const lifecycle = ++this.lifecycle;
    this.started = true;
    this.stopped = false;

    try {
      await this.refreshStates(lifecycle);
    } catch (error) {
      if (this.lifecycle === lifecycle) {
        this.started = false;
        this.stopped = true;
      }
      throw error;
    }

    if (this.lifecycle === lifecycle && !this.stopped) this.connectWebSocket();
  }

  stop(): void {
    this.syncHealthy = false;
    this.pushReady = false;
    this.musicPairing = undefined;
    for (const pending of this.registryRequests.values()) { clearTimeout(pending.timer); pending.reject(new Error('House registry socket stopped.')); }
    this.registryRequests.clear();
    if (
      this.stopped
      && this.reconnectTimer === undefined
      && this.pollTimer === undefined
      && this.subscriptionAckTimer === undefined
      && this.heartbeatTimer === undefined
      && this.heartbeatTimeoutTimer === undefined
      && this.socket === undefined
    ) {
      return;
    }

    this.lifecycle += 1;
    this.stopped = true;
    this.started = false;
    this.reconnectAttempt = 0;
    this.pendingSubscriptionId = undefined;
    this.activeSubscriptionId = undefined;
    this.clearReconnect();
    this.stopPolling();
    this.clearSubscriptionAckTimeout();
    this.clearHeartbeat();

    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
        socket.close();
      }
    }
  }

  getState(entityId: string): HAState | undefined {
    return this.cache.get(entityId);
  }

  getStates(): HAState[] {
    return [...this.cache.values()];
  }
  knownMusicPlayer(id: string): string | null {
    return this.musicPairing?.pairs.get(id) ?? null;
  }

  getSync(): HASync {
    const push = !this.stopped && this.pushReady && this.activeSubscriptionId !== undefined;
    const age = this.lastSuccess === undefined ? Infinity : this.now() - this.lastSuccess;
    const maxAge = push ? HA_HEARTBEAT_INTERVAL_MS + HA_HEARTBEAT_TIMEOUT_MS : HA_POLL_INTERVAL_MS * 2;
    const fresh = !this.stopped && this.syncHealthy && age >= 0 && age <= maxAge;
    return { mode: fresh ? (push ? 'push' : 'poll') : 'offline', fresh,
      last_success: this.lastSuccess === undefined ? null : new Date(this.lastSuccess).toISOString() };
  }

  /** One validated read of an entity's current state, or undefined on any failure. */
  async readEntityState(entityId: string, signal?: AbortSignal): Promise<HAState | undefined> {
    try {
      const response = await this.request(
        `/api/states/${encodeURIComponent(entityId)}`,
        { method: 'GET', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(2000)]) : AbortSignal.timeout(2000) },
      );
      if (!response.ok) return undefined;
      const state = await response.json() as unknown;
      if (
        !state
        || typeof state !== 'object'
        || Array.isArray(state)
        || (state as Partial<HAState>).entity_id !== entityId
        || typeof (state as Partial<HAState>).state !== 'string'
        || !(state as Partial<HAState>).attributes
        || typeof (state as Partial<HAState>).attributes !== 'object'
        || Array.isArray((state as Partial<HAState>).attributes)
      ) return undefined;
      return state as HAState;
    } catch {
      return undefined;
    }
  }

  async callService(
    actor: string,
    entityId: string,
    domain: string,
    service: string,
    opts?: { data?: Record<string, unknown>; momentary?: boolean; desiredState?: 'on' | 'off' },
  ): Promise<HACommandResult> {
    if (
      !ALLOWED_SERVICES.get(domain)?.has(service)
      || domain === 'music_assistant' // MA uses only the resolved player lane below.
      || !HA_ENTITY_ID.test(entityId)
      || !entityId.startsWith(`${domain}.`)
      || !validServiceData(domain, service, opts?.data)
    ) {
      return {
        ok: false,
        reason: 'not_allowed',
        message: 'That command is not available.',
      };
    }

    const refused = this.reserveCommands(actor, [entityId], opts?.momentary === true);
    if (refused) return refused;
    const momentary = opts?.momentary === true;

    const stateBefore = this.cache.get(entityId);
    const response = await this.request(`/api/services/${domain}/${service}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...opts?.data, entity_id: entityId }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`Home Assistant service call failed (${response.status})`);
    if (momentary) return { ok: true, state: stateBefore };
    try {
      let lastSeen: HAState | undefined;
      for (const gapMs of [0, 400, 400, 500, 700]) {
        if (gapMs > 0) await new Promise(resolve => setTimeout(resolve, gapMs));
        const epoch = this.stateEpoch;
        const confirmed = await this.readEntityState(entityId);
        if (!confirmed) break;
        lastSeen = confirmed;
        // A pushed update newer than this read retains authority over the cache.
        if ((this.entityEpochs.get(entityId) ?? 0) <= epoch) this.cacheState(confirmed);
        else lastSeen = this.cache.get(entityId);
        const changedFromBefore = stateBefore === undefined
          || lastSeen?.state !== stateBefore.state
          || JSON.stringify(lastSeen?.attributes) !== JSON.stringify(stateBefore.attributes);
        const hasPropertyCommand = Object.keys(opts?.data ?? {}).length > 0;
        if (!lastSeen || (opts?.desiredState
          ? lastSeen.state === opts.desiredState && (!hasPropertyCommand || changedFromBefore)
          : changedFromBefore)) break;
      }
      return lastSeen ? { ok: true, state: lastSeen } : { ok: true };
    } catch { return { ok: true }; }
  }

  /** Shared ledger: one deliberate multi-step music operation consumes one actor slot. */
  /**
   * Run one house script with a small set of text variables (Zone Mode's cue lane).
   *
   * A separate, narrower door than `callService`: only `script.turn_on`, only a
   * `script.<slug>` entity, only flat string variables with slug names. The
   * generic validator above stays closed to `variables`, so no Map spell or
   * control can reach a script's inputs through it. Momentary: the script runs
   * in the house; the Burrow does not wait for it to finish.
   *
   * It does not take the per-entity cooldown of `reserveCommands`: its only
   * caller is Zone Mode's server-side clock, which sends one cue at a time
   * (serialised, each bounded) and only for moments a parent or the clock
   * created, and two real moments can fall inside 250 ms of each other (two
   * girls checking their last zone together); a refused cue would be a silent
   * house, not a protected one.
   */
  async runScript(entityId: string, variables: Record<string, string>, signal?: AbortSignal): Promise<HACommandResult> {
    const names = Object.keys(variables);
    if (!/^script\.[a-z0-9_]+$/.test(entityId)
      || Object.getPrototypeOf(variables) !== Object.prototype
      || names.length === 0 || names.length > 8
      || names.some(name => !/^[a-z_]{1,20}$/.test(name) || typeof variables[name] !== 'string' || variables[name]!.length > 2_000)) {
      return { ok: false, reason: 'not_allowed', message: 'That command is not available.' };
    }
    // A caller that has already given up (Zone Mode's bound, or a stop that
    // superseded this cue) never sends the request at all.
    signal?.throwIfAborted();
    const response = await this.request('/api/services/script/turn_on', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entity_id: entityId, variables }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Home Assistant script call failed (${response.status})`);
    return { ok: true };
  }

  reserveCommands(actor: string, entityIds: string[], momentary = false): HACommandRefusal | undefined {
    const now = this.now();
    const entityCooldownMs = momentary
      ? HA_MOMENTARY_COOLDOWN_MS
      : HA_ENTITY_COOLDOWN_MS;
    const lastEntityCommand = Math.max(...entityIds.map(id => this.entityCommands.get(id) ?? -Infinity));
    if (
      lastEntityCommand !== undefined
      && now - lastEntityCommand < entityCooldownMs
    ) {
      return {
        ok: false,
        reason: 'entity_cooldown',
        message: 'That device needs a moment.',
        retryAfterMs: entityCooldownMs - (now - lastEntityCommand),
      };
    }

    const windowStart = now - HA_ACTOR_WINDOW_MS;
    const actorCommands = momentary ? this.momentaryActorCommands : this.actorCommands;
    const actorLimit = momentary ? HA_MOMENTARY_ACTOR_LIMIT : HA_ACTOR_LIMIT;
    const actorWindow = (actorCommands.get(actor) ?? [])
      .filter((timestamp) => timestamp > windowStart);
    if (actorWindow.length >= actorLimit) {
      return {
        ok: false,
        reason: 'actor_budget',
        message: 'Let’s give the house a moment.',
        retryAfterMs: actorWindow[0]! + HA_ACTOR_WINDOW_MS - now,
      };
    }

    for (const id of entityIds) this.entityCommands.set(id, now);
    actorWindow.push(now);
    actorCommands.set(actor, actorWindow);

  }

  /** Internal Sonos-only transport. Callers reserve the shared ledger before the first step. */
  async sonosService(entityId: string, service: 'join' | 'unjoin' | 'play_media' | 'media_play' | 'media_pause', data: Record<string, unknown> = {}, signal?: AbortSignal): Promise<void> {
    if (!MUSIC_SONOS_SPEAKERS.includes(entityId) || !['join', 'unjoin', 'play_media', 'media_play', 'media_pause'].includes(service)) throw new Error('Invalid Sonos command');
    if (service === 'join' && (Object.keys(data).join() !== 'group_members' || !Array.isArray(data.group_members) || data.group_members.some(id => typeof id !== 'string' || !MUSIC_SONOS_SPEAKERS.includes(id)))) throw new Error('Invalid Sonos group');
    if (service === 'play_media' && (typeof data.media_content_id !== 'string' || !/^spotify:(track|playlist):[A-Za-z0-9]{22}$/.test(data.media_content_id))) throw new Error('Invalid Spotify item');
    const response = await this.request(`/api/services/media_player/${service}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...data, entity_id: entityId }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error('Speaker did not accept the command');
  }

  /** Registry reads use the authenticated house socket, never a second transport.
   * The next Music poll refreshes after sixty seconds (including newly returned players).
   * Ambiguous identifiers fail closed rather than guessing an entity name.
   */
  async musicPlayers(force = false): Promise<Map<string, string>> {
    if (!force && this.musicPairing && this.musicPairing.expires > this.now()) return new Map(this.musicPairing.pairs);
    if (this.pairingRead) return this.pairingRead;
    const lifecycle = this.lifecycle;
    this.pairingRead = (async () => {
      const [rawEntities, rawDevices] = await Promise.all([
        this.registryRequest('config/entity_registry/list_for_display'), this.registryRequest('config/device_registry/list'),
      ]);
      const entries = Array.isArray(rawEntities) ? rawEntities : (rawEntities as { entities?: unknown })?.entities;
      if (this.stopped || this.lifecycle !== lifecycle) throw new Error('House registry session changed.');
      if (!Array.isArray(entries) || !Array.isArray(rawDevices)) throw new Error('House registries were refused or malformed.');
      // HA's display registry uses compact keys ei/pl/di, unlike its full registry.
      const entities = entries.filter(e => e && typeof e === 'object').map(e => ({ entity_id: e.ei ?? e.entity_id, platform: e.pl ?? e.platform, device_id: e.di ?? e.device_id }));
      const identifiers = new Map<string, string[]>();
      for (const device of rawDevices) if (device && typeof device.id === 'string' && Array.isArray(device.identifiers)) {
        identifiers.set(device.id, device.identifiers.filter((pair: unknown) => Array.isArray(pair) && ['sonos', 'music_assistant'].includes(pair[0]) && typeof pair[1] === 'string' && pair[1].startsWith('RINCON_')).map((pair: string[]) => pair[1]!));
      }
      const pairs = new Map<string, string>();
      for (const id of MUSIC_SONOS_SPEAKERS) {
        const room = entities.find(e => e.entity_id === id && e.platform === 'sonos');
        const rings = identifiers.get(room?.device_id) ?? [];
        const candidates = entities.filter(e => e.platform === 'music_assistant' && /^media_player\.[a-z0-9_]+$/.test(e.entity_id) && (identifiers.get(e.device_id) ?? []).some(r => rings.includes(r)));
        if (candidates.length === 1) pairs.set(id, candidates[0].entity_id);
      }
      this.musicPairing = { expires: this.now() + 60_000, pairs };
      return new Map(pairs);
    })();
    try { return await this.pairingRead; } finally { this.pairingRead = undefined; }
  }

  private async registryRequest(type: 'config/entity_registry/list_for_display' | 'config/device_registry/list'): Promise<unknown> {
    // Bootstrap may have returned just before the socket's subscription acknowledgement.
    for (let n = 0; n < 50 && this.activeSubscriptionId === undefined && !this.stopped; n++) await new Promise(resolve => setTimeout(resolve, 20));
    if (!this.socket || this.activeSubscriptionId === undefined || this.stopped) throw new Error('House registries need the connected house socket.');
    const id = ++this.subscriptionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.registryRequests.delete(id); reject(new Error('House registry read timed out.')); }, 3000);
      this.registryRequests.set(id, { resolve, reject, timer });
      this.socket!.send(JSON.stringify({ id, type }));
    });
  }

  /** Music operations reserve once on all affected Sonos entities before dispatch.
   * MA entity ids are resolved here; caller input never supplies them.
   */
  async musicService(sonosId: string, domain: 'media_player' | 'music_assistant', service: string, data: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    if (!MUSIC_SONOS_SPEAKERS.includes(sonosId) || !ALLOWED_SERVICES.get(domain)?.has(service) || !validServiceData(domain, service, data)) throw new Error('Invalid music command');
    const entityId = domain === 'music_assistant' ? (await this.musicPlayers()).get(sonosId) : sonosId;
    if (!entityId) throw new Error('This room has no Music Assistant player.');
    // A captured cold MA artist play takes 4751 ms before HA accepts it.
    // Other Music operations and the Map keep their existing deadlines.
    const timeoutMs = domain === 'music_assistant' && service === 'play_media' ? 12000 : 2000;
    const response = await this.request(`/api/services/${domain}/${service}${service === 'get_queue' ? '?return_response' : ''}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...data, entity_id: entityId }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new MusicServiceError(response.status);
    return JSON.parse(new TextDecoder().decode(await boundedHABytes(response, 1_048_576)));
  }

  async musicCatalogue(service: 'get_library' | 'search', data: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (!['get_library', 'search'].includes(service)) throw new Error('Invalid catalogue operation');
    const response = await this.request(`/api/services/music_assistant/${service}?return_response`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error('Music catalogue unavailable');
    return JSON.parse(new TextDecoder().decode(await boundedHABytes(response, 1_048_576)));
  }

  async sonosQueue(entityId: string, signal?: AbortSignal): Promise<unknown> {
    if (!HA_SONOS_SPEAKERS.includes(entityId)) throw new Error('Invalid Sonos queue');
    const response = await this.request('/api/services/sonos/get_queue?return_response', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entity_id: entityId }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error('Speaker queue unavailable');
    return JSON.parse(new TextDecoder().decode(await boundedHABytes(response, 1_048_576)));
  }

  /**
   * The days ahead from one weather entity: the wall's forecast (run ISA
   * wall-kit ISC-105, named to Alex 2026-11-22 as
   * `weather.get_forecasts`). A door of its own, as `sonosQueue` is, and never
   * an entry in ALLOWED_SERVICES: only a `weather.<slug>` entity, only the
   * `daily` forecast, a body of exactly those two keys, and `return_response`,
   * which Home Assistant requires for a call that only returns data (without it
   * the call is a 400). Its answer is checked before anyone reads it
   * (`forecastDays`). A read: nothing in the house changes.
   */
  async weatherForecasts(entityId: string, signal?: AbortSignal): Promise<HAForecastDay[]> {
    if (!HA_WEATHER_ENTITY.test(entityId)) throw new Error('Invalid weather entity');
    const response = await this.request('/api/services/weather/get_forecasts?return_response', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entity_id: entityId, type: 'daily' }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error('Weather forecast unavailable');
    const days = forecastDays(entityId, JSON.parse(new TextDecoder().decode(await boundedHABytes(response, 262_144))));
    if (!days) throw new Error('Weather forecast was malformed');
    return days;
  }

  /**
   * One calendar entity's events between two instants, for the Calendar's
   * family feed when it mirrors an HA calendar (`calendar/ha-source.ts`):
   * `GET /api/calendars/<entity>`. A read: nothing in the house changes. The
   * reply is the status and, on 200, the bounded, parsed body; the caller
   * checks its shape. Never answers with the URL or the token.
   */
  async calendarEvents(entityId: string, start: string, end: string, signal?: AbortSignal): Promise<HACalendarReply> {
    if (!HA_CALENDAR_ENTITY.test(entityId)) throw new Error('Invalid calendar entity');
    const query = `?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;
    const response = await this.request(`/api/calendars/${entityId}${query}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status, body: null };
    }
    const bytes = await boundedHABytes(response, HA_CALENDAR_MAX_BYTES);
    return { status: response.status, body: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  }

  async timerIntent(body: TimerIntent, signal?: AbortSignal): Promise<unknown> {
    if (!isTimerIntent(body)) throw new Error('Invalid timer intent');
    const response = await this.request('/api/intent/handle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Home Assistant timer intent failed (${response.status})`);
    return JSON.parse(new TextDecoder().decode(await boundedHABytes(response, 65_536)));
  }

  async artwork(entityId: string): Promise<Response> {
    if (!/^media_player\.[a-z0-9_]+$/.test(entityId)) throw new Error('Invalid artwork entity');
    return this.request(`/api/media_player_proxy/${encodeURIComponent(entityId)}`, { method: 'GET', signal: AbortSignal.timeout(5_000) });
  }

  private cacheState(state: HAState): void {
    this.entityEpochs.set(state.entity_id, ++this.stateEpoch);
    this.cache.set(state.entity_id, state);
  }

  async observeEntities(ids: string[], signal?: AbortSignal): Promise<HAState[] | undefined> {
    const epoch = this.stateEpoch;
    const states = await Promise.all(ids.map(id => this.readEntityState(id, signal)));
    if (states.some(s => !s)) return undefined;
    for (const state of states as HAState[]) if ((this.entityEpochs.get(state.entity_id) ?? 0) <= epoch) this.cacheState(state);
    return ids.map(id => this.cache.get(id)!);
  }

  /** Music preflight isolates a missing room; confirmation still requires every affected entity. */
  async observeMusicRooms(signal: AbortSignal): Promise<boolean> {
    const epoch = this.stateEpoch;
    const states = await Promise.all(MUSIC_SONOS_SPEAKERS.map(id => this.readEntityState(id, signal)));
    if (signal.aborted) return false;
    for (const [index, id] of MUSIC_SONOS_SPEAKERS.entries()) {
      if ((this.entityEpochs.get(id) ?? 0) <= epoch) this.cacheState(states[index] ?? { entity_id: id, state: 'unavailable', attributes: {} });
    }
    return true;
  }

  async snapshot(entityId: string): Promise<Response> {
    const response = await this.request(
      `/api/camera_proxy/${encodeURIComponent(entityId)}`,
      { method: 'GET' },
    );
    if (!response.ok || !response.body) {
      throw new Error(`Home Assistant snapshot failed (${response.status})`);
    }

    return new Response(response.body, {
      status: response.status,
      headers: { 'content-type': 'image/jpeg' },
    });
  }

  async stream(entityId: string): Promise<Response> {
    const response = await this.request(
      `/api/camera_proxy_stream/${encodeURIComponent(entityId)}`,
      { method: 'GET' },
    );
    if (!response.ok || !response.body) {
      throw new Error(`Home Assistant camera stream failed (${response.status})`);
    }

    const contentType = response.headers.get('content-type');
    return new Response(response.body, {
      status: response.status,
      headers: contentType ? { 'content-type': contentType } : undefined,
    });
  }

  private endpoint(path: string): URL {
    const url = new URL(path, `${this.authority}/`);
    if (url.origin !== this.authority) {
      throw new Error('Home Assistant request escaped its configured authority');
    }
    return url;
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${this.token}`);
    return this.fetchFn(this.endpoint(path), {
      ...init,
      headers,
      redirect: 'error',
    });
  }

  private async refreshStates(lifecycle: number, stateEpoch = this.stateEpoch): Promise<void> {
    const sequence = ++this.refreshSequence;
    const response = await this.request('/api/states', { method: 'GET', signal: AbortSignal.timeout(8_000) });
    if (!response.ok) {
      throw new Error(`Home Assistant state bootstrap failed (${response.status})`);
    }
    const states = await response.json() as HAState[];
    if (!Array.isArray(states)) throw new Error('Home Assistant states response was not an array');
    const nextCache = new Map<string, HAState>();
    for (const state of states) {
      if (state && typeof state.entity_id === 'string' && typeof state.state === 'string' && state.attributes && typeof state.attributes === 'object' && !Array.isArray(state.attributes)) nextCache.set(state.entity_id, state);
    }
    if (
      this.stopped
      || lifecycle !== this.lifecycle
      || sequence < this.appliedRefresh
    ) return;
    // Merge per entity, including tombstones; one racing event must not discard
    // the rest of the reconnect snapshot or get overwritten by an older read.
    for (const [id, epoch] of this.entityEpochs) if (epoch > stateEpoch) {
      const current = this.cache.get(id);
      if (current) nextCache.set(id, current); else nextCache.delete(id);
    }
    this.cache = nextCache;
    this.appliedRefresh = sequence;
    this.lastSuccess = this.now();
    this.syncHealthy = true;
  }

  private connectWebSocket(): void {
    if (this.stopped || this.socket) return;

    const url = this.endpoint('/api/websocket');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';

    let socket: WebSocket;
    try {
      socket = new this.WebSocketCtor(url);
    } catch {
      this.enterDisconnectedMode();
      return;
    }
    this.socket = socket;

    socket.onmessage = (event) => {
      if (this.socket !== socket || this.stopped) return;
      let message: {
        id?: number;
        type?: string;
        success?: boolean;
        event?: {
          event_type?: string;
          data?: { entity_id?: string; new_state?: HAState | null };
        };
      };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (message.type === 'auth_required') {
        socket.send(JSON.stringify({ type: 'auth', access_token: this.token }));
        return;
      }

      if (message.type === 'auth_ok') {
        if (this.pendingSubscriptionId !== undefined || this.activeSubscriptionId !== undefined) {
          this.disconnectSocket(socket);
          return;
        }
        this.subscriptionId += 1;
        this.pendingSubscriptionId = this.subscriptionId;
        this.startSubscriptionAckTimeout(socket, this.subscriptionId);
        socket.send(JSON.stringify({
          id: this.subscriptionId,
          type: 'subscribe_events',
          event_type: 'state_changed',
        }));
        return;
      }

      // HA's application heartbeat proves the subscribed socket still answers;
      // TCP readyState alone cannot detect a half-open connection.
      if (message.type === 'pong') {
        if (this.pendingPingId !== undefined && message.id === this.pendingPingId) {
          if (this.heartbeatTimeoutTimer !== undefined) this.clearTimeoutFn(this.heartbeatTimeoutTimer);
          this.heartbeatTimeoutTimer = undefined;
          this.pendingPingId = undefined;
          this.lastSuccess = this.now();
          this.syncHealthy = true;
          this.scheduleHeartbeat(socket);
        }
        return;
      }

      if (message.type === 'result') {
        const registry = message.id === undefined ? undefined : this.registryRequests.get(message.id);
        if (registry) {
          this.registryRequests.delete(message.id!); clearTimeout(registry.timer);
          if (message.success === true) registry.resolve((message as { result?: unknown }).result);
          else registry.reject(new Error('House registry permission was refused.'));
          return;
        }
        if (
          this.pendingSubscriptionId !== undefined
          && message.id === this.pendingSubscriptionId
          && message.success === true
        ) {
          this.activeSubscriptionId = this.pendingSubscriptionId;
          this.pendingSubscriptionId = undefined;
          this.clearSubscriptionAckTimeout();
          this.reconnectAttempt = 0;
          this.stateEpoch += 1;
          this.clearReconnect();
          this.pushReady = false;
          const lifecycle = this.lifecycle;
          void this.refreshStates(lifecycle).then(() => {
            if (this.socket !== socket || this.stopped || lifecycle !== this.lifecycle) return;
            this.pushReady = true;
            this.stopPolling();
            this.scheduleHeartbeat(socket);
          }).catch(() => {
            if (this.socket === socket && this.lifecycle === lifecycle) this.syncHealthy = false;
            this.disconnectSocket(socket);
          });
        } else {
          this.disconnectSocket(socket);
        }
        return;
      }

      if (message.type === 'auth_invalid') {
        this.disconnectSocket(socket);
        return;
      }

      if (
        message.type === 'event'
        && this.activeSubscriptionId !== undefined
        && message.id === this.activeSubscriptionId
        && message.event?.event_type === 'state_changed'
        && typeof message.event.data?.entity_id === 'string'
      ) {
        const { entity_id: entityId, new_state: newState } = message.event.data;
        this.stateEpoch += 1;
        this.entityEpochs.set(entityId, this.stateEpoch);
        if (newState && newState.entity_id === entityId && typeof newState.state === 'string' && newState.attributes && typeof newState.attributes === 'object') this.cache.set(entityId, newState);
        else if (newState === null) this.cache.delete(entityId);
      }
    };
    socket.onerror = () => this.disconnectSocket(socket);
    socket.onclose = () => this.disconnectSocket(socket);
  }

  private disconnectSocket(socket: WebSocket): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.musicPairing = undefined;
    for (const pending of this.registryRequests.values()) { clearTimeout(pending.timer); pending.reject(new Error('House registry socket disconnected.')); }
    this.registryRequests.clear();
    this.pendingSubscriptionId = undefined;
    this.activeSubscriptionId = undefined;
    this.clearSubscriptionAckTimeout();
    this.clearHeartbeat();
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
      socket.close();
    }
    this.enterDisconnectedMode();
  }

  private enterDisconnectedMode(): void {
    if (this.stopped) return;
    this.pushReady = false;
    // Keep REST-fallback freshness intact when already polling; only clear freshness
    // when leaving push mode or before the first fallback poll has run.
    if (this.pollTimer === undefined) this.syncHealthy = false;
    this.startPolling();
    this.scheduleReconnect();
  }

  private scheduleHeartbeat(socket: WebSocket): void {
    if (this.stopped || this.socket !== socket || !this.pushReady || this.heartbeatTimer !== undefined || this.pendingPingId !== undefined) return;
    const lifecycle = this.lifecycle;
    let handle: TimerHandle | undefined;
    handle = this.setTimeoutFn(() => {
      if (this.heartbeatTimer !== handle || this.stopped || this.lifecycle !== lifecycle || this.socket !== socket) return;
      this.heartbeatTimer = undefined;
      const pingId = ++this.subscriptionId;
      this.pendingPingId = pingId;
      let deadline: TimerHandle | undefined;
      deadline = this.setTimeoutFn(() => {
        if (this.heartbeatTimeoutTimer !== deadline || this.stopped || this.lifecycle !== lifecycle || this.socket !== socket || this.pendingPingId !== pingId) return;
        this.heartbeatTimeoutTimer = undefined;
        this.disconnectSocket(socket);
      }, HA_HEARTBEAT_TIMEOUT_MS);
      this.heartbeatTimeoutTimer = deadline;
      try { socket.send(JSON.stringify({ id: pingId, type: 'ping' })); }
      catch { this.disconnectSocket(socket); }
    }, HA_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer = handle;
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) this.clearTimeoutFn(this.heartbeatTimer);
    if (this.heartbeatTimeoutTimer !== undefined) this.clearTimeoutFn(this.heartbeatTimeoutTimer);
    this.heartbeatTimer = undefined;
    this.heartbeatTimeoutTimer = undefined;
    this.pendingPingId = undefined;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined) return;
    const delay = Math.min(
      HA_RECONNECT_BASE_MS * (2 ** this.reconnectAttempt),
      HA_RECONNECT_MAX_MS,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = undefined;
      this.connectWebSocket();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer === undefined) return;
    this.clearTimeoutFn(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private startSubscriptionAckTimeout(socket: WebSocket, subscriptionId: number): void {
    this.clearSubscriptionAckTimeout();
    const lifecycle = this.lifecycle;
    let handle: TimerHandle | undefined;
    const callback = () => {
      if (this.subscriptionAckTimer !== handle) return;
      this.subscriptionAckTimer = undefined;
      if (
        this.stopped
        || this.lifecycle !== lifecycle
        || this.socket !== socket
        || this.pendingSubscriptionId !== subscriptionId
      ) return;
      this.disconnectSocket(socket);
    };
    handle = this.setTimeoutFn(callback, HA_SUBSCRIPTION_ACK_TIMEOUT_MS);
    this.subscriptionAckTimer = handle;
  }

  private clearSubscriptionAckTimeout(): void {
    if (this.subscriptionAckTimer === undefined) return;
    this.clearTimeoutFn(this.subscriptionAckTimer);
    this.subscriptionAckTimer = undefined;
  }

  private startPolling(): void {
    if (this.stopped || this.pollTimer !== undefined) return;
    this.pollTimer = this.setIntervalFn(() => {
      const lifecycle = this.lifecycle;
      void this.refreshStates(lifecycle).catch(() => { if (this.lifecycle === lifecycle) this.syncHealthy = false; });
    }, HA_POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer === undefined) return;
    this.clearIntervalFn(this.pollTimer);
    this.pollTimer = undefined;
  }
}

// ── the house's one client ───────────────────────────────────────────────────
// Hoisted out of `server/modules/map/ha.ts` (2026-08-24) so the
// Owlery can ring a script without owning a SECOND WebSocket, a second poll
// timer and a second rate-limit ledger against the same house — and without
// importing the Map module, which would break the module contract
// (`server/module.ts:5-12`: deleting a module's registry line removes it with no
// other edit). `server/modules/map/ha.ts` stays as a re-export shim because ten
// test files import that path, six of them without the extension.

let configuredHomeAssistant: HomeAssistantClient | undefined;
let environmentHomeAssistant: HomeAssistantClient | undefined;
let environmentHomeAssistantStart: Promise<void> | undefined;

/**
 * Inject an already-configured client (the localhost fixture in tests). Passing
 * null returns ownership to the runtime environment configuration.
 */
export function configureHomeAssistant(client: HomeAssistantClient | null): void {
  configuredHomeAssistant = client ?? undefined;
}

/** Whatever client exists right now, without waiting for a bootstrap. */
export function currentHomeAssistant(): HomeAssistantClient | undefined {
  return configuredHomeAssistant ?? environmentHomeAssistant;
}

/** Stop and clear the environment Home Assistant singleton (tests). */
export function resetSharedHomeAssistant(): void {
  environmentHomeAssistant?.stop();
  environmentHomeAssistant = undefined;
  environmentHomeAssistantStart = undefined;
}

/**
 * The house client. With a signal, the wait for the client's first start gives
 * up when the signal aborts: the shared start keeps going for other callers,
 * but this caller's acquisition rejects at once and never resolves later.
 */
export async function sharedHomeAssistant(signal?: AbortSignal): Promise<HomeAssistantClient | undefined> {
  signal?.throwIfAborted();
  if (configuredHomeAssistant) return configuredHomeAssistant;

  const baseUrl = process.env.BURROW_HASS_URL || process.env.BURROW_HA_URL;
  const token = process.env.BURROW_HASS_TOKEN || process.env.BURROW_HA_TOKEN;
  if (!baseUrl && !token) return undefined;
  if (!baseUrl || !token) throw new Error('Home Assistant configuration is incomplete');

  let client = environmentHomeAssistant;
  let start = environmentHomeAssistantStart;
  if (!client || !start) {
    const fresh = new HomeAssistantClient(baseUrl, token);
    client = fresh;
    environmentHomeAssistant = fresh;
    start = fresh.start().catch(() => {
      fresh.stop();
      if (environmentHomeAssistant === fresh) {
        environmentHomeAssistant = undefined;
        environmentHomeAssistantStart = undefined;
      }
      throw new HttpError(503, 'The house connection is not available.', 'house_unavailable');
    });
    start.catch(() => {});
    environmentHomeAssistantStart = start;
  }
  if (!signal) {
    await start;
    return client;
  }
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([start, new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
  signal.throwIfAborted();
  return client;
}
