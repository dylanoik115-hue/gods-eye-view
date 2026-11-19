/**
 * Tracks for live vehicle feeds that carry no ids: each snapshot's positions
 * joined to the vehicles of the last, so a vehicle keeps one id, moves from
 * where it was drawn to its new fix over the time until the next snapshot,
 * and fades out rather than vanishing when the feed loses it.
 *
 * Singapore's taxi feed (measured 19 Nov 2026): a snapshot every 30 s of
 * ~4,500 available taxis; per snapshot ~58% at the same spot, ~35% moved
 * (most under 150 m, a few up to ~800 m on expressways), and ~200–400 gone
 * (hired) and as many new (free again). Joining a gone taxi to a new one
 * nearby is what made dots jump: so each vehicle is looked for where its
 * last move says it is now, a vehicle that stood is not looked for far, and
 * one the feed loses is kept a snapshot (it may be back) before it goes.
 */

const METRES_PER_DEG = 111_320;
const DEG = Math.PI / 180;

/** Fastest a moving vehicle is taken to go between fixes, m/s (~97 km/h). */
const MOVING_MAX_MPS = 27;
/** Fastest a vehicle that stood is taken to have gone, m/s (~54 km/h). */
const STANDING_MAX_MPS = 15;
/** A vehicle this fast between its last two fixes was moving, m/s. */
const MOVING_MPS = 1;
/** Snapshot gaps are taken as this long at least / most, for the gates. */
const GAP_MIN_S = 20;
const GAP_MAX_S = 75;
/** A vehicle the last snapshot lost costs this much more to join, metres. */
const LOST_PENALTY_M = 60;
/** Candidates kept per new position, cheapest first. */
const CANDIDATES = 4;
/** A vehicle drawn this far from its new fix moves there, else it stands. */
export const LIVE_STILL_M = 12;

const metres = (lat0, lon0, lat1, lon1) =>
  Math.hypot(
    (lat1 - lat0) * METRES_PER_DEG,
    (lon1 - lon0) * METRES_PER_DEG * Math.cos(((lat0 + lat1) / 2) * DEG),
  );

/**
 * Join a snapshot's positions to tracks: for each position, the index of the
 * track it most likely is, or -1. A track is looked for where its last move
 * says it is by the snapshot's time (`predicted`) as well as at its last fix,
 * within how far it could have gone (`gateM`); pairs are claimed cheapest
 * first, each track once. A grid keeps it near-linear for thousands.
 * @param {Array<{lat: number, lon: number, predLat?: number, predLon?: number, gateM: number, lost?: boolean}>} tracks
 * @param {Array<{lat: number, lon: number}>} positions
 * @returns {Int32Array}
 */
export function matchLiveTracks(tracks, positions) {
  const result = new Int32Array(positions.length).fill(-1);
  if (!tracks.length || !positions.length) return result;
  let widest = 0;
  for (const track of tracks) widest = Math.max(widest, track.gateM);
  const cell = Math.max(widest, 1) / METRES_PER_DEG;
  const grid = new Map();
  tracks.forEach((track, index) => {
    const k = `${Math.floor(track.lat / cell)},${Math.floor(track.lon / cell)}`;
    let bucket = grid.get(k);
    if (!bucket) grid.set(k, (bucket = []));
    bucket.push(index);
  });
  const pairs = [];
  positions.forEach((point, index) => {
    const row = Math.floor(point.lat / cell);
    const col = Math.floor(point.lon / cell);
    const best = [];
    for (let dr = -1; dr <= 1; dr++)
      for (let dc = -1; dc <= 1; dc++) {
        const bucket = grid.get(`${row + dr},${col + dc}`);
        if (!bucket) continue;
        for (const j of bucket) {
          const track = tracks[j];
          const fromFix = metres(track.lat, track.lon, point.lat, point.lon);
          if (fromFix > track.gateM) continue;
          const fromPrediction =
            track.predLat === undefined
              ? fromFix
              : metres(track.predLat, track.predLon, point.lat, point.lon);
          const cost =
            Math.min(fromFix, fromPrediction) + (track.lost ? LOST_PENALTY_M : 0);
          if (best.length < CANDIDATES) best.push([cost, j]);
          else if (cost < best[best.length - 1][0]) best[best.length - 1] = [cost, j];
          else continue;
          best.sort((a, b) => a[0] - b[0]);
        }
      }
    for (const [cost, j] of best) pairs.push([cost, index, j]);
  });
  pairs.sort((a, b) => a[0] - b[0]);
  const taken = new Uint8Array(tracks.length);
  for (const [, i, j] of pairs) {
    if (result[i] !== -1 || taken[j]) continue;
    result[i] = j;
    taken[j] = 1;
  }
  return result;
}

/** A path's cumulative lengths, for placing along it. */
function measured(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++)
    cum.push(
      cum[i - 1] +
        metres(points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon),
    );
  return { points, cum, total: cum[cum.length - 1] };
}

/** Degrees clockwise from north, from one point to another; null if none. */
function bearing(lat0, lon0, lat1, lon1) {
  const east = (lon1 - lon0) * Math.cos(((lat0 + lat1) / 2) * DEG);
  const north = lat1 - lat0;
  if (Math.abs(east) + Math.abs(north) < 1e-9) return null;
  return (Math.atan2(east, north) / DEG + 360) % 360;
}

/** How far along its segment a vehicle is at `t`, 0..1. */
function progress(seg, t) {
  const span = seg.t1 - seg.t0;
  return span > 0 ? Math.min(1, Math.max(0, (t - seg.t0) / span)) : 1;
}

/** The leg of a routed segment a vehicle is on at `t` (index into points). */
export function legIndex(seg, t) {
  const { cum, total } = seg.path;
  const s = progress(seg, t) * total;
  let i = 0;
  while (i < cum.length - 2 && cum[i + 1] <= s) i++;
  return i;
}

/** A routed segment's leg `i`: its ends and when the vehicle is at each. */
export function legOf(seg, i) {
  const { points, cum, total } = seg.path;
  const span = seg.t1 - seg.t0;
  return {
    from: points[i],
    to: points[i + 1],
    t0: seg.t0 + (total > 0 ? (cum[i] / total) * span : 0),
    t1: seg.t0 + (total > 0 ? (cum[i + 1] / total) * span : span),
  };
}

/**
 * Where a segment's vehicle is at `t`: along its road route when it has one,
 * else straight from its start to its fix; with its course (null standing)
 * and how far along it is.
 * @returns {{lat: number, lon: number, f: number, courseDeg: number|null}}
 */
export function placeOn(seg, t) {
  const f = progress(seg, t);
  if (seg.path?.points?.length >= 2) {
    const { points, cum, total } = seg.path;
    const s = f * total;
    const i = legIndex(seg, t);
    const a = points[i];
    const b = points[i + 1];
    const legLength = cum[i + 1] - cum[i];
    const u = legLength > 0 ? Math.min(1, Math.max(0, (s - cum[i]) / legLength)) : 1;
    return {
      lat: a.lat + (b.lat - a.lat) * u,
      lon: a.lon + (b.lon - a.lon) * u,
      f,
      courseDeg: bearing(a.lat, a.lon, b.lat, b.lon),
    };
  }
  return {
    lat: seg.fromLat + (seg.toLat - seg.fromLat) * f,
    lon: seg.fromLon + (seg.toLon - seg.fromLon) * f,
    f,
    courseDeg: bearing(seg.fromLat, seg.fromLon, seg.toLat, seg.toLon),
  };
}

/**
 * Put a segment on a road route (points from its start to its fix). A route
 * of one point (or none) is no route: the segment stays straight.
 */
export function routeSegment(seg, points) {
  seg.path = Array.isArray(points) && points.length >= 2 ? measured(points) : null;
  return seg;
}

/**
 * A set of live tracks fed one snapshot at a time.
 * @param {{ now?: () => number }} [options]
 */
export function createLiveTracker({ now = () => Date.now() } = {}) {
  /** id → track, in the order of the last snapshot. */
  let tracks = new Map();
  let nextId = 0;
  let last = { appeared: 0, lost: 0, dropped: 0, moving: 0, still: 0 };

  /**
   * Take a snapshot: `positions` as of `snapshotMs` (the feed's own time),
   * each vehicle moving from where it is drawn now to its new fix by
   * `arriveBy`. Returns the tracks, new and kept.
   */
  function apply(positions, snapshotMs, arriveBy) {
    const t = now();
    const list = [...tracks.values()];
    const candidates = list.map((track) => {
      const gapS = Math.min(
        GAP_MAX_S,
        Math.max(GAP_MIN_S, (snapshotMs - track.fixT) / 1000),
      );
      const speed = Math.hypot(
        track.vLat * METRES_PER_DEG,
        track.vLon * METRES_PER_DEG * Math.cos(track.fixLat * DEG),
      ) * 1000;
      const dt = snapshotMs - track.fixT;
      return {
        lat: track.fixLat,
        lon: track.fixLon,
        predLat: track.fixLat + track.vLat * dt,
        predLon: track.fixLon + track.vLon * dt,
        // Only a vehicle seen to stand is looked for near; one first seen
        // may be on its way anywhere.
        gateM:
          (track.state !== 'new' && speed < MOVING_MPS
            ? STANDING_MAX_MPS
            : MOVING_MAX_MPS) * gapS,
        lost: track.missed > 0,
      };
    });
    const match = matchLiveTracks(candidates, positions);
    const next = new Map();
    const claimed = new Uint8Array(list.length);
    let appeared = 0;
    let moving = 0;
    let still = 0;
    positions.forEach((position, index) => {
      const j = match[index];
      if (j === -1) {
        const id = `d${nextId++}`;
        next.set(id, {
          id,
          state: 'new',
          fixLat: position.lat,
          fixLon: position.lon,
          fixT: snapshotMs,
          vLat: 0,
          vLon: 0,
          missed: 0,
          seg: holdAt(position.lat, position.lon, t),
        });
        appeared++;
        return;
      }
      claimed[j] = 1;
      const track = list[j];
      const drawn = placeOn(track.seg, t);
      const dt = snapshotMs - track.fixT;
      const away = metres(drawn.lat, drawn.lon, position.lat, position.lon);
      const going = away >= LIVE_STILL_M;
      if (going) moving++;
      else still++;
      next.set(track.id, {
        id: track.id,
        state: going ? 'moving' : 'still',
        fixLat: position.lat,
        fixLon: position.lon,
        fixT: snapshotMs,
        vLat: dt > 0 ? (position.lat - track.fixLat) / dt : 0,
        vLon: dt > 0 ? (position.lon - track.fixLon) / dt : 0,
        missed: 0,
        seg: going
          ? {
              fromLat: drawn.lat,
              fromLon: drawn.lon,
              toLat: position.lat,
              toLon: position.lon,
              t0: t,
              t1: Math.max(arriveBy, t + 1),
              path: null,
            }
          : holdAt(position.lat, position.lon, t),
        lastCourseDeg: track.lastCourseDeg,
      });
    });
    let lost = 0;
    let dropped = 0;
    list.forEach((track, j) => {
      if (claimed[j]) return;
      // Lost once: kept (it may be back), finishing its move; twice: gone.
      if (track.missed > 0) {
        dropped++;
        return;
      }
      lost++;
      next.set(track.id, { ...track, state: 'lost', missed: 1 });
    });
    tracks = next;
    last = { appeared, lost, dropped, moving, still };
    return tracks;
  }

  return {
    apply,
    get tracks() {
      return tracks;
    },
    /** What the last snapshot did (QA). */
    get last() {
      return last;
    },
    clear() {
      tracks = new Map();
    },
  };
}

/** A segment that stands at one point. */
function holdAt(lat, lon, t) {
  return {
    fromLat: lat,
    fromLon: lon,
    toLat: lat,
    toLon: lon,
    t0: t,
    t1: t,
    path: null,
  };
}
