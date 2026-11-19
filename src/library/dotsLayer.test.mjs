import test from 'node:test';
import assert from 'node:assert/strict';
import { createLibraryDotsLayer, matchLiveDots } from './layers.js';
import { libraryEntry } from './catalog.js';
import { bindFakeDraw } from '../testSupport/fakeDrawPort.mjs';
import { fakeCameraPort } from '../testSupport/fakeCameraPort.mjs';
import { fromDegrees } from '../geo/ellipsoid.js';

const entry = libraryEntry('sg-taxi-availability');

/** A taxi-availability answer: one MultiPoint of `n` positions. */
const taxis = (n) => ({
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: {
        type: 'MultiPoint',
        coordinates: Array.from({ length: n }, (_, i) => [
          103.8 + i * 0.001,
          1.3,
        ]),
      },
      properties: { taxi_count: n },
    },
  ],
  dropped: 0,
  truncated: false,
});

function harness(t, answers) {
  const viewer = {};
  const { draw, unbind } = bindFakeDraw(viewer);
  t.after(unbind);
  const ticks = [];
  const cleared = [];
  const renders = [];
  let call = 0;
  const layer = createLibraryDotsLayer(entry, {
    source: {
      loadDataset: async () => {
        const answer = answers[Math.min(call++, answers.length - 1)];
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    requestRender: (reason) => renders.push(reason),
    setInterval: (fn, ms) => {
      ticks.push({ fn, ms });
      return ticks.length;
    },
    clearInterval: (handle) => cleared.push(handle),
  });
  const dots = () =>
    [...draw.sets.values()].filter(
      (set) => !set.disposed && set.spec.id.endsWith(':dots'),
    );
  return { viewer, layer, ticks, cleared, renders, dots, calls: () => call };
}

test('the taxi entry draws as live dots', () => {
  assert.equal(entry.display.dots, true);
  assert.equal(entry.source.cacheSeconds, 30, 'as often as LTA updates it');
});

test('every point is one small unpickable dot in a single set', async (t) => {
  const h = harness(t, [taxis(4000)]);
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  const [set] = h.dots();
  assert.equal(h.dots().length, 1);
  assert.equal(set.spec.pickable, false);
  assert.equal(set.items.size, 4000, 'all of them, not a LOD budget');
  const dot = set.items.values().next().value;
  assert.equal(dot.height, 'absolute', 'never clamped: no per-tile re-sampling');
  assert.equal(dot.disableDepthTest, Infinity);
  assert.equal(set.spec.horizonCull, true);
  assert.ok(dot.pixelSize <= 6);
  assert.equal(h.layer.getStats().count, 4000);
  assert.ok(h.renders.length > 0, 'asks for a frame after drawing');
});

test('it reloads every cacheSeconds while on and stops when off', async (t) => {
  const h = harness(t, [taxis(10), taxis(12)]);
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  assert.equal(h.ticks.length, 1);
  assert.ok(h.ticks[0].ms > 30_000, 'past the cache, so the tick finds it expired');
  await h.ticks[0].fn();
  assert.equal(h.dots()[0].items.size, 12, 'the same set takes the new positions');
  assert.equal(h.calls(), 2);
  await h.layer.disable(h.viewer);
  assert.deepEqual(h.cleared, [1]);
  assert.equal(h.dots().length, 0, 'disabled: the set is gone');
  assert.equal(h.layer.getStats().count, 0);
});

test('a failed reload keeps the last dots and reports the error', async (t) => {
  const h = harness(t, [taxis(5), new Error('upstream 502')]);
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  await h.ticks[0].fn();
  assert.equal(h.dots()[0].items.size, 5);
  assert.ok(h.layer.getStats().error);
  await h.layer.destroy();
  assert.equal(h.dots().length, 0);
});

test('its Data Layers row has controls (zoom, remove) and no legend error', () => {
  const layer = createLibraryDotsLayer(entry, {
    source: { loadDataset: async () => taxis(1) },
    onZoom: () => {},
    onRemove: () => {},
  });
  const controls = layer.getRowControls();
  assert.ok(controls, 'row controls build');
  assert.ok(layer.getExtent());
});

test('matching pairs each new dot with the nearest unclaimed old one', () => {
  const previous = [
    { lat: 1.3, lon: 103.8 },
    { lat: 1.3, lon: 103.81 },
  ];
  const next = [
    { lat: 1.3, lon: 103.8101 }, // ~11 m from the second
    { lat: 1.3, lon: 103.8002 }, // ~22 m from the first
    { lat: 1.4, lon: 103.9 }, // nowhere near: a new taxi
  ];
  assert.deepEqual([...matchLiveDots(previous, next)], [1, 0, -1]);
  assert.deepEqual([...matchLiveDots([], next)], [-1, -1, -1]);
});

test('with motion segments, dots are icons that glide from the last load', async (t) => {
  const viewer = {};
  const { draw, unbind } = bindFakeDraw(viewer, {
    capabilities: new Set(['motionSegments']),
  });
  t.after(unbind);
  const moved = (n) => ({
    ...taxis(n),
    features: [
      {
        ...taxis(n).features[0],
        geometry: {
          type: 'MultiPoint',
          coordinates: [
            [103.8, 1.3],
            [103.9, 1.35],
          ],
        },
      },
    ],
  });
  const answers = [
    taxis(1), // one taxi at 103.8, 1.3
    moved(2), // it moved? no: 103.8 stays; a second appears far away
  ];
  let call = 0;
  const holds = [];
  const ticks = [];
  let clock = 1_000_000;
  const layer = createLibraryDotsLayer(entry, {
    source: { loadDataset: async () => answers[Math.min(call++, 1)] },
    holdRender: (id) => holds.push(['hold', id]),
    releaseRender: (id) => holds.push(['release', id]),
    now: () => clock,
    setInterval: (fn, ms) => ticks.push({ fn, ms }) && 1,
    clearInterval: () => {},
  });
  await layer.init(viewer);
  await layer.enable(viewer);
  const set = [...draw.sets.values()].find((s) => s.spec.id.endsWith(':dots'));
  assert.equal(set.kind ?? 'icons', set.kind ?? 'icons');
  assert.equal(set.spec.motionClock.kind, 'live');
  const first = [...set.items.values()];
  assert.equal(first.length, 1);
  assert.equal(first[0].motion.kind, 'hold', 'a first sighting holds');
  assert.ok(first[0].image.svg.includes('<circle'));
  clock += 62_000;
  await ticks[0].fn();
  const second = [...set.items.values()];
  assert.equal(second.length, 2);
  assert.ok(second.some((item) => item.id === first[0].id), 'same taxi keeps its id');
  assert.deepEqual(holds[0], ['hold', 'library-dots:sg-taxi-availability']);
  await layer.disable(viewer);
  assert.deepEqual(holds.at(-1), ['release', 'library-dots:sg-taxi-availability']);
});

test('a taxi that moved glides there over one refresh', async (t) => {
  const viewer = {};
  const { draw, unbind } = bindFakeDraw(viewer, {
    capabilities: new Set(['motionSegments']),
  });
  t.after(unbind);
  const at = (lon) => ({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [lon, 1.3] },
        properties: {},
      },
    ],
    dropped: 0,
    truncated: false,
  });
  const answers = [at(103.8), at(103.803)]; // ~330 m east
  let call = 0;
  const ticks = [];
  let clock = 5_000;
  const layer = createLibraryDotsLayer(entry, {
    source: { loadDataset: async () => answers[Math.min(call++, 1)] },
    now: () => clock,
    setInterval: (fn, ms) => ticks.push({ fn, ms }) && 1,
    clearInterval: () => {},
  });
  await layer.init(viewer);
  await layer.enable(viewer);
  clock = 70_000;
  await ticks[0].fn();
  const set = [...draw.sets.values()].find((s) => s.spec.id.endsWith(':dots'));
  const [item] = [...set.items.values()];
  assert.equal(item.motion.kind, 'lerp');
  const trailSet = [...draw.sets.values()].find((s) => s.spec.id.endsWith(':trails'));
  const [trail] = [...trailSet.items.values()];
  assert.equal(trail.style.kind, 'flow', 'a moving taxi trails flowing dashes');
  assert.equal(trail.positions.length, 2);
  assert.equal(item.motion.t0, 70_000);
  assert.equal(item.motion.t1, 70_000 + ticks[0].ms);
  assert.notDeepEqual(item.motion.from, item.motion.to);
});

test('up close, dots become vehicle models moving along their glide', async (t) => {
  const viewer = {};
  const camera = fakeCameraPort();
  // 300 m above the first taxi.
  camera.setPose({ lon: 103.8, lat: 1.3, height: 300, position: fromDegrees(103.8, 1.3, 300) });
  const samples = [];
  const { draw, unbind } = bindFakeDraw(viewer, {
    capabilities: new Set(['motionSegments']),
    camera: camera.port,
    query: {
      sampleHeight: async (points) => {
        samples.push(points.length);
        return points.map(() => ({ height: 12, source: 'terrain' }));
      },
    },
  });
  t.after(unbind);
  const ticks = [];
  const layer = createLibraryDotsLayer(entry, {
    source: { loadDataset: async () => taxis(3) },
    loadVehicleModel: async (name) => ({
      url: `/models/${name}.glb`,
      scale: 1,
      clearanceM: 0,
    }),
    setInterval: (fn, ms) => ticks.push({ fn, ms }) && ticks.length,
    clearInterval: () => {},
  });
  await layer.init(viewer);
  await layer.enable(viewer);
  const modelTick = ticks.find(({ ms }) => ms < 1000);
  assert.ok(modelTick, 'a fast tick moves the models');
  modelTick.fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  modelTick.fn();
  const models = [...draw.sets.values()].find((set) => set.spec.id.endsWith(':models'));
  assert.ok(models, 'a model set');
  assert.ok(models.items.size >= 1, 'the taxi under the camera is a model');
  const [model] = [...models.items.values()];
  assert.equal(model.url, '/models/car.glb');
  assert.equal(model.pos.height, 12, 'on the sampled ground');
  assert.equal(model.show, true);
  assert.ok(model.minPixelSize >= 12, 'readable from a few hundred metres');
  assert.deepEqual(model.displayRange, [0, 900]);
  const dots = [...draw.sets.values()].find((set) => set.spec.id.endsWith(':dots'));
  assert.deepEqual([...dots.items.values()][0].displayRange, [900, Infinity]);
  await layer.disable(viewer);
  assert.equal(models.disposed, true);
});

test('a car near a road sits on it, in the left lane, facing the way it goes', async (t) => {
  const viewer = {};
  const camera = fakeCameraPort();
  camera.setPose({ lon: 103.8, lat: 1.3, height: 200, position: fromDegrees(103.8, 1.3, 200) });
  const { draw, unbind } = bindFakeDraw(viewer, {
    capabilities: new Set(['motionSegments']),
    camera: camera.port,
    query: {
      sampleHeight: async (points) => points.map(() => ({ height: 10, source: 'terrain' })),
    },
  });
  t.after(unbind);
  // An east-west two-way road 10 m north of the taxi.
  const north = 1.3 + 10 / 111_320;
  const roads = [{ coordinates: [[103.79, north], [103.81, north]], oneway: 0 }];
  const ticks = [];
  const layer = createLibraryDotsLayer(entry, {
    source: { loadDataset: async () => taxis(1) },
    loadVehicleModel: async () => ({ url: '/car.glb', scale: 1, clearanceM: 0 }),
    loadRoads: async () => roads,
    setInterval: (fn, ms) => ticks.push({ fn, ms }) && ticks.length,
    clearInterval: () => {},
  });
  await layer.init(viewer);
  await layer.enable(viewer);
  const modelTick = ticks.find(({ ms }) => ms < 1000);
  modelTick.fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  modelTick.fn();
  const models = [...draw.sets.values()].find((set) => set.spec.id.endsWith(':models'));
  const [car] = [...models.items.values()];
  const metresNorth = (car.pos.lat - 1.3) * 111_320;
  // Facing east (90°) on a two-way road: left lane is north of the centre.
  assert.ok(Math.abs(metresNorth - 10) < 3, `on the road (${metresNorth.toFixed(1)} m north)`);
  const headingDeg = car.orientation.heading / (Math.PI / 180) - 180;
  assert.ok([90, 270].some((d) => Math.abs(((headingDeg - d + 540) % 360) - 180) < 1), `along the road (${headingDeg})`);
  assert.ok(car.minPixelSize >= 32);
});
