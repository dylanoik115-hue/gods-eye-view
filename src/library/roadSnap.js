/**
 * Put vehicles on roads: drivable roads round the eye, loaded on demand and
 * indexed in a grid, and the nearest road point to a vehicle with the road's
 * course. Live feeds give positions a minute (or 20 s) apart, so a vehicle
 * drawn on its straight glide cuts across blocks and faces nowhere in
 * particular; on the nearest road, facing along it, it reads as traffic.
 * Shared by the live taxi dots and the Singapore bus layer.
 */

/** A vehicle this near a road is put on it, facing along it. */
export const ROAD_SNAP_M = 35;
/** Roads are loaded this far round the eye, again once it moves this far. */
const ROAD_AREA_M = 1500;
const ROAD_REFETCH_M = 600;
/** Road index cell, degrees (~55 m). */
const ROAD_CELL_DEG = 0.0005;
/** Off a two-way road's centre line into its left lane (Singapore keeps left). */
const ROAD_LANE_OFFSET_M = 1.8;
const METRES_PER_DEG = 111_320;
const DEG = Math.PI / 180;

const cellKey = (lat, lon) =>
  `${Math.floor(lat / ROAD_CELL_DEG)},${Math.floor(lon / ROAD_CELL_DEG)}`;
const turn = (deg) => ((deg % 360) + 360) % 360;
const apart = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

/** Index roads' segments by the cells along them. */
export function indexRoads(roads) {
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
      const segment = { lat0, lon0, lat1, lon1, oneway: road.oneway === 1 };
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
  let around = null;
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
        cells = indexRoads(roads || []);
        around = here;
      })
      .catch(() => {
        // Tried again once the eye moves on.
        around = here;
      })
      .finally(() => {
        loading = null;
      });
  }

  /**
   * The nearest road point to a vehicle, with the road's course: along the
   * way it is going (`courseDeg`), or a one-way road's own way; in the left
   * lane of a two-way road. Null off the roads loaded.
   */
  function snap(lat, lon, courseDeg) {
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
          if (d <= ROAD_SNAP_M && (!best || d < best.d))
            best = { d, px, py, vx, vy, oneway: segment.oneway };
        }
      }
    if (!best) return null;
    let roadDeg = turn(Math.atan2(best.vx, best.vy) / DEG);
    if (
      !best.oneway &&
      courseDeg !== null &&
      courseDeg !== undefined &&
      apart(roadDeg, courseDeg) > 90
    )
      roadDeg = turn(roadDeg + 180);
    let { px, py } = best;
    if (!best.oneway && laneOffsetM) {
      // The left of the way it faces: east -cos, north +sin of its course.
      const h = roadDeg * DEG;
      px += -Math.cos(h) * laneOffsetM;
      py += Math.sin(h) * laneOffsetM;
    }
    return {
      lat: lat + py / METRES_PER_DEG,
      lon: lon + px / (METRES_PER_DEG * cos),
      courseDeg: roadDeg,
    };
  }

  return {
    ensure,
    snap,
    clear() {
      cells = null;
      around = null;
    },
    /** Whether roads are loaded (tests). */
    ready: () => cells !== null,
  };
}
