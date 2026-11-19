import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DATAMALL_BASE,
  compactArrivals,
  compactStop,
  createSgBusService,
  groupRoutes,
} from '../../server/providers/sgbus.js';

const stopRow = (code, lat = 1.3, lon = 103.8) => ({
  BusStopCode: code,
  RoadName: 'Victoria St',
  Description: 'Hotel Grand Pacific',
  Latitude: lat,
  Longitude: lon,
});

const arrivalPayload = {
  Services: [
    {
      ServiceNo: '15',
      Operator: 'GAS',
      NextBus: {
        OriginCode: '77009',
        DestinationCode: '77009',
        EstimatedArrival: '2026-11-19T18:35:33+08:00',
        Monitored: 1,
        Latitude: '1.3288',
        Longitude: '103.9054',
        VisitNumber: '1',
        Load: 'SDA',
        Feature: 'WAB',
        Type: 'DD',
      },
      NextBus2: {
        EstimatedArrival: '2026-11-19T18:40:00+08:00',
        Monitored: 0,
        Latitude: '0.0',
        Longitude: '0.0',
        Load: 'SEA',
        Type: 'SD',
      },
      NextBus3: { EstimatedArrival: '' },
    },
    { ServiceNo: '../x', NextBus: {} },
  ],
};

test('stops keep only valid codes and Singapore coordinates', () => {
  assert.deepEqual(compactStop(stopRow('01012')), {
    code: '01012',
    name: 'Hotel Grand Pacific',
    road: 'Victoria St',
    lat: 1.3,
    lon: 103.8,
  });
  assert.equal(compactStop(stopRow('1012')), null);
  assert.equal(compactStop(stopRow('01012', 22.3, 114.1)), null);
});

test('arrivals keep live fixes, load and deck type; unmonitored buses are not live', () => {
  const { services } = compactArrivals('83139', arrivalPayload);
  assert.equal(services.length, 1, 'a bad service number is dropped');
  const [live, guess] = services[0].buses;
  assert.equal(services[0].buses.length, 2, 'an empty slot is dropped');
  assert.deepEqual(
    { live: live.live, lat: live.lat, load: live.load, type: live.type, wab: live.wab },
    { live: true, lat: 1.3288, load: 'SDA', type: 'DD', wab: true },
  );
  assert.equal(guess.live, false);
  assert.equal(guess.lat, null, 'a 0,0 fix is no fix');
});

test('routes group by service and direction in stop order', () => {
  const routes = groupRoutes([
    { ServiceNo: '10', Direction: 1, StopSequence: 2, BusStopCode: '75019' },
    { ServiceNo: '10', Direction: 1, StopSequence: 1, BusStopCode: '75009' },
    { ServiceNo: '10', Direction: 2, StopSequence: 1, BusStopCode: '16009' },
  ]);
  assert.deepEqual(routes.get('10'), [
    { direction: 1, stops: ['75009', '75019'] },
    { direction: 2, stops: ['16009'] },
  ]);
});

function fakeDatamall({ pages = 2 } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), key: options.headers.AccountKey });
    assert.equal(options.redirect, 'manual');
    const path = String(url).slice(DATAMALL_BASE.length);
    if (path.startsWith('BusStops')) {
      const skip = Number(new URL(String(url)).searchParams.get('$skip'));
      const page = skip / 500;
      const value =
        page < pages - 1
          ? Array.from({ length: 500 }, (_, i) =>
              stopRow(String(10000 + page * 500 + i)),
            )
          : [stopRow('99999')];
      return Response.json({ value });
    }
    if (path.startsWith('v3/BusArrival')) return Response.json(arrivalPayload);
    return new Response('?', { status: 404 });
  };
  return { calls, fetchImpl };
}

test('stops page through DataMall once, with the key, and are cached', async () => {
  const { calls, fetchImpl } = fakeDatamall({ pages: 3 });
  const service = createSgBusService({
    env: { LTA_DATAMALL_ACCOUNT_KEY: 'k' },
    fetchImpl,
  });
  const stops = await service.stops();
  assert.equal(stops.length, 1001);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.key === 'k'));
  await service.stops();
  assert.equal(calls.length, 3, 'cached');
});

test('arrivals are cached per stop and share the upstream budget', async () => {
  let clock = 0;
  const { calls, fetchImpl } = fakeDatamall();
  const service = createSgBusService({
    env: { LTA_DATAMALL_ACCOUNT_KEY: 'k' },
    fetchImpl,
    now: () => clock,
    upstreamPerMin: 3,
  });
  const first = await service.arrivals(['83139', '83149', '83139']);
  assert.equal(first.length, 2, 'duplicates asked once');
  assert.equal(calls.length, 2);
  await service.arrivals(['83139']);
  assert.equal(calls.length, 2, 'within 20 s: cached');
  clock += 21_000;
  const later = await service.arrivals(['83139', '83149', '83159']);
  // Budget 3 a minute: one call left, so two stops answer from stale cache
  // or not at all, never past the budget.
  assert.equal(calls.length, 3);
  assert.ok(later.length >= 1);
});

test('without a key nothing is called', async () => {
  const { calls, fetchImpl } = fakeDatamall();
  const service = createSgBusService({ env: {}, fetchImpl });
  await assert.rejects(service.stops(), /no-key/);
  assert.equal(calls.length, 0);
});
