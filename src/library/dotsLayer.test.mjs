import test from 'node:test';
import assert from 'node:assert/strict';
import { createLibraryDotsLayer } from './layers.js';
import { libraryEntry } from './catalog.js';
import { bindFakeDraw } from '../testSupport/fakeDrawPort.mjs';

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
  assert.equal(entry.source.cacheSeconds, 60);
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
  assert.ok(h.ticks[0].ms > 60_000, 'past the cache, so the tick finds it expired');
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
