import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SG_BUS_LAYER_ID,
  SG_BUS_LOADS,
  busesFromArrivals,
  createSgBusLayer,
  matchBuses,
  minutesUntil,
  stopBoardSvg,
} from './sgBus.js';
import { bindFakeDraw } from '../testSupport/fakeDrawPort.mjs';
import { fakeCameraPort } from '../testSupport/fakeCameraPort.mjs';
import { fromDegrees } from '../geo/ellipsoid.js';

const bus = (over = {}) => ({
  eta: '2026-11-19T18:35:00+08:00',
  live: true,
  lat: 1.3,
  lon: 103.8,
  load: 'SEA',
  type: 'SD',
  wab: true,
  dest: '77009',
  ...over,
});

test('a bus two stops both expect is one bus; timetable guesses are not drawn', () => {
  const buses = busesFromArrivals([
    { code: '1', services: [{ no: '15', buses: [bus(), bus({ live: false, lat: null })] }] },
    { code: '2', services: [{ no: '15', buses: [bus({ lat: 1.3002 })] }] },
    { code: '3', services: [{ no: '10', buses: [bus()] }] },
  ]);
  assert.deepEqual(
    buses.map((b) => b.service),
    ['15', '10'],
    'the second sighting of 15 (22 m away) is the same bus; 10 is another',
  );
});

test('buses match the last poll by service and nearest distance', () => {
  const previous = [
    { service: '15', lat: 1.3, lon: 103.8 },
    { service: '10', lat: 1.3, lon: 103.8 },
  ];
  const next = [
    { service: '10', lat: 1.301, lon: 103.8 }, // ~110 m on
    { service: '15', lat: 1.3, lon: 103.81 }, // ~1.1 km: too far for 20 s
  ];
  assert.deepEqual(matchBuses(previous, next), [1, -1]);
});

test('arrival minutes read like LTA boards', () => {
  const now = Date.parse('2026-11-19T18:30:00+08:00');
  assert.equal(minutesUntil('2026-11-19T18:35:30+08:00', now), '5m');
  assert.equal(minutesUntil('2026-11-19T18:30:20+08:00', now), 'Arr');
  assert.equal(minutesUntil('nonsense', now), null);
});

test('a stop board lists the soonest services and escapes names', () => {
  const now = Date.parse('2026-11-19T18:30:00+08:00');
  const board = stopBoardSvg(
    { code: '83139', name: 'Opp <Bedok> & Stn' },
    {
      services: [
        { no: '2', buses: [bus({ eta: '2026-11-19T18:40:00+08:00' })] },
        { no: '15', buses: [bus({ eta: '2026-11-19T18:32:00+08:00', load: 'LSD' })] },
      ],
    },
    now,
  );
  assert.ok(board.svg.indexOf('>15<') < board.svg.indexOf('>2<'), 'soonest first');
  assert.ok(board.svg.includes('&#60;Bedok&#62; &#38;'), 'escaped');
  assert.ok(board.svg.includes(SG_BUS_LOADS.LSD));
});

function harness(t, arrivals, { stops: stopList = null, routes = {} } = {}) {
  const viewer = { canvas: { clientWidth: 800, clientHeight: 600 } };
  const camera = fakeCameraPort();
  camera.setPose({ lon: 103.8, lat: 1.3, height: 300, position: fromDegrees(103.8, 1.3, 300) });
  const { draw, unbind } = bindFakeDraw(viewer, {
    camera: camera.port,
    query: {
      pickEllipsoid: () => fromDegrees(103.8, 1.3, 0),
      sampleHeightNow: () => 20,
      sampleHeight: async (points) => points.map(() => ({ height: 20, source: 'terrain' })),
    },
  });
  t.after(unbind);
  const asked = [];
  const ticks = [];
  const holds = [];
  let clock = Date.parse('2026-11-19T18:30:00+08:00');
  let poll = 0;
  const layer = createSgBusLayer({
    fetchJson: async (url) => {
      asked.push(url);
      if (url.endsWith('/stops'))
        return {
          stops: stopList ?? [
            { code: '83139', name: 'Opp Bedok Stn', lat: 1.3, lon: 103.8 },
            { code: '99999', name: 'Far away', lat: 1.45, lon: 103.95 },
          ],
        };
      if (url.includes('/route?')) {
        const service = new URL(url, 'http://x').searchParams.get('service');
        return { service, directions: routes[service] ?? [] };
      }
      return { stops: arrivals[Math.min(poll++, arrivals.length - 1)] };
    },
    loadVehicleModel: async (name) => ({ url: `/${name}.glb`, scale: 1 }),
    holdRender: (id) => holds.push(['hold', id]),
    releaseRender: (id) => holds.push(['release', id]),
    now: () => clock,
    setInterval: (fn, ms) => ticks.push({ fn, ms }) && ticks.length,
    clearInterval: () => {},
  });
  const set = (suffix) =>
    [...draw.sets.values()].find((s) => !s.disposed && s.spec.id.endsWith(suffix));
  let followed = null;
  camera.port.follow = (target) => {
    followed = target;
  };
  Object.defineProperty(camera.port, 'followed', { get: () => followed });
  return {
    layer,
    viewer,
    asked,
    ticks,
    holds,
    set,
    advance: (ms) => {
      clock += ms;
    },
  };
}

const services = (...list) => [{ code: '83139', services: list }];

test('live buses: deck shapes, load colours, badges and a stop board', async (t) => {
  const h = harness(t, [
    services(
      { no: '15', buses: [bus({ type: 'DD', load: 'SDA' })] },
      { no: '2', buses: [bus({ type: 'BD', lat: 1.3005, load: 'LSD' })] },
    ),
  ]);
  assert.equal(h.layer.id, SG_BUS_LAYER_ID);
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  assert.ok(h.asked.some((url) => url.includes('arrivals?stops=83139')), 'asks the stop in view');
  assert.ok(!h.asked.some((url) => url.includes('99999')), 'not a stop far away');
  h.ticks.find(({ ms }) => ms < 1000).fn();
  const models = [...h.set(':models').items.values()];
  const dd = models.find((m) => m.url === '/city_bus.glb');
  const bendy = models.find((m) => m.url === '/articulated_bus.glb');
  assert.ok(dd && bendy, 'a double-decker and a bendy bus');
  assert.deepEqual(dd.axisScale, [1, 1.32, 1], 'double deck drawn taller');
  assert.equal(dd.maskColor, SG_BUS_LOADS.SDA);
  assert.equal(dd.tint, SG_BUS_LOADS.SDA, 'the body shows the load too');
  assert.equal(bendy.maskColor, SG_BUS_LOADS.LSD);
  assert.equal(dd.pos.height, 20, 'on the ground');
  assert.equal(h.set(':badges').items.size, 2);
  assert.equal(h.set(':stops').items.size, 1, 'only the stop within 2 km');
  assert.equal(h.set(':boards').items.size, 1, 'a board for the stop with arrivals');
  assert.deepEqual(h.holds[0], ['hold', 'sg-buses']);
  await h.layer.disable(h.viewer);
  assert.equal(h.set(':models'), undefined, 'disposed');
  assert.deepEqual(h.holds.at(-1), ['release', 'sg-buses']);
});

test('a bus keeps its id and glides to its next fix', async (t) => {
  const h = harness(t, [
    services({ no: '15', buses: [bus()] }),
    services({ no: '15', buses: [bus({ lat: 1.3015 })] }),
  ]);
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  const tick = h.ticks.find(({ ms }) => ms < 1000).fn;
  tick();
  const [first] = [...h.set(':models').items.values()];
  h.advance(20_000);
  h.ticks.find(({ ms }) => ms === 20_000).fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  h.advance(10_000); // half way along the new segment
  tick();
  const [later] = [...h.set(':models').items.values()];
  assert.equal(later.id, first.id, 'same bus');
  const metresNorth = (later.pos.lat - 1.3) * 111_320;
  assert.ok(metresNorth > 60 && metresNorth < 110, `half way (${metresNorth.toFixed(0)} m)`);
});

const M = 111_320;
/** An L of three stops: east 400 m, then north 400 m. */
const L_STOPS = [
  { code: '10001', name: 'Start', lat: 1.3, lon: 103.8 },
  { code: '10002', name: 'Corner', lat: 1.3, lon: 103.8 + 400 / M },
  { code: '10003', name: 'Top', lat: 1.3 + 400 / M, lon: 103.8 + 400 / M },
];
const L_ROUTE = { 15: [{ direction: 1, stops: ['10001', '10002', '10003'] }] };
const pollWith = (lat, lon) =>
  [{ code: '10002', services: [{ no: '15', buses: [bus({ lat, lon, dest: '10003' })] }] }];
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a bus keeps to its route round a corner, not across the block', async (t) => {
  const h = harness(
    t,
    [
      pollWith(1.3, 103.8 + 100 / M), // 100 m along the first leg
      pollWith(1.3 + 300 / M, 103.8 + 400 / M), // round the corner, 300 m up
    ],
    { stops: L_STOPS, routes: L_ROUTE },
  );
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  await settle(); // the route arrives
  h.advance(20_000);
  await h.ticks.find(({ ms }) => ms === 20_000).fn();
  await settle();
  assert.equal(h.layer.getDiagnostics().moves.route, 1, 'moved along its route');
  // 600 m along the route in 22.5 s: at 10 s it is ~267 m on, near the corner.
  h.advance(10_000);
  h.ticks.find(({ ms }) => ms < 1000).fn();
  const [badge] = [...h.set(':badges').items.values()];
  const east = (badge.pos.lon - 103.8) * M;
  const north = (badge.pos.lat - 1.3) * M;
  assert.ok(Math.abs(north) < 5 && east > 330 && east < 400, `on the first leg's road (${east.toFixed(0)} m east, ${north.toFixed(0)} m north)`);
});

test('a bus reported behind where it is drawn stands; it never runs backwards', async (t) => {
  const h = harness(
    t,
    [pollWith(1.3, 103.8 + 300 / M), pollWith(1.3, 103.8 + 250 / M)],
    { stops: L_STOPS, routes: L_ROUTE },
  );
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  await settle();
  h.advance(20_000);
  await h.ticks.find(({ ms }) => ms === 20_000).fn();
  await settle();
  assert.equal(h.layer.getDiagnostics().moves.held, 1);
});

test('buses and stops are searchable records; a bus can be followed', async (t) => {
  const h = harness(t, [pollWith(1.3, 103.8 + 100 / M)], {
    stops: L_STOPS,
    routes: L_ROUTE,
  });
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  const records = h.layer.getAnalystRecords();
  const busRecord = records.find((record) => record.key === '15');
  assert.ok(busRecord, 'the bus, found by its service number');
  assert.match(busRecord.name, /15/);
  assert.match(busRecord.name, /Top/, 'named for where it goes');
  assert.equal(busRecord.load, 'Seats available');
  assert.ok(records.some((record) => record.id === '10002' && record.name === 'Corner'), 'every stop by its code');
  assert.equal(h.layer.followsOnSelect(busRecord.id), true);
  assert.equal(h.layer.followsOnSelect('10002'), false, 'a stop is flown to, not followed');
  assert.equal(h.layer.followItem(busRecord.id), true);
  assert.equal(h.layer.getDiagnostics().followed, busRecord.id);
  h.layer.stopTracking();
  assert.equal(h.layer.getDiagnostics().followed, null);
});

test('a bus reported where it is drawn stands, and the layer goes on', async (t) => {
  const h = harness(
    t,
    [pollWith(1.3, 103.8 + 100 / M), pollWith(1.3, 103.8 + 100 / M), pollWith(1.3, 103.8 + 200 / M)],
    { stops: L_STOPS, routes: L_ROUTE },
  );
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  await settle();
  const poll = h.ticks.find(({ ms }) => ms === 20_000).fn;
  const tick = h.ticks.find(({ ms }) => ms < 1000).fn;
  h.advance(20_000);
  await poll();
  await settle();
  tick();
  h.advance(20_000);
  await poll();
  await settle();
  assert.equal(h.layer.getStats().error, null, 'no error from a one-point move');
  assert.equal(h.layer.getDiagnostics().moves.route, 1, 'then it moves on');
  tick();
});

test('a bus missing from a poll keeps its id when it is back', async (t) => {
  const h = harness(
    t,
    [pollWith(1.3, 103.8 + 100 / M), [{ code: '10002', services: [] }], pollWith(1.3, 103.8 + 300 / M)],
    { stops: L_STOPS, routes: L_ROUTE },
  );
  await h.layer.init(h.viewer);
  await h.layer.enable(h.viewer);
  await settle();
  const [first] = h.layer.liveBuses('15');
  const poll = h.ticks.find(({ ms }) => ms === 20_000).fn;
  h.advance(20_000);
  await poll();
  await settle();
  assert.equal(h.layer.liveBuses('15')[0]?.id, first.id, 'kept through the gap');
  h.advance(20_000);
  await poll();
  await settle();
  const [back] = h.layer.liveBuses('15');
  assert.equal(back.id, first.id, 'the same bus, back');
  assert.equal(h.layer.getDiagnostics().moves.route, 1, 'and on along its route');
});
