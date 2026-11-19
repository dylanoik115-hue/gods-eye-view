/**
 * Put vehicles on roads: drivable roads round the eye, loaded on demand and
 * indexed in a grid, and the nearest road point to a vehicle with the road's
 * course. Live feeds give positions a minute (or 20 s) apart, so a vehicle
 * drawn on its straight glide cuts across blocks and faces nowhere in
 * particular; on the nearest road, facing along it, it reads as traffic.
 * Shared by the live taxi dots and the Singapore bus layer, which also route
 * vehicles along the roads between fixes (`route`).
 */

import {
  buildRoadGraph,
  metresBetween,
  routeBetween,
  simplifyPath,
} from './roadRoute.js';

/** A vehicle this near a road is put on it, facing along it. */
export const ROAD_SNAP_M = 35;
/** Roads are loaded this far round the eye, again once it moves this far. */
const ROAD_AREA_M = 1500;
const ROAD_REFETCH_M = 600;
/** Road index cell, degrees (~55 m). */
const ROAD_CELL_DEG = 0.0005;
/** A route's ends join roads this near them. */
const ROAD_ROUTE_SNAP_M = 40;
/** A road route is kept only if no longer than this times the straight way… */
const ROUTE_MAX_DETOUR = 2.2;
/** …or the straight way plus this, for short hops round a corner. */
const ROUTE_MIN_SLACK_M = 160;
/** Off a two-way road's centre line into its left lane (Singapore keeps left). */
const ROAD_LANE_OFFSET_M = 1.8;
const METRES_PER_DEG = 111_320;
const DEG = Math.PI / 180;

const cellKey = (lat, lon) =>
  `${Math.floor(lat / ROAD_CELL_DEG)},${Math.floor(lon / ROAD_CELL_DEG)}`;
const turn = (deg) => ((deg % 360) + 360) % 360;
const apart = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

/**
 * Index roads' segments by the cells along them; with `nodeAt` (a road
 * graph's), each segment knows its two graph nodes.
 */
export function indexRoads(roads, nodeAt = null) {
  const cells = new Map();
  const put = (key, segment) => {
    let list = cells.get(key);
    if (!list) cells.set(key, (list = []));
    if (list.at(-1) !== segment) list.push(segment);
  };
  for (const road of roads) {
    const points = road?.coordinates;
    if (!Array.isArray(points)) continue;
    for (let i = 1; i < points.length; i++) {
      const [lon0, lat0] = points[i - 1];
      const [lon1, lat1] = points[i];
      const segment = {
        lat0,
        lon0,
        lat1,
        lon1,
        oneway: road.oneway === 1,
        a: nodeAt?.(lat0, lon0),
        b: nodeAt?.(lat1, lon1),
      };
      const steps = Math.max(
        1,
        Math.ceil(
          Math.max(Math.abs(lat1 - lat0), Math.abs(lon1 - lon0)) /
            ROAD_CELL_DEG,
        ),
      );
      for (let k = 0; k <= steps; k++)
        put(
          cellKey(
            lat0 + ((lat1 - lat0) * k) / steps,
            lon0 + ((lon1 - lon0) * k) / steps,
          ),
          segment,
        );
    }
  }
  return cells;
}

/**
 * @param {{ loadRoads?: ((box: object) => Promise<Array<{coordinates: number[][], oneway?: number}>>) | null,
 *   isActive?: () => boolean, laneOffsetM?: number }} options
 */
export function createRoadSnapper({
  loadRoads = null,
  isActive = () => true,
  laneOffsetM = ROAD_LANE_OFFSET_M,
} = {}) {
  let cells = null;
  let graph = null;
  let around = null;
  let version = 0;
  let loading = null;

  /** Load roads round the eye when it has moved far from the last load. */
  function ensure(eye) {
    if (!loadRoads || loading) return;
    if (around) {
      const dx =
        (eye.lon - around.lon) * METRES_PER_DEG * Math.cos(eye.lat * DEG);
      const dy = (eye.lat - around.lat) * METRES_PER_DEG;
      if (Math.hypot(dx, dy) < ROAD_REFETCH_M) return;
    }
    const half = ROAD_AREA_M / METRES_PER_DEG;
    const halfLon = half / Math.max(0.2, Math.cos(eye.lat * DEG));
    const here = { lat: eye.lat, lon: eye.lon };
    loading = Promise.resolve(
      loadRoads({
        west: eye.lon - halfLon,
        south: eye.lat - half,
        east: eye.lon + halfLon,
        north: eye.lat + half,
      }),
    )
      .then((roads) => {
        if (!isActive()) return;
        graph = buildRoadGraph(roads || []);
        cells = indexRoads(roads || [], graph.nodeAt);
        around = here;
        version++;
      })
      .catch(() => {
        // Tried again once the eye moves on.
        around = here;
      })
      .finally(() => {
        loading = null;
      });
  }

  /** The nearest road segment point within `maxM`, in local metres. */
  function nearest(lat, lon, maxM) {
    if (!cells) return null;
    const row = Math.floor(lat / ROAD_CELL_DEG);
    const col = Math.floor(lon / ROAD_CELL_DEG);
    const cos = Math.cos(lat * DEG);
    let best = null;
    for (let dr = -1; dr <= 1; dr++)
      for (let dc = -1; dc <= 1; dc++) {
        const list = cells.get(`${row + dr},${col + dc}`);
        if (!list) continue;
        for (const segment of list) {
          // Local metres, the vehicle at the origin.
          const ax = (segment.lon0 - lon) * METRES_PER_DEG * cos;
          const ay = (segment.lat0 - lat) * METRES_PER_DEG;
          const vx = (segment.lon1 - segment.lon0) * METRES_PER_DEG * cos;
          const vy = (segment.lat1 - segment.lat0) * METRES_PER_DEG;
          const length2 = vx * vx + vy * vy;
          if (!(length2 > 0)) continue;
          const t = Math.min(1, Math.max(0, -(ax * vx + ay * vy) / length2));
          const px = ax + vx * t;
          const py = ay + vy * t;
          const d = Math.hypot(px, py);
          if (d <= maxM && (!best || d < best.d))
            best = { d, px, py, vx, vy, segment };
        }
      }
    return best;
  }

  /**
   * The nearest road point to a vehicle, with the road's course: along the
   * way it is going (`courseDeg`), or a one-way road's own way; in the left
   * lane of a two-way road. Null off the roads loaded.
   */
  function snap(lat, lon, courseDeg) {
    const best = nearest(lat, lon, ROAD_SNAP_M);
    if (!best) return null;
    const oneway = best.segment.oneway;
    let roadDeg = turn(Math.atan2(best.vx, best.vy) / DEG);
    if (
      !oneway &&
      courseDeg !== null &&
      courseDeg !== undefined &&
      apart(roadDeg, courseDeg) > 90
    )
      roadDeg = turn(roadDeg + 180);
    let { px, py } = best;
    if (!oneway && laneOffsetM) {
      // The left of the way it faces: east -cos, north +sin of its course.
      const h = roadDeg * DEG;
      px += -Math.cos(h) * laneOffsetM;
      py += Math.sin(h) * laneOffsetM;
    }
    const cos = Math.cos(lat * DEG);
    return {
      lat: lat + py / METRES_PER_DEG,
      lon: lon + px / (METRES_PER_DEG * cos),
      courseDeg: roadDeg,
    };
  }

  /** A road point for routing: on the centre line, with its segment's nodes. */
  function roadPoint(lat, lon) {
    const best = nearest(lat, lon, ROAD_ROUTE_SNAP_M);
    if (!best || best.segment.a === undefined || best.segment.b === undefined)
      return null;
    const cos = Math.cos(lat * DEG);
    return {
      lat: lat + best.py / METRES_PER_DEG,
      lon: lon + best.px / (METRES_PER_DEG * cos),
      a: best.segment.a,
      b: best.segment.b,
    };
  }

  /**
   * The way along the roads from one point to another, as a vehicle drives
   * it: the two points joined to their nearest roads, and the shortest road
   * route between, its survey kinks taken out. Null where either point is
   * off the roads loaded, or the roads' way is far longer than the straight
   * one (a wrong road, or a gap in the map).
   * @returns {{ points: Array<{lat: number, lon: number}>, lengthM: number } | null}
   */
  function route(fromLat, fromLon, toLat, toLon) {
    if (!graph) return null;
    const start = roadPoint(fromLat, fromLon);
    const end = roadPoint(toLat, toLon);
    if (!start || !end) return null;
    const straight = metresBetween(fromLat, fromLon, toLat, toLon);
    const maxM = Math.max(straight * ROUTE_MAX_DETOUR, straight + ROUTE_MIN_SLACK_M);
    const found = routeBetween(graph, start, end, { maxM });
    if (!found) return null;
    const points = simplifyPath([
      { lat: fromLat, lon: fromLon },
      ...found.points,
      { lat: toLat, lon: toLon },
    ]);
    let lengthM = 0;
    for (let i = 1; i < points.length; i++)
      lengthM += metresBetween(
        points[i - 1].lat,
        points[i - 1].lon,
        points[i].lat,
        points[i].lon,
      );
    return lengthM <= maxM + ROAD_ROUTE_SNAP_M * 2 ? { points, lengthM } : null;
  }

  return {
    ensure,
    snap,
    route,
    /** Whether a point is inside the area whose roads are loaded. */
    covers(lat, lon) {
      if (!around || !cells) return false;
      return (
        Math.abs(lat - around.lat) * METRES_PER_DEG < ROAD_AREA_M &&
        Math.abs(lon - around.lon) * METRES_PER_DEG * Math.cos(lat * DEG) <
          ROAD_AREA_M
      );
    },
    clear() {
      cells = null;
      graph = null;
      around = null;
    },
    /** Whether roads are loaded (tests). */
    ready: () => cells !== null,
    /** Goes up each time other roads are loaded. */
    version: () => version,
  };
}
