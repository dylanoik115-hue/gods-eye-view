/**
 * Routes on drivable roads: a graph built from road lines (vertices shared
 * where roads meet), and the shortest way along it between two road points.
 * Live vehicle feeds give a fix every 20–30 s; drawn on a straight line
 * between fixes a car cuts through blocks, drawn along the roads between
 * them it drives like a tracked vehicle.
 */

const METRES_PER_DEG = 111_320;
const DEG = Math.PI / 180;
/** Road vertices this close (degrees, ~1.1 m) are one junction node. */
const NODE_DEG = 1e-5;
/** Travel against a one-way road's way costs this many times its length. */
const WRONG_WAY_COST = 2.5;
/** A* gives up past this many settled nodes (a route is never found far). */
const MAX_SETTLED = 6_000;

const nodeKey = (lat, lon) =>
  `${Math.round(lat / NODE_DEG)},${Math.round(lon / NODE_DEG)}`;

/** Metres between two points, flat-earth (fine across a few kilometres). */
export function metresBetween(lat0, lon0, lat1, lon1) {
  const cos = Math.cos(((lat0 + lat1) / 2) * DEG);
  return Math.hypot(
    (lat1 - lat0) * METRES_PER_DEG,
    (lon1 - lon0) * METRES_PER_DEG * cos,
  );
}

/**
 * A routable graph of roads: nodes at vertices (merged where roads share
 * one), edges along each road both ways, the way against a one-way road
 * dearer (feeds' one-way tags are not always right, and a route that exists
 * beats none).
 * @param {Array<{coordinates: number[][], oneway?: number}>} roads
 */
export function buildRoadGraph(roads) {
  const index = new Map();
  const lat = [];
  const lon = [];
  /** Per node: flat [to, cost, length, to, cost, length, ...]. */
  const edges = [];
  const node = (la, lo) => {
    const key = nodeKey(la, lo);
    let id = index.get(key);
    if (id === undefined) {
      id = lat.length;
      index.set(key, id);
      lat.push(la);
      lon.push(lo);
      edges.push([]);
    }
    return id;
  };
  for (const road of roads) {
    const points = road?.coordinates;
    if (!Array.isArray(points) || points.length < 2) continue;
    const way = road.oneway === 1 ? 1 : road.oneway === -1 ? -1 : 0;
    let previous = node(points[0][1], points[0][0]);
    for (let i = 1; i < points.length; i++) {
      const current = node(points[i][1], points[i][0]);
      if (current === previous) continue;
      const length = metresBetween(
        lat[previous],
        lon[previous],
        lat[current],
        lon[current],
      );
      edges[previous].push(current, way === -1 ? length * WRONG_WAY_COST : length, length);
      edges[current].push(previous, way === 1 ? length * WRONG_WAY_COST : length, length);
      previous = current;
    }
  }
  return {
    lat,
    lon,
    edges,
    size: lat.length,
    /** The node at a road vertex, if one is there. */
    nodeAt: (la, lo) => index.get(nodeKey(la, lo)),
  };
}

/** A binary min-heap of [priority, node]. */
function createHeap() {
  const items = [];
  return {
    get size() {
      return items.length;
    },
    push(priority, value) {
      items.push([priority, value]);
      let i = items.length - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (items[parent][0] <= items[i][0]) break;
        [items[parent], items[i]] = [items[i], items[parent]];
        i = parent;
      }
    },
    pop() {
      const top = items[0];
      const last = items.pop();
      if (items.length) {
        items[0] = last;
        let i = 0;
        for (;;) {
          const l = i * 2 + 1;
          const r = l + 1;
          let smallest = i;
          if (l < items.length && items[l][0] < items[smallest][0]) smallest = l;
          if (r < items.length && items[r][0] < items[smallest][0]) smallest = r;
          if (smallest === i) break;
          [items[smallest], items[i]] = [items[i], items[smallest]];
          i = smallest;
        }
      }
      return top;
    },
  };
}

/**
 * The cheapest way on the graph from a point on one road segment to a point
 * on another: `start` and `end` are road points with the segment they lie
 * on (`a`, `b`: node ids). Null when there is none within `maxM` metres of
 * road (or the search grows too large).
 * @returns {{ points: Array<{lat: number, lon: number}>, lengthM: number } | null}
 */
export function routeBetween(graph, start, end, { maxM = 2_000 } = {}) {
  const { lat, lon, edges } = graph;
  // Start and end on the same segment: straight along it.
  if (
    (start.a === end.a && start.b === end.b) ||
    (start.a === end.b && start.b === end.a)
  ) {
    const lengthM = metresBetween(start.lat, start.lon, end.lat, end.lon);
    return lengthM <= maxM
      ? {
          points: [
            { lat: start.lat, lon: start.lon },
            { lat: end.lat, lon: end.lon },
          ],
          lengthM,
        }
      : null;
  }
  const h = (n) => metresBetween(lat[n], lon[n], end.lat, end.lon);
  // Where each node is first reached: cost, length so far, and from where.
  const cost = new Map();
  const length = new Map();
  const from = new Map();
  const heap = createHeap();
  for (const n of [start.a, start.b]) {
    const d = metresBetween(start.lat, start.lon, lat[n], lon[n]);
    if (!cost.has(n) || d < cost.get(n)) {
      cost.set(n, d);
      length.set(n, d);
      from.set(n, -1);
      heap.push(d + h(n), n);
    }
  }
  const endTail = new Map([
    [end.a, metresBetween(lat[end.a], lon[end.a], end.lat, end.lon)],
    [end.b, metresBetween(lat[end.b], lon[end.b], end.lat, end.lon)],
  ]);
  let best = null;
  let bestCost = Infinity;
  const settled = new Set();
  while (heap.size) {
    const [priority, n] = heap.pop();
    if (priority >= bestCost) break;
    if (settled.has(n)) continue;
    settled.add(n);
    if (settled.size > MAX_SETTLED) return null;
    const g = cost.get(n);
    const tail = endTail.get(n);
    if (tail !== undefined && g + tail < bestCost) {
      bestCost = g + tail;
      best = n;
    }
    if (length.get(n) > maxM) continue;
    const list = edges[n];
    for (let i = 0; i < list.length; i += 3) {
      const m = list[i];
      const next = g + list[i + 1];
      if (next < (cost.get(m) ?? Infinity)) {
        cost.set(m, next);
        length.set(m, length.get(n) + list[i + 2]);
        from.set(m, n);
        heap.push(next + h(m), m);
      }
    }
  }
  if (best === null) return null;
  const nodes = [];
  for (let n = best; n !== -1; n = from.get(n)) nodes.push(n);
  nodes.reverse();
  const points = [
    { lat: start.lat, lon: start.lon },
    ...nodes.map((n) => ({ lat: lat[n], lon: lon[n] })),
    { lat: end.lat, lon: end.lon },
  ];
  const lengthM = pathLength(points);
  return lengthM <= maxM ? { points, lengthM } : null;
}

/** Metres along a path. */
export function pathLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++)
    total += metresBetween(
      points[i - 1].lat,
      points[i - 1].lon,
      points[i].lat,
      points[i].lon,
    );
  return total;
}

/**
 * A path with its kinks under `toleranceM` taken out (Douglas–Peucker), so a
 * vehicle on it turns where the road turns, not at every survey vertex.
 */
export function simplifyPath(points, toleranceM = 2.5) {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const cos = Math.cos(points[0].lat * DEG);
  const x = (p) => p.lon * METRES_PER_DEG * cos;
  const y = (p) => p.lat * METRES_PER_DEG;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    const ax = x(points[first]);
    const ay = y(points[first]);
    const vx = x(points[last]) - ax;
    const vy = y(points[last]) - ay;
    const length2 = vx * vx + vy * vy;
    let worst = -1;
    let worstD = toleranceM;
    for (let i = first + 1; i < last; i++) {
      const px = x(points[i]) - ax;
      const py = y(points[i]) - ay;
      const t = length2 > 0 ? Math.min(1, Math.max(0, (px * vx + py * vy) / length2)) : 0;
      const d = Math.hypot(px - vx * t, py - vy * t);
      if (d > worstD) {
        worstD = d;
        worst = i;
      }
    }
    if (worst !== -1) {
      keep[worst] = 1;
      stack.push([first, worst], [worst, last]);
    }
  }
  return points.filter((_, i) => keep[i]);
}
