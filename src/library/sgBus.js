/**
 * Singapore's buses, live, from LTA DataMall through this app's server
 * (`server/providers/sgbus.js`, which holds the key):
 *
 * - Bus stops near the eye, each with a board of its next buses (service and
 *   minutes) up close.
 * - Every bus the stops in view report a live fix for, as a 3D bus: a
 *   single deck, a taller double deck or a bendy bus as LTA reports it,
 *   coloured by how full it is (seats, standing, limited standing), with a
 *   badge of its service number. Between 20-second updates a bus drives
 *   along its own service's route (LTA BusRoutes: its stops in order, the
 *   roads between them), never backwards, so it keeps to the roads it runs.
 * - A bus or stop can be picked or searched for (its Context card: next
 *   stop and minutes, how full, deck, wheelchair access), and a bus
 *   followed, its way ahead drawn.
 *
 * Arrivals are asked for the stops nearest where the camera looks, at most
 * ARRIVAL_STOPS a poll; a bus is matched to its last fix by service and
 * distance, since the feed gives buses no ids.
 */
import {
  canvasOf,
  drawOf,
  findCamera,
  findGlobe,
  findQuery,
} from '../render/rendererOf.js';
import { fromDegrees, toLonLatH } from '../geo/ellipsoid.js';
import { cssColor } from '../render/color.js';
import { registerDynamicCredit } from '../data/dataCredits.js';
import { entityRecord, readEntityRecord } from '../data/entityRecords.js';
import { registerEntityContext } from '../data/contextStore.js';
import { entityFollowTarget } from '../data/followed.js';
import { msg, t } from '../i18n/index.js';
import { libraryLayerId } from './manifest.js';
import { createRoadSnapper } from './roadSnap.js';
import { createBusRoutes, isAhead } from './busRoute.js';
import { placeOn, routeSegment } from './liveTracks.js';

export const SG_BUS_LAYER_ID = libraryLayerId('sg-buses');
export const SG_BUS_POLL_MS = 20_000;
const ARRIVAL_STOPS = 25;
/** Above this the layer asks for no arrivals (buses are too small to see). */
const MAX_EYE_HEIGHT_M = 9_000;
/** Bus models within this of the eye; badges further out. */
const MODEL_RANGE_M = 1_500;
const BADGE_RANGE_M = 6_000;
const STOP_RANGE_M = 2_000;
const BOARD_RANGE_M = 700;
/** Boards for at most this many stops, nearest where the camera looks. */
const MAX_BOARDS = 6;
const MAX_MODELS = 150;
const MAX_STOPS_DRAWN = 200;
/** The same service this near is the same bus (seen from two stops). */
const SAME_BUS_M = 60;
/** A bus moves at most this far between polls. */
const MATCH_M = 700;
/**
 * LTA leaves a bus's position out of a poll now and then (unmonitored for
 * a moment, or between the stops asked): it is kept this many polls,
 * standing where it was, to be joined again when it is back; a followed
 * bus longer.
 */
const MAX_MISSED = 3;
const MAX_MISSED_FOLLOWED = 6;
/** A missed bus costs this much more to join, per poll missed (metres). */
const MISSED_PENALTY_M = 100;
const STILL_M = 8;
const MODEL_TICK_MS = 100;
/** A bus's move ends this long after the next poll is due, so it never stands between polls. */
const ARRIVE_SLACK_MS = 2_500;
/** Stops along its route a fix is looked for past the bus's last one. */
const LOOK_AHEAD_STOPS = 8;
/** Stops ahead of a followed bus asked about each poll, so it stays in the feed. */
const FOLLOW_STOPS_AHEAD = 8;
/** A followed bus's route is drawn this many stops ahead. */
const ROUTE_AHEAD_STOPS = 12;
/** Off a road's centre line into its left lane. */
const LANE_OFFSET_M = 1.8;
const MODEL_MIN_PX = 30;
/** A double-decker is about 4.4 m tall to a single deck's 3.33 m. */
const DOUBLE_DECK_HEIGHT = 1.32;
const METRES_PER_DEG = 111_320;
const DEG = Math.PI / 180;

/** How full a bus is, as LTA codes it, and its colour. */
export const SG_BUS_LOADS = Object.freeze({
  SEA: '#22c55e',
  SDA: '#f59e0b',
  LSD: '#ef4444',
});
const UNKNOWN_LOAD = '#94a3b8';

const CREDIT = Object.freeze({
  key: 'sg-buses',
  html: 'Bus data: Land Transport Authority (LTA DataMall)',
});

const escapeXml = (text) =>
  String(text).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

const badges = new Map();
/** The same badge object for the same service and load (one texture each). */
function badgeImage(service, load) {
  const key = `${service}|${load}`;
  let badge = badges.get(key);
  if (!badge) {
    const { svg, size } = busBadgeSvg(service, load);
    badges.set(key, (badge = { image: Object.freeze({ svg }), size }));
  }
  return badge;
}

/** A service-number badge: the number on its load's colour. */
export function busBadgeSvg(service, load) {
  const width = 14 + 9 * String(service).length;
  const fill = SG_BUS_LOADS[load] ?? UNKNOWN_LOAD;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width * 2}" height="44"><rect x="2" y="2" rx="10" width="${width * 2 - 4}" height="40" fill="${fill}" stroke="rgba(0,0,0,0.55)" stroke-width="3"/><text x="${width}" y="31" font-family="Inter,Arial,sans-serif" font-size="26" font-weight="700" fill="#0b1220" text-anchor="middle">${escapeXml(service)}</text></svg>`,
    size: [width, 22],
  };
}

/** Minutes until `eta` (ISO), "Arr" under one. */
export function minutesUntil(eta, now) {
  const ms = Date.parse(eta) - now;
  if (!Number.isFinite(ms)) return null;
  const minutes = Math.floor(ms / 60_000);
  return minutes <= 0 ? 'Arr' : `${minutes}m`; // i18n-ignore: LTA's own arrival shorthand
}

/** A stop's board: its next few services and minutes, soonest first. */
export function stopBoardSvg(stop, arrivals, now) {
  const rows = (arrivals?.services ?? [])
    .map((service) => {
      const next = service.buses[0];
      const when = next ? minutesUntil(next.eta, now) : null;
      const ms = next ? Date.parse(next.eta) - now : Infinity;
      return when ? { no: service.no, when, ms, load: next.load } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.ms - b.ms)
    .slice(0, 5);
  const lineH = 30;
  const height = 44 + Math.max(1, rows.length) * lineH;
  const width = 300;
  const name = escapeXml(stop.name || stop.code).slice(0, 26);
  const lines = rows.length
    ? rows
        .map(
          (row, i) =>
            `<rect x="14" y="${46 + i * lineH}" rx="6" width="64" height="24" fill="${SG_BUS_LOADS[row.load] ?? UNKNOWN_LOAD}"/><text x="46" y="${64 + i * lineH}" font-size="18" font-weight="700" fill="#0b1220" text-anchor="middle">${escapeXml(row.no)}</text><text x="${width - 16}" y="${64 + i * lineH}" font-size="19" font-weight="600" fill="#e8eaed" text-anchor="end">${escapeXml(row.when)}</text>`,
        )
        .join('')
    : `<text x="16" y="66" font-size="17" fill="#9aa4b2">—</text>`;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Inter,Arial,sans-serif"><rect x="1" y="1" rx="12" width="${width - 2}" height="${height - 2}" fill="rgba(12,12,20,0.86)" stroke="rgba(255,255,255,0.18)" stroke-width="2"/><text x="16" y="30" font-size="18" font-weight="700" fill="#ffffff">${name}</text><text x="${width - 16}" y="30" font-size="14" fill="#9aa4b2" text-anchor="end">${escapeXml(stop.code)}</text>${lines}</svg>`,
    size: [width / 2, height / 2],
  };
}

const STOP_IMAGE = Object.freeze({
  svg: '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28"><rect x="2" y="2" rx="7" width="24" height="24" fill="#ffffff" stroke="#0b1220" stroke-width="3"/><rect x="8" y="8" width="12" height="9" rx="2" fill="#0b1220"/><circle cx="10.5" cy="19.5" r="1.8" fill="#0b1220"/><circle cx="17.5" cy="19.5" r="1.8" fill="#0b1220"/></svg>',
});

function metresBetween(a, b) {
  const cos = Math.cos(((a.lat + b.lat) / 2) * DEG);
  return Math.hypot(
    (a.lon - b.lon) * METRES_PER_DEG * cos,
    (a.lat - b.lat) * METRES_PER_DEG,
  );
}

/** How full a bus is, in words. */
const LOAD_WORDS = Object.freeze({
  SEA: msg('Seats available'),
  SDA: msg('Standing available'),
  LSD: msg('Limited standing'),
});
/** What a bus is, in words. */
const DECK_WORDS = Object.freeze({
  SD: msg('Single deck'),
  DD: msg('Double deck'),
  BD: msg('Bendy bus'),
});

/**
 * Buses from a poll's arrivals: each live fix once (a bus two stops both
 * expect is one bus), with its service, load, deck, ends and when each stop
 * that asked expects it.
 */
export function busesFromArrivals(stops) {
  const buses = [];
  for (const stop of stops)
    for (const service of stop.services ?? [])
      for (const bus of service.buses ?? []) {
        if (!bus.live) continue;
        const fix = { lat: bus.lat, lon: bus.lon };
        const same = buses.find(
          (other) =>
            other.service === service.no &&
            (!other.dest || !bus.dest || other.dest === bus.dest) &&
            metresBetween(other, fix) < SAME_BUS_M,
        );
        if (same) {
          same.etas.push({ code: stop.code, eta: bus.eta });
          continue;
        }
        buses.push({
          service: service.no,
          operator: service.operator || null,
          lat: bus.lat,
          lon: bus.lon,
          load: bus.load,
          type: bus.type,
          wab: bus.wab,
          dest: bus.dest,
          origin: bus.origin ?? null,
          etas: [{ code: stop.code, eta: bus.eta }],
        });
      }
  return buses;
}

/**
 * Match this poll's buses to the last poll's: the nearest unclaimed bus of
 * the same service, heading the same way, within MATCH_M. Returns each new
 * bus's previous index or -1.
 */
export function matchBuses(previous, next) {
  const pairs = [];
  next.forEach((bus, i) =>
    previous.forEach((other, j) => {
      if (other.service !== bus.service) return;
      if (other.dest && bus.dest && other.dest !== bus.dest) return;
      // A bus missing from the last polls may have gone further; it is
      // joined after the buses seen last time.
      const missed = other.missed ?? 0;
      const d = metresBetween(other, bus);
      if (d <= Math.min(MATCH_M * (1 + missed), 2_000))
        pairs.push([d + missed * MISSED_PENALTY_M, i, j]);
    }),
  );
  pairs.sort((a, b) => a[0] - b[0]);
  const result = new Array(next.length).fill(-1);
  const taken = new Set();
  for (const [, i, j] of pairs) {
    if (result[i] !== -1 || taken.has(j)) continue;
    result[i] = j;
    taken.add(j);
  }
  return result;
}

/** Publish a pick/search context (none without a page to hold the store, as in tests). */
function publishContext(carrier, metadata) {
  if (typeof window === 'undefined') return;
  registerEntityContext(carrier, metadata);
}

/** A segment standing at one point. */
const standAt = (lat, lon, t) => ({
  fromLat: lat,
  fromLon: lon,
  toLat: lat,
  toLon: lon,
  t0: t,
  t1: t,
  path: null,
});

/** A point `m` metres to the left of a course (Singapore drives on the left). */
function leftOf(lat, lon, courseDeg, m) {
  const h = courseDeg * DEG;
  return {
    lat: lat + (Math.sin(h) * m) / METRES_PER_DEG,
    lon: lon - (Math.cos(h) * m) / (METRES_PER_DEG * Math.cos(lat * DEG)),
  };
}

/**
 * @param {object} options
 * @param {(url: string, init?: object) => Promise<object>} [options.fetchJson]
 * @param {(reason: string) => void} [options.requestRender]
 * @param {(id: string) => void} [options.holdRender]
 * @param {(id: string) => void} [options.releaseRender]
 * @param {((name: string) => Promise<{url: string, gltf?: Uint8Array, scale: number}|null>)|null} [options.loadVehicleModel]
 * @param {((box: object) => Promise<object[]>)|null} [options.loadRoads]
 */
export function createSgBusLayer({
  fetchJson = async (url, init) => {
    const response = await fetch(url, init);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  },
  requestRender = () => {},
  holdRender = () => {},
  releaseRender = () => {},
  loadVehicleModel = null,
  loadRoads = null,
  now = () => Date.now(),
  setInterval: every = globalThis.setInterval,
  clearInterval: stopEvery = globalThis.clearInterval,
} = {}) {
  let viewer = null;
  let enabled = false;
  let stops = null;
  /** Stop code → stop. */
  const stopIndex = new Map();
  let stopsLoading = null;
  /** Stop code → its last arrivals. */
  const boards = new Map();
  /** Stop code → ground height under it, once known. */
  const stopGround = new Map();
  let buses = [];
  let nextBusId = 0;
  let pollTimer = null;
  let tickTimer = null;
  let polling = false;
  let lastUpdate = null;
  let error = null;
  let removeMoveEnd = null;
  let moveTimer = null;
  const sets = { models: null, badges: null, stops: null, boards: null, route: null };
  /** Fleet models by name; undefined until loaded, null where none. */
  const models = {};
  const roads = createRoadSnapper({ loadRoads, isActive: () => enabled });
  const routes = createBusRoutes({
    fetchJson: (url) => fetchJson(url),
    stopAt: (code) => stopIndex.get(code) ?? null,
    roadRoute: (...args) => roads.route(...args),
    roadsCover: (lat, lon) => roads.covers(lat, lon),
    roadsVersion: () => roads.version(),
    now,
  });
  /** What a pick, a search or a follow holds for each bus and stop. */
  const carriers = new Map();
  /** Searchable records: live buses (kept up to date in place) and stops. */
  const busRecords = new Map();
  const stopRecords = new Map();
  /** The bus the camera follows, by id. */
  let followedId = null;
  let routeShownFor = null;
  /** Moves along a route, along roads, and straight, last poll (QA). */
  let moves = { route: 0, road: 0, straight: 0, held: 0 };
  const holdId = 'sg-buses';
  const render = () => requestRender('sg-buses');

  function groundKind() {
    return findGlobe(viewer)?.isGlobeVisible?.() === false
      ? 'surface'
      : 'terrain';
  }

  function groundNow(place) {
    const height = findQuery(viewer)?.sampleHeightNow?.(
      { lon: place.lon, lat: place.lat },
      { against: groundKind() },
    );
    return Number.isFinite(height) && height !== 0 ? height : null;
  }

  async function loadModels() {
    if (!loadVehicleModel || models.city_bus !== undefined) return;
    for (const name of ['city_bus', 'articulated_bus']) {
      try {
        models[name] = (await loadVehicleModel(name)) ?? null;
      } catch {
        models[name] = null;
      }
    }
  }

  async function ensureStops() {
    if (stops || stopsLoading) return stopsLoading;
    stopsLoading = fetchJson('/api/sg-bus/stops')
      .then((body) => {
        stops = Array.isArray(body?.stops) ? body.stops : [];
        for (const stop of stops) stopIndex.set(stop.code, stop);
      })
      .catch((caught) => {
        error = caught?.message || String(caught);
      })
      .finally(() => {
        stopsLoading = null;
      });
    return stopsLoading;
  }

  /** Where the camera looks (the screen centre on the ground), and the eye. */
  function views() {
    const pose = findCamera(viewer)?.pose?.();
    if (!pose?.position) return null;
    const eye = toLonLatH(pose.position);
    const canvas = canvasOf(viewer);
    const centre =
      canvas &&
      findQuery(viewer)?.pickEllipsoid?.(
        canvas.clientWidth / 2,
        canvas.clientHeight / 2,
      );
    const look = centre ? toLonLatH(centre) : eye;
    return { eye, look };
  }

  function nearestStops(place, radiusM, limit) {
    if (!stops) return [];
    const found = [];
    for (const stop of stops) {
      const d = metresBetween(stop, place);
      if (d <= radiusM) found.push([d, stop]);
    }
    found.sort((a, b) => a[0] - b[0]);
    return found.slice(0, limit).map(([, stop]) => stop);
  }

  /** The stops a followed bus comes to next, so it stays in the feed. */
  function stopsAhead(bus, limit) {
    const line = bus?.line;
    if (!line) return [];
    const from = (bus.on?.leg ?? 0) + 1;
    return line.codes
      .slice(from, from + limit)
      .map((code) => stopIndex.get(code))
      .filter(Boolean);
  }

  async function poll() {
    if (!enabled || !viewer || polling) return;
    const seen = views();
    if (!seen || !(seen.eye.height < MAX_EYE_HEIGHT_M)) return;
    polling = true;
    try {
      await ensureStops();
      const radius = Math.min(3_000, Math.max(600, seen.eye.height * 1.5));
      const followed = buses.find((bus) => bus.id === followedId);
      const ahead = stopsAhead(followed, FOLLOW_STOPS_AHEAD);
      const asked = [
        ...ahead,
        ...nearestStops(seen.look, radius, ARRIVAL_STOPS).filter(
          (stop) => !ahead.includes(stop),
        ),
      ].slice(0, ARRIVAL_STOPS);
      if (!asked.length) return;
      const body = await fetchJson(
        `/api/sg-bus/arrivals?stops=${asked.map((stop) => stop.code).join(',')}`,
      );
      if (!enabled) return;
      for (const arrivals of body?.stops ?? []) boards.set(arrivals.code, arrivals);
      update(busesFromArrivals(body?.stops ?? []));
      drawStops(seen);
      lastUpdate = now();
      error = null;
    } catch (caught) {
      error = caught?.message || String(caught);
    } finally {
      polling = false;
      render();
    }
  }

  /**
   * How a bus moves from where it is drawn to its new fix: along its own
   * route's line when that is known and the fix is on it (never backwards:
   * a fix behind it is a stale report, so it stands); else along the roads;
   * else straight.
   */
  function moveFor(before, fresh, t) {
    const drawn = placeOn(before.seg, t);
    const line = routes.lineFor(fresh.service, { dest: fresh.dest, origin: fresh.origin });
    if (line) {
      const hint = before.line?.codes === line.codes ? before.on : null;
      const from = routes.project(line, drawn.lat, drawn.lon, {
        fromLeg: hint ? Math.max(0, hint.leg - 1) : 0,
        ahead: hint ? 3 : Infinity,
      });
      const to = routes.project(line, fresh.lat, fresh.lon, {
        fromLeg: from ? from.leg : 0,
        ahead: from ? LOOK_AHEAD_STOPS : Infinity,
      });
      if (from && to) {
        if (!isAhead(from, to)) {
          moves.held++;
          return { seg: standAt(from.lat, from.lon, t), line, on: from };
        }
        const seg = {
          fromLat: from.lat,
          fromLon: from.lon,
          toLat: to.lat,
          toLon: to.lon,
          t0: t,
          t1: t + SG_BUS_POLL_MS + ARRIVE_SLACK_MS,
          path: null,
        };
        routeSegment(seg, routes.pathBetween(line, from, to));
        seg.onRoad = Boolean(seg.path);
        moves.route++;
        return { seg, line, on: to };
      }
      if (to) {
        // Joining its line: straight onto it, then along it.
        moves.straight++;
        return {
          seg: {
            fromLat: drawn.lat,
            fromLon: drawn.lon,
            toLat: to.lat,
            toLon: to.lon,
            t0: t,
            t1: t + SG_BUS_POLL_MS + ARRIVE_SLACK_MS,
            path: null,
          },
          line,
          on: to,
        };
      }
    }
    const seg = {
      fromLat: drawn.lat,
      fromLon: drawn.lon,
      toLat: fresh.lat,
      toLon: fresh.lon,
      t0: t,
      t1: t + SG_BUS_POLL_MS + ARRIVE_SLACK_MS,
      path: null,
    };
    const way =
      metresBetween(drawn, fresh) >= STILL_M &&
      roads.covers(drawn.lat, drawn.lon) &&
      roads.covers(fresh.lat, fresh.lon)
        ? roads.route(drawn.lat, drawn.lon, fresh.lat, fresh.lon)
        : null;
    if (way) {
      routeSegment(seg, way.points);
      seg.onRoad = true;
      moves.road++;
    } else moves.straight++;
    return { seg, line, on: null };
  }

  /** Take a poll's buses: matched ones move on from where they are drawn. */
  function update(fresh) {
    const match = matchBuses(buses, fresh);
    const t = now();
    moves = { route: 0, road: 0, straight: 0, held: 0 };
    const kept = new Set();
    const next = fresh.map((bus, i) => {
      const before = match[i] === -1 ? null : buses[match[i]];
      if (before) {
        kept.add(before);
        const { seg, line, on } = moveFor(before, bus, t);
        return {
          ...bus,
          id: before.id,
          courseDeg: before.courseDeg,
          seg,
          line,
          on,
          fromH: undefined,
          toH: undefined,
        };
      }
      // First seen: on its line when it is near it.
      const line = routes.lineFor(bus.service, { dest: bus.dest, origin: bus.origin });
      const on = line ? routes.project(line, bus.lat, bus.lon) : null;
      return {
        ...bus,
        id: `b${nextBusId++}`,
        courseDeg: null,
        seg: standAt(on?.lat ?? bus.lat, on?.lon ?? bus.lon, t),
        line,
        on,
      };
    });
    // A bus the stops asked no longer report holds where it is drawn for a
    // few polls (it may be back), then goes.
    for (const bus of buses) {
      if (kept.has(bus)) continue;
      const missed = (bus.missed ?? 0) + 1;
      if (missed > (bus.id === followedId ? MAX_MISSED_FOLLOWED : MAX_MISSED)) continue;
      const drawn = placeOf(bus, t);
      next.push({ ...bus, stale: true, missed, seg: standAt(drawn.lat, drawn.lon, t) });
    }
    buses = next;
    syncRecords(t);
    if (buses.length) holdRender(holdId);
    else releaseRender(holdId);
  }

  /** Where a bus is at `t`, with the way it moves. */
  const placeOf = (bus, t) => placeOn(bus.seg, t);

  function sampleGround(near) {
    const query = findQuery(viewer);
    if (!query?.sampleHeight) return;
    const wanted = near.filter((bus) => bus.toH === undefined && !bus.sampling);
    if (!wanted.length) return;
    for (const bus of wanted) bus.sampling = true;
    const points = wanted.flatMap((bus) => [
      { lon: bus.seg.fromLon, lat: bus.seg.fromLat },
      { lon: bus.seg.toLon, lat: bus.seg.toLat },
    ]);
    query
      .sampleHeight(points, { against: groundKind() })
      .then((samples) => {
        const usable = (sample) =>
          sample && sample.source !== 'ellipsoid' && Number.isFinite(sample.height)
            ? sample.height
            : null;
        wanted.forEach((bus, i) => {
          bus.sampling = false;
          const fromH = usable(samples[i * 2]);
          const toH = usable(samples[i * 2 + 1]);
          if (fromH === null || toH === null) return;
          bus.fromH = fromH;
          bus.toH = toH;
        });
      })
      .catch(() => {
        for (const bus of wanted) bus.sampling = false;
      });
  }

  /** The carrier a pick, a search and a follow share for one bus or stop. */
  function carrierFor(id) {
    let carrier = carriers.get(id);
    if (!carrier) carriers.set(id, (carrier = { id }));
    return carrier;
  }

  /** The next stop a bus is due at, of those asked: `{stop, eta}` or null. */
  function nextStopOf(bus, t) {
    let best = null;
    for (const { code, eta } of bus.etas ?? []) {
      const at = Date.parse(eta);
      if (!Number.isFinite(at) || at < t - 30_000) continue;
      if (!best || at < best.at) best = { code, at, eta };
    }
    const stop = best && stopIndex.get(best.code);
    return stop ? { stop, eta: best.eta } : null;
  }

  /** A bus's title: its service and where it is going. */
  function busTitle(bus) {
    const dest = bus.dest && stopIndex.get(bus.dest)?.name;
    return dest
      ? t('Bus {service} to {place}', { service: bus.service, place: dest })
      : t('Bus {service}', { service: bus.service });
  }

  /** Keep the live buses' records, contexts and pick carriers current. */
  function syncRecords(at) {
    const live = new Set();
    for (const bus of buses) {
      live.add(bus.id);
      const place = placeOf(bus, at);
      const next = nextStopOf(bus, at);
      const record = busRecords.get(bus.id) ?? {};
      Object.assign(record, {
        id: bus.id,
        // Searching a service number finds its buses.
        key: bus.service,
        name: busTitle(bus),
        service: bus.service,
        operator: bus.operator || undefined,
        nextStop: next
          ? `${next.stop.name} · ${minutesUntil(next.eta, at) ?? ''}`.trim()
          : undefined,
        load: bus.load ? t(LOAD_WORDS[bus.load]) : undefined,
        deck: bus.type ? t(DECK_WORDS[bus.type]) : undefined,
        wheelchair: bus.wab ? t('Wheelchair accessible') : undefined,
        from: bus.origin ? stopIndex.get(bus.origin)?.name : undefined,
        latitude: place.lat,
        longitude: place.lon,
      });
      busRecords.set(bus.id, record);
      const carrier = carrierFor(bus.id);
      const accent = SG_BUS_LOADS[bus.load] ?? UNKNOWN_LOAD;
      Object.assign(entityRecord(carrier), {
        trackedId: `${SG_BUS_LAYER_ID}:${bus.id}`,
        labelModel: {
          title: record.name,
          details: [record.nextStop, record.load].filter(Boolean),
          accent,
        },
      });
      publishContext(carrier, {
        id: bus.id,
        layerId: SG_BUS_LAYER_ID,
        layerName: 'Singapore buses (live)', // i18n-ignore: layer name
        label: record.name,
        latitude: place.lat,
        longitude: place.lon,
        properties: {},
      });
    }
    for (const id of [...busRecords.keys()])
      if (!live.has(id)) {
        busRecords.delete(id);
        if (id !== followedId) carriers.delete(id);
      }
  }

  /** A stop's record (made once, its arrivals refreshed). */
  function stopRecord(stop, at) {
    let record = stopRecords.get(stop.code);
    if (!record) {
      record = {
        id: stop.code,
        name: stop.name || t('Bus stop {code}', { code: stop.code }),
        place: stop.road || undefined,
        stopCode: stop.code,
        latitude: stop.lat,
        longitude: stop.lon,
      };
      stopRecords.set(stop.code, record);
    }
    const arrivals = boards.get(stop.code);
    if (arrivals) {
      const soonest = (arrivals.services ?? [])
        .map((service) => ({ no: service.no, eta: service.buses[0]?.eta }))
        .filter((row) => row.eta)
        .sort((a, b) => Date.parse(a.eta) - Date.parse(b.eta))
        .slice(0, 6)
        .map((row) => `${row.no} ${minutesUntil(row.eta, at) ?? ''}`.trim());
      record.nextBuses = soonest.join(' · ') || undefined;
    }
    return record;
  }

  /** Move the buses along their segments: models up close, badges further. */
  function tick() {
    if (!enabled || !viewer || !buses.length) return;
    const seen = views();
    if (!seen) return;
    const { eye } = seen;
    const t = now();
    roads.ensure(eye);
    const placed = [];
    for (const bus of buses) {
      const place = placeOf(bus, t);
      if (place.courseDeg !== null && place.f < 1) bus.courseDeg = place.courseDeg;
      if (bus.seg.onRoad) {
        // On its route's roads already: in the left lane, facing along it.
        if (bus.courseDeg !== null) Object.assign(place, leftOf(place.lat, place.lon, bus.courseDeg, LANE_OFFSET_M));
      } else {
        const onRoad = roads.snap(place.lat, place.lon, place.courseDeg ?? bus.courseDeg);
        if (onRoad) {
          place.lat = onRoad.lat;
          place.lon = onRoad.lon;
        }
        bus.courseDeg = onRoad?.courseDeg ?? place.courseDeg ?? bus.courseDeg;
      }
      bus.courseDeg ??= 0;
      bus.place = place;
      const record = busRecords.get(bus.id);
      if (record) {
        record.latitude = place.lat;
        record.longitude = place.lon;
      }
      const d = Math.hypot(metresBetween(place, eye), eye.height);
      if (d < BADGE_RANGE_M || bus.id === followedId) placed.push({ bus, place, d });
    }
    placed.sort((a, b) => a.d - b.d);
    const near = placed.filter(({ d }) => d < MODEL_RANGE_M).slice(0, MAX_MODELS);
    sampleGround(near.map(({ bus }) => bus));
    const draw = drawOf(viewer);
    const groundOf = ({ bus, place }) =>
      bus.toH === undefined
        ? (bus.groundNow ??= groundNow(place))
        : bus.fromH + (bus.toH - bus.fromH) * place.f;
    for (const entry of placed) entry.bus.ground = groundOf(entry);
    if (models.city_bus) {
      sets.models ??= draw.models({ id: 'sg-buses:models', pickable: true });
      sets.models.set(
        near
          .map(({ bus, place }) => {
            if (bus.ground === null) return null;
            const model =
              (bus.type === 'BD' && models.articulated_bus) || models.city_bus;
            return {
              id: bus.id,
              url: model.url,
              ...(model.gltf ? { gltf: model.gltf } : {}),
              pos: { lon: place.lon, lat: place.lat, height: bus.ground },
              height: 'absolute',
              orientation: { heading: (bus.courseDeg + 180) * DEG, pitch: 0, roll: 0 },
              scale: model.scale,
              ...(bus.type === 'DD' ? { axisScale: [1, DOUBLE_DECK_HEIGHT, 1] } : {}),
              minPixelSize: MODEL_MIN_PX,
              // The whole body takes the load's colour, readable from afar;
              // the livery band carries it at full strength.
              tint: SG_BUS_LOADS[bus.load] ?? UNKNOWN_LOAD,
              colorBlend: { mode: 'mix', amount: 0.55 },
              maskColor: SG_BUS_LOADS[bus.load] ?? UNKNOWN_LOAD,
              displayRange: [0, MODEL_RANGE_M],
              meta: carrierFor(bus.id),
            };
          })
          .filter(Boolean),
      );
    }
    sets.badges ??= draw.icons({
      id: 'sg-buses:badges',
      pickable: true,
      horizonCull: true,
      blend: 'translucent',
    });
    sets.badges.set(
      placed.map(({ bus, place }) => {
        const ground = bus.ground ?? 20;
        const badge = badgeImage(bus.service, bus.load);
        const roof = bus.type === 'DD' ? 4.4 : 3.4;
        return {
          id: bus.id,
          pos: { lon: place.lon, lat: place.lat, height: ground + roof + 3 },
          height: 'absolute',
          image: badge.image,
          size: badge.size,
          anchor: 'bottom',
          disableDepthTest: Infinity,
          meta: carrierFor(bus.id),
        };
      }),
    );
    drawFollowedRoute(t);
  }

  /** The followed bus's way ahead along its route. */
  function drawFollowedRoute(t) {
    const bus = followedId && buses.find((b) => b.id === followedId);
    const key = bus?.line && bus.on ? `${bus.id}|${bus.line.codes[0]}|${bus.on.leg}|${roads.version()}` : null;
    if (key === routeShownFor) return;
    routeShownFor = key;
    if (!key) {
      sets.route?.set([]);
      return;
    }
    const last = Math.min(bus.line.codes.length - 1, bus.on.leg + ROUTE_AHEAD_STOPS);
    const end = { leg: last - 1, f: 1 };
    const points = routes.pathBetween(bus.line, bus.on, end);
    if (points.length < 2) return;
    sets.route ??= drawOf(viewer).lines({ id: 'sg-buses:route', pickable: false });
    const accent = cssColor(SG_BUS_LOADS[bus.load] ?? '#38bdf8') ?? [0.2, 0.7, 1, 1];
    // Just above the road at the bus's ground (Singapore is low and flat
    // enough over a dozen stops), dashed where buildings hide it.
    const height = (bus.ground ?? 15) + 4;
    let lengthM = 0;
    for (let i = 1; i < points.length; i++) lengthM += metresBetween(points[i - 1], points[i]);
    sets.route.set([
      {
        id: 'route',
        positions: points.map((p) => fromDegrees(p.lon, p.lat, height)),
        widthPx: 5,
        mode: '3d',
        style: {
          kind: 'flow',
          color: [accent[0], accent[1], accent[2], 0.9],
          repeat: Math.max(4, Math.round(lengthM / 40)),
          duty: 0.7,
          speed: 0.6,
        },
        depthFail: {
          kind: 'dash',
          color: [accent[0], accent[1], accent[2], 0.75],
          length: 14,
        },
      },
    ]);
    void t;
  }

  /** The stops near where the camera looks, with boards up close. */
  function drawStops(seen) {
    const draw = drawOf(viewer);
    const near = nearestStops(seen.look, STOP_RANGE_M, MAX_STOPS_DRAWN);
    const height = (stop) => {
      if (!stopGround.has(stop.code)) {
        const ground = groundNow(stop);
        if (ground !== null) stopGround.set(stop.code, ground);
      }
      return stopGround.get(stop.code) ?? null;
    };
    sets.stops ??= draw.icons({
      id: 'sg-buses:stops',
      pickable: true,
      horizonCull: true,
    });
    sets.boards ??= draw.icons({
      id: 'sg-buses:boards',
      pickable: true,
      horizonCull: true,
      blend: 'translucent',
    });
    const t = now();
    const placed = near
      .map((stop) => ({ stop, ground: height(stop) }))
      .filter(({ ground }) => ground !== null);
    const stopCarrier = (stop) => {
      const carrier = carrierFor(`stop:${stop.code}`);
      const record = stopRecord(stop, t);
      if (!readEntityRecord(carrier)?.contextId)
        publishContext(carrier, {
          id: stop.code,
          layerId: SG_BUS_LAYER_ID,
          layerName: 'Singapore buses (live)', // i18n-ignore: layer name
          label: record.name,
          latitude: stop.lat,
          longitude: stop.lon,
          properties: {},
        });
      return carrier;
    };
    sets.stops.set(
      placed.map(({ stop, ground }) => ({
        id: stop.code,
        pos: { lon: stop.lon, lat: stop.lat, height: ground + 2.5 },
        height: 'absolute',
        image: STOP_IMAGE,
        size: [14, 14],
        displayRange: [0, STOP_RANGE_M],
        meta: stopCarrier(stop),
      })),
    );
    sets.boards.set(
      placed
        .filter(({ stop }) => boards.has(stop.code))
        // `near` is nearest first: the stops right where the camera looks.
        .slice(0, MAX_BOARDS)
        .map(({ stop, ground }) => {
          const board = stopBoardSvg(stop, boards.get(stop.code), t);
          return {
            id: `board:${stop.code}`,
            pos: { lon: stop.lon, lat: stop.lat, height: ground + 9 },
            height: 'absolute',
            image: { svg: board.svg },
            size: board.size,
            anchor: 'bottom',
            displayRange: [0, BOARD_RANGE_M],
            disableDepthTest: Infinity,
            meta: stopCarrier(stop),
          };
        }),
    );
  }

  /** Follow a live bus with the camera; false when there is no such bus. */
  function followItem(id) {
    const bus = buses.find((b) => b.id === id);
    const camera = findCamera(viewer);
    if (!bus || !camera?.follow) return false;
    followedId = id;
    routeShownFor = null;
    const carrier = carrierFor(id);
    const position = () => {
      const current = buses.find((b) => b.id === id) ?? bus;
      const place = current.place ?? placeOf(current, now());
      return fromDegrees(place.lon, place.lat, (current.ground ?? 15) + 3);
    };
    entityRecord(carrier).displayPosition = position;
    camera.follow(
      entityFollowTarget(carrier, {
        key: `${SG_BUS_LAYER_ID}:${id}`,
        position,
        frame: 'enu',
        viewFrom: { x: 0, y: -230, z: 170 },
        minRange: 40,
        transitionS: 1.5,
      }),
    );
    // Ask about the stops it comes to next straight away.
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => void poll(), 300);
    return true;
  }

  /** Stop following (the card closed, or the person let go). */
  function stopFollowing() {
    if (!followedId) return;
    const key = `${SG_BUS_LAYER_ID}:${followedId}`;
    followedId = null;
    routeShownFor = null;
    sets.route?.set([]);
    const camera = findCamera(viewer);
    if (camera?.followed?.key === key) camera.follow(null);
  }

  function disposeSets() {
    for (const key of Object.keys(sets)) {
      try {
        sets[key]?.dispose();
      } catch {
        /* its scene is already gone */
      }
      sets[key] = null;
    }
  }

  function stop() {
    if (pollTimer !== null) stopEvery(pollTimer);
    if (tickTimer !== null) stopEvery(tickTimer);
    pollTimer = tickTimer = null;
    clearTimeout(moveTimer);
    moveTimer = null;
    removeMoveEnd?.();
    removeMoveEnd = null;
  }

  return {
    id: SG_BUS_LAYER_ID,
    name: 'Singapore buses (live)', // i18n-ignore: layer name, like the library's
    icon: '🚌',
    source: 'Land Transport Authority', // i18n-ignore: provider name
    libraryEntryId: 'sg-buses',
    updateInterval: 0,
    statsRefreshInterval: 1000,
    async init(nextViewer) {
      viewer = nextViewer;
    },
    async update() {},
    async enable(nextViewer) {
      viewer = nextViewer || viewer;
      enabled = true;
      registerDynamicCredit(viewer, CREDIT);
      stop();
      await loadModels();
      pollTimer = every(() => void poll(), SG_BUS_POLL_MS);
      // One bad bus never freezes the rest: a tick that throws is reported.
      tickTimer = every(() => {
        try {
          tick();
        } catch (caught) {
          error = caught?.message || String(caught);
        }
      }, MODEL_TICK_MS);
      // A new view asks for its own stops once the camera settles.
      removeMoveEnd =
        findCamera(viewer)?.on?.('moveEnd', () => {
          clearTimeout(moveTimer);
          moveTimer = setTimeout(() => void poll(), 1200);
        }) ?? null;
      await poll();
    },
    async disable() {
      stopFollowing();
      enabled = false;
      stop();
      disposeSets();
      buses = [];
      busRecords.clear();
      boards.clear();
      roads.clear();
      releaseRender(holdId);
      render();
    },
    async destroy() {
      stopFollowing();
      enabled = false;
      stop();
      disposeSets();
      buses = [];
      busRecords.clear();
      releaseRender(holdId);
      viewer = null;
    },
    getStats() {
      if (!enabled) return { count: 0, lastUpdate };
      return {
        count: buses.filter((bus) => !bus.stale).length,
        lastUpdate,
        loading: polling,
        error,
      };
    },
    getRowControls: () => [],
    /**
     * Live buses and every bus stop, for search and the Context card: a bus
     * by its service number or where it goes, a stop by its name, road or
     * five-digit code.
     */
    getAnalystRecords(maxCount = Infinity) {
      const t = now();
      const out = [...busRecords.values()];
      for (const stop of stops ?? []) {
        if (out.length >= maxCount) break;
        out.push(stopRecord(stop, t));
      }
      return out.slice(0, maxCount);
    },
    /** The stops list (loaded on first use), for searches that need it. */
    async loadStops() {
      await ensureStops();
      return stops ?? [];
    },
    /** A stop's record (the same object its card refreshes from), or null. */
    stopRecordFor(code) {
      const stop = stopIndex.get(code);
      return stop ? stopRecord(stop, now()) : null;
    },
    /** The live buses of a service, as records. */
    liveBuses: (service) =>
      [...busRecords.values()].filter((record) => record.service === service),
    /** Whether an item of this layer is a bus (followed when picked). */
    followsOnSelect: (id) => busRecords.has(id),
    followItem,
    /** Let go of the followed bus (the Context card's close). */
    stopTracking: () => stopFollowing(),
    /** QA/test view. */
    getDiagnostics() {
      return {
        stops: stops?.length ?? 0,
        buses: buses.length,
        boards: boards.size,
        models: Boolean(models.city_bus),
        moves,
        routes: routes.states(),
        legs: routes.legCount,
        followed: followedId,
        roads: roads.ready(),
      };
    },
  };
}
