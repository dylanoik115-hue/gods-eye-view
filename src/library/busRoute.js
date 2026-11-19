/**
 * Bus routes as lines to drive along: a service's stops in order, by
 * direction (LTA BusRoutes), joined stop to stop by the roads between them
 * where the roads are loaded (straight where not yet). A live bus is put on
 * its own service's line, the way its destination says, and moves along it
 * from fix to fix: it keeps to its route instead of turning down whatever
 * road is nearest.
 */

import { metresBetween } from './roadRoute.js';

/** A fix this near its route's line is on it. */
export const ON_ROUTE_M = 80;
/** A route's legs looked at past the last known one, for the next fix. */
const LOOK_AHEAD_LEGS = 8;
/** A failed route lookup is asked for again after this, ms. */
const RETRY_MS = 5 * 60_000;
const METRES_PER_DEG = 111_320;
const DEG = Math.PI / 180;

function measure(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++)
    cum.push(
      cum[i - 1] +
        metresBetween(points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon),
    );
  return { points, cum, total: cum[cum.length - 1] };
}

/** The point a fraction `f` along a measured polyline. */
function pointAt(geometry, f) {
  const { points, cum, total } = geometry;
  if (points.length === 1 || !(total > 0)) return { ...points[0] };
  const s = Math.min(1, Math.max(0, f)) * total;
  let i = 0;
  while (i < cum.length - 2 && cum[i + 1] < s) i++;
  const span = cum[i + 1] - cum[i];
  const u = span > 0 ? (s - cum[i]) / span : 0;
  return {
    lat: points[i].lat + (points[i + 1].lat - points[i].lat) * u,
    lon: points[i].lon + (points[i + 1].lon - points[i].lon) * u,
  };
}

/** The nearest point on a measured polyline: its fraction along and distance. */
function nearestOn(geometry, lat, lon) {
  const { points, cum, total } = geometry;
  const cos = Math.cos(lat * DEG);
  let best = null;
  for (let i = 0; i < points.length - 1; i++) {
    const ax = (points[i].lon - lon) * METRES_PER_DEG * cos;
    const ay = (points[i].lat - lat) * METRES_PER_DEG;
    const vx = (points[i + 1].lon - points[i].lon) * METRES_PER_DEG * cos;
    const vy = (points[i + 1].lat - points[i].lat) * METRES_PER_DEG;
    const length2 = vx * vx + vy * vy;
    const t = length2 > 0 ? Math.min(1, Math.max(0, -(ax * vx + ay * vy) / length2)) : 0;
    const d = Math.hypot(ax + vx * t, ay + vy * t);
    if (!best || d < best.d) {
      const s = cum[i] + (cum[i + 1] - cum[i]) * t;
      best = { d, f: total > 0 ? s / total : 0 };
    }
  }
  return best;
}

/** Whether route position `b` is at or past `a`. */
export const isAhead = (a, b) => b.leg > a.leg || (b.leg === a.leg && b.f >= a.f);

/**
 * @param {object} options
 * @param {(url: string) => Promise<object>} options.fetchJson
 * @param {(code: string) => ({lat: number, lon: number, name?: string}|null)} options.stopAt
 * @param {(lat0: number, lon0: number, lat1: number, lon1: number) => ({points: Array<{lat: number, lon: number}>}|null)} [options.roadRoute]
 * @param {(lat: number, lon: number) => boolean} [options.roadsCover]
 * @param {() => number} [options.roadsVersion] Changes whenever other roads are loaded.
 * @param {() => number} [options.now]
 */
export function createBusRoutes({
  fetchJson,
  stopAt,
  roadRoute = () => null,
  roadsCover = () => false,
  roadsVersion = () => 0,
  now = () => Date.now(),
}) {
  /** Service → `{state, directions, at}`. */
  const services = new Map();
  /** `from>to` stop codes → the leg's geometry, measured. */
  const legs = new Map();

  /** Ask for a service's route once (again a while after a failure). */
  function request(service) {
    const known = services.get(service);
    if (known && (known.state !== 'failed' || now() - known.at < RETRY_MS)) return;
    services.set(service, { state: 'loading', directions: [], at: now() });
    Promise.resolve()
      .then(() => fetchJson(`/api/sg-bus/route?service=${encodeURIComponent(service)}`))
      .then((body) => {
        const directions = (Array.isArray(body?.directions) ? body.directions : [])
          .map((entry) => ({
            direction: Number(entry?.direction) || 1,
            codes: (Array.isArray(entry?.stops) ? entry.stops : []).map(String),
          }))
          .filter((entry) => entry.codes.length >= 2);
        services.set(service, { state: 'ready', directions, at: now() });
      })
      .catch(() => services.set(service, { state: 'failed', directions: [], at: now() }));
  }

  /**
   * A service's line the way a bus heads: the direction ending at its
   * destination (or starting at its origin); the only one when there is
   * one. Null until the route is known, or when the way is unclear.
   */
  function lineFor(service, { dest = null, origin = null } = {}) {
    const known = services.get(service);
    if (!known) request(service);
    if (known?.state !== 'ready') return null;
    const { directions } = known;
    const chosen =
      (dest && directions.find((d) => d.codes[d.codes.length - 1] === dest)) ||
      (origin && directions.find((d) => d.codes[0] === origin)) ||
      (directions.length === 1 ? directions[0] : null);
    return chosen ? { service, direction: chosen.direction, codes: chosen.codes } : null;
  }

  /**
   * Leg `i` of a line (stop i to stop i+1): along the roads between them
   * once those roads are loaded, else straight. Null where a stop is unknown.
   */
  function legGeometry(line, i) {
    const a = stopAt(line.codes[i]);
    const b = stopAt(line.codes[i + 1]);
    if (!a || !b) return null;
    const key = `${line.codes[i]}>${line.codes[i + 1]}`;
    const cached = legs.get(key);
    if (cached?.routed) return cached;
    const covered = roadsCover(a.lat, a.lon) && roadsCover(b.lat, b.lon);
    const version = covered ? roadsVersion() : -1;
    if (cached && cached.version === version) return cached;
    const way = covered ? roadRoute(a.lat, a.lon, b.lat, b.lon) : null;
    const geometry = {
      ...measure(
        way?.points ?? [
          { lat: a.lat, lon: a.lon },
          { lat: b.lat, lon: b.lon },
        ],
      ),
      routed: Boolean(way),
      version,
    };
    legs.set(key, geometry);
    return geometry;
  }

  /**
   * Where on a line a point is: the leg, how far along it (0..1), the point
   * on the line and how far off it. Legs from `fromLeg`, `ahead` of them,
   * are looked at; null when none is within `maxM`.
   */
  function project(line, lat, lon, { fromLeg = 0, ahead = Infinity, maxM = ON_ROUTE_M } = {}) {
    const last = Math.min(line.codes.length - 2, fromLeg + ahead);
    let best = null;
    for (let i = Math.max(0, fromLeg); i <= last; i++) {
      const a = stopAt(line.codes[i]);
      const b = stopAt(line.codes[i + 1]);
      if (!a || !b) continue;
      // Only legs whose ends are near enough could hold the point.
      const reach =
        metresBetween(a.lat, a.lon, b.lat, b.lon) * 1.6 + maxM * 2 + 200;
      if (
        metresBetween(a.lat, a.lon, lat, lon) + metresBetween(b.lat, b.lon, lat, lon) >
        reach
      )
        continue;
      const geometry = legGeometry(line, i);
      if (!geometry) continue;
      const near = nearestOn(geometry, lat, lon);
      if (near && near.d <= maxM && (!best || near.d < best.d - 1))
        best = { leg: i, f: near.f, d: near.d };
    }
    if (!best) return null;
    return { ...best, ...pointAt(legGeometry(line, best.leg), best.f) };
  }

  /** The way along a line from one of its positions to a later one. */
  function pathBetween(line, from, to) {
    const start = legGeometry(line, from.leg);
    if (!start) return [];
    const points = [pointAt(start, from.f)];
    const push = (point) => {
      const last = points[points.length - 1];
      if (metresBetween(last.lat, last.lon, point.lat, point.lon) > 0.5) points.push(point);
    };
    for (let i = from.leg; i <= to.leg; i++) {
      const geometry = legGeometry(line, i);
      if (!geometry) continue;
      const f0 = i === from.leg ? from.f : 0;
      const f1 = i === to.leg ? to.f : 1;
      const { points: vertices, cum, total } = geometry;
      for (let k = 1; k < vertices.length - 1; k++) {
        const f = total > 0 ? cum[k] / total : 0;
        if (f > f0 && f < f1) push(vertices[k]);
      }
      push(pointAt(geometry, f1));
    }
    return points;
  }

  return {
    request,
    lineFor,
    project,
    pathBetween,
    legGeometry,
    /** Legs with geometry worked out (QA). */
    get legCount() {
      return legs.size;
    },
    /** Services by state (QA). */
    states() {
      const counts = {};
      for (const { state } of services.values()) counts[state] = (counts[state] ?? 0) + 1;
      return counts;
    },
  };
}
