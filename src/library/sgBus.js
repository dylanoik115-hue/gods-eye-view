/**
 * Singapore's buses, live, from LTA DataMall through this app's server
 * (`server/providers/sgbus.js`, which holds the key):
 *
 * - Bus stops near the eye, each with a board of its next buses (service and
 *   minutes) up close.
 * - Every bus the stops in view report a live fix for, as a 3D bus: a
 *   single deck, a taller double deck or a bendy bus as LTA reports it,
 *   coloured by how full it is (seats, standing, limited standing), with a
 *   badge of its service number. Buses glide between 20-second updates, on
 *   the nearest road, facing along it.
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
import { registerDynamicCredit } from '../data/dataCredits.js';
import { libraryLayerId } from './manifest.js';
import { createRoadSnapper } from './roadSnap.js';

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
const STILL_M = 8;
const MODEL_TICK_MS = 100;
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

/**
 * Buses from a poll's arrivals: each live fix once (a bus two stops both
 * expect is one bus), with its service, load, deck and destination.
 */
export function busesFromArrivals(stops) {
  const buses = [];
  for (const stop of stops)
    for (const service of stop.services ?? [])
      for (const bus of service.buses ?? []) {
        if (!bus.live) continue;
        const fix = { lat: bus.lat, lon: bus.lon };
        if (
          buses.some(
            (other) =>
              other.service === service.no &&
              metresBetween(other, fix) < SAME_BUS_M,
          )
        )
          continue;
        buses.push({
          service: service.no,
          lat: bus.lat,
          lon: bus.lon,
          load: bus.load,
          type: bus.type,
          wab: bus.wab,
          dest: bus.dest,
        });
      }
  return buses;
}

/**
 * Match this poll's buses to the last poll's: the nearest unclaimed bus of
 * the same service within MATCH_M. Returns each new bus's previous index or -1.
 */
export function matchBuses(previous, next) {
  const pairs = [];
  next.forEach((bus, i) =>
    previous.forEach((other, j) => {
      if (other.service !== bus.service) return;
      const d = metresBetween(other, bus);
      if (d <= MATCH_M) pairs.push([d, i, j]);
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
  const sets = { models: null, badges: null, stops: null, boards: null };
  /** Fleet models by name; undefined until loaded, null where none. */
  const models = {};
  const roads = createRoadSnapper({ loadRoads, isActive: () => enabled });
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

  async function poll() {
    if (!enabled || !viewer || polling) return;
    const seen = views();
    if (!seen || !(seen.eye.height < MAX_EYE_HEIGHT_M)) return;
    polling = true;
    try {
      await ensureStops();
      const radius = Math.min(3_000, Math.max(600, seen.eye.height * 1.5));
      const asked = nearestStops(seen.look, radius, ARRIVAL_STOPS);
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

  /** Take a poll's buses: matched ones glide on from where they were. */
  function update(fresh) {
    const match = matchBuses(buses, fresh);
    const t0 = now();
    const t1 = t0 + SG_BUS_POLL_MS;
    const kept = new Set();
    const next = fresh.map((bus, i) => {
      const before = match[i] === -1 ? null : buses[match[i]];
      if (before) kept.add(before);
      const from = before ? placeOf(before, t0) : bus;
      return {
        ...bus,
        id: before?.id ?? `b${nextBusId++}`,
        courseDeg: before?.courseDeg ?? null,
        segment: {
          fromLat: from.lat,
          fromLon: from.lon,
          toLat: bus.lat,
          toLon: bus.lon,
          t0,
          t1,
        },
        fromH: before?.toH ?? undefined,
        toH: undefined,
      };
    });
    // A bus the stops asked no longer expect may still be in view: it holds
    // where it was for a poll, then goes.
    for (const bus of buses)
      if (!kept.has(bus) && !bus.stale)
        next.push({ ...bus, stale: true, segment: { ...bus.segment, t1: t0 } });
    buses = next;
    if (buses.length) holdRender(holdId);
    else releaseRender(holdId);
  }

  /** Where a bus is at `t` along its segment, with the way it moves. */
  function placeOf(bus, t) {
    const s = bus.segment;
    const span = s.t1 - s.t0;
    const f = span > 0 ? Math.min(1, Math.max(0, (t - s.t0) / span)) : 1;
    const lat = s.fromLat + (s.toLat - s.fromLat) * f;
    const lon = s.fromLon + (s.toLon - s.fromLon) * f;
    const east = (s.toLon - s.fromLon) * Math.cos(lat * DEG);
    const north = s.toLat - s.fromLat;
    const moved = Math.hypot(east, north) * METRES_PER_DEG;
    const courseDeg =
      moved >= STILL_M ? (Math.atan2(east, north) / DEG + 360) % 360 : null;
    return { lat, lon, f, courseDeg };
  }

  function sampleGround(near) {
    const query = findQuery(viewer);
    if (!query?.sampleHeight) return;
    const wanted = near.filter((bus) => bus.toH === undefined && !bus.sampling);
    if (!wanted.length) return;
    for (const bus of wanted) bus.sampling = true;
    const points = wanted.flatMap((bus) => [
      { lon: bus.segment.fromLon, lat: bus.segment.fromLat },
      { lon: bus.segment.toLon, lat: bus.segment.toLat },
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
      const onRoad = roads.snap(place.lat, place.lon, place.courseDeg ?? bus.courseDeg);
      if (onRoad) {
        place.lat = onRoad.lat;
        place.lon = onRoad.lon;
      }
      bus.courseDeg = onRoad?.courseDeg ?? place.courseDeg ?? bus.courseDeg ?? 0;
      const d = Math.hypot(metresBetween(place, eye), eye.height);
      if (d < BADGE_RANGE_M) placed.push({ bus, place, d });
    }
    placed.sort((a, b) => a.d - b.d);
    const near = placed.filter(({ d }) => d < MODEL_RANGE_M).slice(0, MAX_MODELS);
    sampleGround(near.map(({ bus }) => bus));
    const draw = drawOf(viewer);
    const groundOf = ({ bus, place }) =>
      bus.toH === undefined
        ? (bus.groundNow ??= groundNow(place))
        : bus.fromH + (bus.toH - bus.fromH) * place.f;
    if (models.city_bus) {
      sets.models ??= draw.models({ id: 'sg-buses:models', pickable: false });
      sets.models.set(
        near
          .map((entry) => {
            const { bus, place } = entry;
            const ground = groundOf(entry);
            if (ground === null) return null;
            const model =
              (bus.type === 'BD' && models.articulated_bus) || models.city_bus;
            return {
              id: bus.id,
              url: model.url,
              ...(model.gltf ? { gltf: model.gltf } : {}),
              pos: { lon: place.lon, lat: place.lat, height: ground },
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
            };
          })
          .filter(Boolean),
      );
    }
    sets.badges ??= draw.icons({
      id: 'sg-buses:badges',
      pickable: false,
      horizonCull: true,
      blend: 'translucent',
    });
    sets.badges.set(
      placed.map((entry) => {
        const { bus, place } = entry;
        const ground = groundOf(entry) ?? 20;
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
        };
      }),
    );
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
      pickable: false,
      horizonCull: true,
    });
    sets.boards ??= draw.icons({
      id: 'sg-buses:boards',
      pickable: false,
      horizonCull: true,
      blend: 'translucent',
    });
    const t = now();
    const placed = near
      .map((stop) => ({ stop, ground: height(stop) }))
      .filter(({ ground }) => ground !== null);
    sets.stops.set(
      placed.map(({ stop, ground }) => ({
        id: stop.code,
        pos: { lon: stop.lon, lat: stop.lat, height: ground + 2.5 },
        height: 'absolute',
        image: STOP_IMAGE,
        size: [14, 14],
        displayRange: [0, STOP_RANGE_M],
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
          };
        }),
    );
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
      tickTimer = every(tick, MODEL_TICK_MS);
      // A new view asks for its own stops once the camera settles.
      removeMoveEnd =
        findCamera(viewer)?.on?.('moveEnd', () => {
          clearTimeout(moveTimer);
          moveTimer = setTimeout(() => void poll(), 1200);
        }) ?? null;
      await poll();
    },
    async disable() {
      enabled = false;
      stop();
      disposeSets();
      buses = [];
      boards.clear();
      roads.clear();
      releaseRender(holdId);
      render();
    },
    async destroy() {
      enabled = false;
      stop();
      disposeSets();
      buses = [];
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
    /** QA/test view. */
    getDiagnostics() {
      return {
        stops: stops?.length ?? 0,
        buses: buses.length,
        boards: boards.size,
        models: Boolean(models.city_bus),
      };
    },
  };
}
