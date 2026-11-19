import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransitSearch, inSingapore, parseTransitQuery, stopsNearest } from './sgTransitSearch.js';

test('lines are read the way people ask', () => {
  const cases = {
    '238801': { kind: 'postcode', postcode: '238801' },
    'Singapore 238801': { kind: 'postcode', postcode: '238801' },
    '83139': { kind: 'stop', code: '83139' },
    'bus stop 83139': { kind: 'stop', code: '83139' },
    'bus 190': { kind: 'service', service: '190' },
    'track bus 961M': { kind: 'service', service: '961M' },
    'where is bus 14?': { kind: 'service', service: '14' },
    '190 bus': { kind: 'service', service: '190' },
    'track 190': { kind: 'service', service: '190' },
    'bus stops near Bedok MRT': { kind: 'near', place: 'bedok mrt' },
    'nearest bus stop to ION Orchard': { kind: 'near', place: 'ion orchard' },
    'find the closest stop to 238801': { kind: 'near', place: '238801' },
    'stops near me': { kind: 'near', place: null },
    'nearest bus stop': { kind: 'near', place: null },
    'tampines mall bus stops': { kind: 'near', place: 'tampines mall' },
  };
  for (const [line, want] of Object.entries(cases))
    assert.deepEqual(parseTransitQuery(line), want, line);
  assert.equal(parseTransitQuery('flights near tokyo'), null);
  assert.equal(parseTransitQuery('1234567'), null, 'not a postcode');
});

const STOPS = [
  { code: '09022', name: 'Orchard Stn/Lucky Plaza', road: 'Orchard Rd', lat: 1.3044, lon: 103.8339 },
  { code: '09038', name: 'Opp Ion Orchard', road: 'Orchard Rd', lat: 1.3036, lon: 103.8318 },
  { code: '83139', name: 'Opp Bedok Stn', road: 'New Upp Changi Rd', lat: 1.3241, lon: 103.9292 },
];

const oneMap = (results) => async () => ({
  ok: true,
  json: async () => ({ results }),
});

test('"stops near ion orchard": the place from OneMap, its nearest stops first', async () => {
  const search = createTransitSearch({
    layerId: 'lib-sg-buses',
    layerName: 'Buses',
    loadStops: async () => STOPS,
    fetchImpl: oneMap([
      { SEARCHVAL: 'ION ORCHARD', BUILDING: 'ION ORCHARD', BLK_NO: '2', ROAD_NAME: 'ORCHARD TURN', POSTAL: '238801', LATITUDE: '1.30398', LONGITUDE: '103.83203' },
    ]),
  });
  const found = await search.search('bus stops near ion orchard');
  assert.equal(found.places[0].name, 'Ion Orchard');
  assert.equal(found.places[0].detail, '2 Orchard Turn, Singapore 238801');
  assert.equal(found.entities[0].identity.id, '09038', 'the nearest stop first');
  assert.match(found.entities[0].title, /Opp Ion Orchard \(09038\) · \d+ m/);
  assert.equal(found.entities.length, 3);
  assert.equal(found.entities[0].identity.enableLayer, true);
});

test('a postcode is found, with the stops round it', async () => {
  let asked = null;
  const search = createTransitSearch({
    layerId: 'lib-sg-buses',
    layerName: 'Buses',
    loadStops: async () => STOPS,
    fetchImpl: async (url) => {
      asked = String(url);
      return oneMap([{ SEARCHVAL: 'ION ORCHARD', BUILDING: 'ION ORCHARD', POSTAL: '238801', LATITUDE: '1.30398', LONGITUDE: '103.83203' }])();
    },
  });
  const found = await search.search('238801');
  assert.ok(asked.includes('searchVal=238801'));
  assert.equal(found.places.length, 1);
  assert.equal(found.entities[0].identity.id, '09038');
});

test('a stop code, a bus, and stops near the view need no lookup', async () => {
  const search = createTransitSearch({
    layerId: 'lib-sg-buses',
    layerName: 'Buses',
    loadStops: async () => STOPS,
    liveBuses: (service) =>
      service === '190'
        ? [{ id: 'b3', service: '190', name: 'Bus 190 to Choa Chu Kang Int', latitude: 1.3, longitude: 103.83 }]
        : [],
    fetchImpl: async () => {
      throw new Error('no lookup expected');
    },
  });
  assert.equal((await search.search('83139')).entities[0].identity.id, '83139');
  const bus = await search.search('track bus 190');
  assert.equal(bus.entities[0].identity.id, 'b3');
  const near = await search.search('stops near me', { here: { lat: 1.3241, lon: 103.9292 } });
  assert.equal(near.entities[0].identity.id, '83139');
  assert.equal(bus.lead, true, 'a bus line leads with its buses');
  assert.deepEqual(await search.search('hello world'), { lead: false, places: [], entities: [] }, 'outside Singapore: nothing');
});

test('Singapore and its nearest stops', () => {
  assert.equal(inSingapore({ lat: 1.3, lon: 103.8 }), true);
  assert.equal(inSingapore({ lat: 35.6, lon: 139.7 }), false);
  assert.deepEqual(
    stopsNearest(STOPS, { lat: 1.304, lon: 103.832 }, 2).map(({ stop }) => stop.code),
    ['09038', '09022'],
  );
});
