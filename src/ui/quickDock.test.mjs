import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUICK_DOCK_PLACES,
  SIMPLE_FRAME_CAP,
  createQuickDock,
  quickDockCameraFor,
} from './quickDock.js';
import { libraryLayerId } from '../library/manifest.js';

/** A data manager with the given core layers, all off. */
function fakeDataManager(ids) {
  const enabled = new Map(ids.map((id) => [id, false]));
  const listeners = new Set();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    layers: enabled,
    calls: [],
    isEnabled: (id) => enabled.get(id) === true,
    async setEnabled(id, on, options) {
      this.calls.push({ id, on, origin: options?.origin });
      enabled.set(id, on);
      notify();
    },
    register(id) {
      enabled.set(id, true);
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listenerCount: () => listeners.size,
  };
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    map,
  };
}

function setup({
  ids = ['cctv', 'traffic', 'flights'],
  library,
  storage,
  detection = { on: true },
} = {}) {
  const dataManager = fakeDataManager(ids);
  const caps = [];
  const views = [];
  const flights = [];
  const layouts = [];
  const modeClasses = [];
  const dock = createQuickDock({
    dataManager,
    dataLibrary: library ?? null,
    flyTo: (destination, orientation) => {
      flights.push({ destination, orientation });
      return true;
    },
    setHudLayout: (layout) => layouts.push(layout),
    applyModeClass: (mode) => modeClasses.push(mode),
    setFrameCap: (fps) => caps.push(fps),
    isDetectionOn: () => detection.on,
    setDetectionEnabled: (on) => {
      detection.on = on;
    },
    publish: (view) => views.push(view),
    storage: storage ?? memoryStorage(),
  });
  return { dock, dataManager, views, flights, layouts, modeClasses, caps, detection };
}

test('shows only the toggles this build can switch, all off at first', () => {
  const { views } = setup();
  const view = views.at(-1);
  assert.deepEqual(
    view.toggles.map((toggle) => toggle.id),
    ['cameras', 'traffic', 'flights'],
    'no library: taxis hidden; missing layers (rain, vessels) hidden',
  );
  assert.ok(view.toggles.every((toggle) => toggle.on === false));
  assert.equal(view.mode, 'simple', 'Simple is the default');
  assert.ok(Object.isFrozen(view) && Object.isFrozen(view.toggles));
});

test('a toggle switches its layer as a user change and repaints', async () => {
  const { dock, dataManager, views } = setup();
  assert.equal(await dock.controls.toggle('cameras'), true);
  assert.deepEqual(dataManager.calls, [{ id: 'cctv', on: true, origin: 'user' }]);
  assert.equal(views.at(-1).toggles.find((t) => t.id === 'cameras').on, true);
  await dock.controls.toggle('cameras');
  assert.equal(dataManager.isEnabled('cctv'), false);
  assert.equal(await dock.controls.toggle('nope'), false);
});

test('taxis are added through the library first, then toggled as a layer', async () => {
  const added = [];
  let dataManager;
  const library = {
    async add(id) {
      added.push(id);
      dataManager.register(libraryLayerId(id));
      return true;
    },
  };
  const ctx = setup({ library });
  dataManager = ctx.dataManager;
  assert.ok(ctx.views.at(-1).toggles.some((t) => t.id === 'taxis'));
  await ctx.dock.controls.toggle('taxis');
  assert.deepEqual(added, ['sg-taxi-availability']);
  assert.equal(ctx.views.at(-1).toggles.find((t) => t.id === 'taxis').on, true);
  await ctx.dock.controls.toggle('taxis');
  assert.deepEqual(added, ['sg-taxi-availability'], 'added only once');
  assert.equal(dataManager.isEnabled(libraryLayerId('sg-taxi-availability')), false);
});

test('place jumps look north at the place from its range and pitch', () => {
  const { dock, flights } = setup();
  assert.equal(dock.controls.goTo('sentosa'), true);
  const sentosa = QUICK_DOCK_PLACES.find((place) => place.id === 'sentosa');
  const { destination, orientation } = flights[0];
  assert.equal(orientation.heading, 0);
  assert.ok(Math.abs(orientation.pitch - (-40 * Math.PI) / 180) < 1e-9);
  assert.ok(destination.lat < sentosa.lat, 'camera stands south of it');
  assert.ok(Math.abs(destination.height - 4000 * Math.sin((40 * Math.PI) / 180)) < 1e-6);
  assert.equal(dock.controls.goTo('atlantis'), false);
  const island = quickDockCameraFor(QUICK_DOCK_PLACES[0]);
  assert.ok(island.destination.height > 40_000);
});

test('Simple is the default and swaps in the minimal HUD; the choice is remembered', () => {
  const storage = memoryStorage();
  const first = setup({ storage });
  assert.deepEqual(first.layouts, ['minimal'], 'Simple applies on load');
  assert.deepEqual(first.modeClasses, ['simple']);
  assert.equal(first.dock.controls.setMode('pro'), true);
  assert.deepEqual(first.layouts, ['minimal', 'tactical']);
  assert.equal(first.views.at(-1).mode, 'pro');
  assert.equal(first.dock.controls.setMode('loud'), false);

  const second = setup({ storage });
  assert.equal(second.views.at(-1).mode, 'pro', 'Pro remembered');
  assert.deepEqual(second.layouts, [], 'Pro on load leaves the HUD alone');
  second.dock.controls.setMode('simple');
  assert.deepEqual(second.layouts, ['minimal']);
});

test('blocked storage still works for the visit', () => {
  const throwing = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };
  const { dock, views } = setup({ storage: throwing });
  assert.equal(dock.controls.setMode('pro'), true);
  assert.equal(views.at(-1).mode, 'pro');
});

test('destroy stops listening and answering', async () => {
  const { dock, dataManager, views } = setup();
  dock.destroy();
  assert.equal(dataManager.listenerCount(), 0);
  const count = views.length;
  assert.equal(await dock.controls.toggle('cameras'), false);
  assert.equal(dock.controls.goTo('cbd'), false);
  assert.equal(views.length, count);
});

test('Simple is the light mode: capped frames, detection off; Pro restores', () => {
  const ctx = setup();
  assert.deepEqual(ctx.caps, [SIMPLE_FRAME_CAP], 'the default Simple caps on load');
  assert.equal(ctx.detection.on, false);
  assert.equal(ctx.dock.controls.setMode('simple'), true, 'again is a no-op');
  assert.deepEqual(ctx.caps, [SIMPLE_FRAME_CAP]);
  ctx.dock.controls.setMode('pro');
  assert.deepEqual(ctx.caps, [SIMPLE_FRAME_CAP, 0]);
  assert.equal(ctx.detection.on, true, 'it was on, so Pro turns it back on');
});

test('Pro leaves detection off when it was off before Simple', () => {
  const ctx = setup({ detection: { on: false } });
  ctx.dock.controls.setMode('pro');
  assert.equal(ctx.detection.on, false);
});

test('the map switch offers the looks this build has and follows the active stack', async () => {
  let active = 'esri-imagery';
  const listeners = new Set();
  const asked = [];
  const mapStacks = {
    getActiveId: () => active,
    isStackAvailable: (id) => id !== 'photoreal',
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const views = [];
  const dock = createQuickDock({
    dataManager: fakeDataManager(['cctv']),
    flyTo: () => true,
    setHudLayout: () => {},
    mapStacks,
    setMapStack: async (id) => {
      asked.push(id);
      active = id;
      listeners.forEach((listener) => listener());
    },
    publish: (view) => views.push(view),
    storage: memoryStorage({ 'gev.quickDock.mode': 'pro' }),
  });
  assert.deepEqual(
    views.at(-1).maps.map((look) => look.id),
    ['models', 'flat'],
    'no photoreal without its tiles',
  );
  assert.equal(views.at(-1).map, 'flat');
  assert.equal(dock.controls.setMap('models'), true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(asked, ['osm-3d']);
  assert.equal(views.at(-1).map, 'models');
  assert.equal(dock.controls.setMap('photo'), false, 'unavailable look');
  dock.destroy();
  assert.equal(listeners.size, 0);
});
