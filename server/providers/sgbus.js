import { readResponseJsonCapped } from './common/http.js';
import { makeRateLimiter, clientKey } from './common/rate-limit.js';
import { admitSameSite } from './common/same-site.js';

/**
 * Singapore buses from LTA DataMall, with the AccountKey kept on this server
 * (LTA_DATAMALL_ACCOUNT_KEY):
 *
 * - `GET /api/sg-bus/stops`: every bus stop (BusStops, all pages), cached a day.
 * - `GET /api/sg-bus/arrivals?stops=83139,83149`: live arrivals at up to
 *   ARRIVAL_STOPS_MAX stops (v3/BusArrival), each stop cached ARRIVAL_TTL_MS.
 *   Every arriving bus carries its live position, load and deck type.
 * - `GET /api/sg-bus/route?service=10`: a service's stops in order, by
 *   direction (BusRoutes, all pages, cached a day).
 *
 * DataMall is a shared, monitored service: every upstream call, whichever
 * route asks, spends from one budget (UPSTREAM_PER_MIN), cached answers are
 * shared by every viewer, and concurrent asks for the same thing share one
 * call.
 */

export const DATAMALL_BASE = 'https://datamall2.mytransport.sg/ltaodataservice/';
export const ARRIVAL_STOPS_MAX = 25;
export const ARRIVAL_TTL_MS = 20_000;
const STATIC_TTL_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 500;
const MAX_PAGES = 80;
const UPSTREAM_TIMEOUT_MS = 12_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** DataMall calls a minute, all routes together. */
export const UPSTREAM_PER_MIN = 150;
/** Requests a minute per browser. */
const CLIENT_PER_MIN = 120;
const STOP_CODE = /^\d{5}$/;
const SERVICE_NO = /^[0-9A-Z]{1,5}$/;

const LOADS = new Set(['SEA', 'SDA', 'LSD']);
const TYPES = new Set(['SD', 'DD', 'BD']);

const accountKey = (env) => String(env.LTA_DATAMALL_ACCOUNT_KEY || '').trim();

/** A finite coordinate inside Singapore and its surrounds, else null. */
function coordinate(value, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

/** One stop record as the browser gets it, or null. */
export function compactStop(row) {
  const code = String(row?.BusStopCode ?? '');
  const lat = coordinate(row?.Latitude, 1.1, 1.5);
  const lon = coordinate(row?.Longitude, 103.5, 104.2);
  if (!STOP_CODE.test(code) || lat === null || lon === null) return null;
  return {
    code,
    name: String(row.Description ?? '').slice(0, 80),
    road: String(row.RoadName ?? '').slice(0, 80),
    lat,
    lon,
  };
}

/** One arriving bus as the browser gets it, or null when it has no fix. */
export function compactBus(bus) {
  if (!bus || !bus.EstimatedArrival) return null;
  const lat = coordinate(bus.Latitude, 1.1, 1.5);
  const lon = coordinate(bus.Longitude, 103.5, 104.2);
  return {
    eta: String(bus.EstimatedArrival).slice(0, 32),
    // Monitored buses report where they are; others are timetable guesses.
    live: Number(bus.Monitored) === 1 && lat !== null && lon !== null,
    lat,
    lon,
    load: LOADS.has(bus.Load) ? bus.Load : null,
    type: TYPES.has(bus.Type) ? bus.Type : null,
    wab: bus.Feature === 'WAB',
    origin: STOP_CODE.test(String(bus.OriginCode)) ? String(bus.OriginCode) : null,
    dest: STOP_CODE.test(String(bus.DestinationCode))
      ? String(bus.DestinationCode)
      : null,
    visit: Number(bus.VisitNumber) || 1,
  };
}

/** A stop's arrivals as the browser gets them. */
export function compactArrivals(code, payload) {
  const services = Array.isArray(payload?.Services) ? payload.Services : [];
  return {
    code,
    services: services
      .filter((service) => SERVICE_NO.test(String(service?.ServiceNo ?? '')))
      .map((service) => ({
        no: String(service.ServiceNo),
        operator: String(service.Operator ?? '').slice(0, 8),
        buses: [service.NextBus, service.NextBus2, service.NextBus3]
          .map(compactBus)
          .filter(Boolean),
      })),
  };
}

/** BusRoutes rows grouped: service → direction → stop codes in order. */
export function groupRoutes(rows) {
  const services = new Map();
  for (const row of rows) {
    const no = String(row?.ServiceNo ?? '');
    const code = String(row?.BusStopCode ?? '');
    const direction = Number(row?.Direction) || 1;
    const sequence = Number(row?.StopSequence);
    if (!SERVICE_NO.test(no) || !STOP_CODE.test(code)) continue;
    let directions = services.get(no);
    if (!directions) services.set(no, (directions = new Map()));
    let stops = directions.get(direction);
    if (!stops) directions.set(direction, (stops = []));
    stops.push({ code, sequence: Number.isFinite(sequence) ? sequence : stops.length });
  }
  const result = new Map();
  for (const [no, directions] of services)
    result.set(
      no,
      [...directions.entries()]
        .sort(([a], [b]) => a - b)
        .map(([direction, stops]) => ({
          direction,
          stops: stops
            .sort((a, b) => a.sequence - b.sequence)
            .map(({ code }) => code),
        })),
    );
  return result;
}

/**
 * The provider's state and upstream calls, apart from HTTP so tests can drive
 * it with a fetch double and a clock.
 */
export function createSgBusService({
  env = process.env,
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  upstreamPerMin = UPSTREAM_PER_MIN,
} = {}) {
  const budget = makeRateLimiter({
    windowMs: 60_000,
    max: upstreamPerMin,
    globalMax: upstreamPerMin,
    now,
  });
  let stops = null;
  let routes = null;
  const arrivals = new Map();

  async function datamall(path) {
    const key = accountKey(env);
    if (!key) throw Object.assign(new Error('no-key'), { status: 503 });
    if (!budget('datamall'))
      throw Object.assign(new Error('upstream-budget'), { status: 429 });
    const response = await fetchImpl(DATAMALL_BASE + path, {
      headers: { AccountKey: key, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`datamall-${response.status}`), {
        status: 502,
      });
    }
    return readResponseJsonCapped(response, MAX_BODY_BYTES);
  }

  async function allPages(endpoint) {
    const rows = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const payload = await datamall(
        `${endpoint}?$skip=${page * PAGE_SIZE}`,
      );
      const value = Array.isArray(payload?.value) ? payload.value : [];
      rows.push(...value);
      if (value.length < PAGE_SIZE) break;
    }
    return rows;
  }

  /** A cached value, refreshed when stale; concurrent callers share a load. */
  function cached(entry, ttlMs, load) {
    if (entry.value && now() - entry.at < ttlMs) return entry.value;
    entry.loading ??= load()
      .then((value) => {
        entry.value = value;
        entry.at = now();
        return value;
      })
      .finally(() => {
        entry.loading = null;
      });
    // A stale value answers while a refresh runs, so a failed refresh keeps
    // it (and is not an unhandled rejection: nobody waits on it).
    if (entry.value) {
      entry.loading.catch(() => {});
      return Promise.resolve(entry.value);
    }
    return entry.loading;
  }

  const stopsEntry = { value: null, at: 0, loading: null };
  const routesEntry = { value: null, at: 0, loading: null };

  return {
    async stops() {
      stops = await cached(stopsEntry, STATIC_TTL_MS, async () =>
        (await allPages('BusStops')).map(compactStop).filter(Boolean),
      );
      return stops;
    },
    async route(service) {
      if (!SERVICE_NO.test(service)) return null;
      routes = await cached(routesEntry, STATIC_TTL_MS, async () =>
        groupRoutes(await allPages('BusRoutes')),
      );
      return routes.get(service) ?? null;
    },
    async arrivals(codes) {
      const wanted = [...new Set(codes)].filter((code) => STOP_CODE.test(code));
      const t = now();
      for (const [code, entry] of arrivals)
        if (t - entry.at > 5 * 60_000 && !entry.loading) arrivals.delete(code);
      const settled = await Promise.allSettled(
        wanted.slice(0, ARRIVAL_STOPS_MAX).map((code) => {
          let entry = arrivals.get(code);
          if (!entry) arrivals.set(code, (entry = { value: null, at: 0, loading: null }));
          return cached(entry, ARRIVAL_TTL_MS, async () =>
            compactArrivals(
              code,
              await datamall(`v3/BusArrival?BusStopCode=${code}`),
            ),
          );
        }),
      );
      return settled
        .filter((result) => result.status === 'fulfilled')
        .map((result) => result.value);
    },
  };
}

function send(res, status, body, cacheSeconds = 0) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheSeconds ? `private, max-age=${cacheSeconds}` : 'no-store',
  });
  res.end(JSON.stringify(body));
}

/** The dev and preview servers' `/api/sg-bus` routes. */
export function sgBusProxy({
  service = createSgBusService(),
  ratePerMinute = CLIENT_PER_MIN,
} = {}) {
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: ratePerMinute,
    globalMax: ratePerMinute * 3,
  });
  const install = (server) => {
    server.middlewares.use('/api/sg-bus', async (req, res) => {
      if (req.method !== 'GET') return send(res, 405, { error: 'Method Not Allowed' });
      // Refused cross-site requests are answered by the gate itself.
      if (admitSameSite(req, res)) return;
      if (!allow(clientKey(req))) return send(res, 429, { error: 'Rate limit exceeded' });
      const url = new URL(req.url || '/', 'http://localhost');
      try {
        if (url.pathname === '/stops')
          return send(res, 200, { stops: await service.stops() }, 3600);
        if (url.pathname === '/route') {
          const no = String(url.searchParams.get('service') || '').toUpperCase();
          const route = await service.route(no);
          return route
            ? send(res, 200, { service: no, directions: route }, 3600)
            : send(res, 404, { error: 'Unknown service' });
        }
        if (url.pathname === '/arrivals') {
          const codes = String(url.searchParams.get('stops') || '')
            .split(',')
            .map((code) => code.trim())
            .filter(Boolean);
          if (!codes.length || codes.length > ARRIVAL_STOPS_MAX)
            return send(res, 400, {
              error: `Ask for 1 to ${ARRIVAL_STOPS_MAX} stop codes`,
            });
          return send(res, 200, {
            at: new Date().toISOString(),
            stops: await service.arrivals(codes),
          });
        }
        return send(res, 404, { error: 'Not found' });
      } catch (error) {
        const status = error?.status ?? 502;
        if (status >= 500) console.warn('[SG Bus]', error?.message || error);
        return send(res, status, {
          error:
            error?.message === 'no-key'
              ? 'LTA_DATAMALL_ACCOUNT_KEY is not configured'
              : error?.message === 'upstream-budget'
                ? 'DataMall budget reached; try again shortly'
                : 'Bus data unavailable',
        });
      }
    });
  };
  return {
    name: 'sg-bus',
    configureServer: install,
    configurePreviewServer: install,
  };
}
