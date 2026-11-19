import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveTracker, matchLiveTracks, placeOn, routeSegment } from './liveTracks.js';

const M = 111_320;
const north = (m) => 1.3 + m / M;

test('a track is joined to the position its last move points at', () => {
  // Two taxis 60 m apart on one road; the one behind drove 200 m north last time.
  const tracks = [
    { lat: north(0), lon: 103.8, predLat: north(200), predLon: 103.8, gateM: 810 },
    { lat: north(60), lon: 103.8, gateM: 450 },
  ];
  const positions = [
    { lat: north(62), lon: 103.8 }, // the one ahead, barely moved
    { lat: north(205), lon: 103.8 }, // the one behind, on the way it was going
  ];
  assert.deepEqual([...matchLiveTracks(tracks, positions)], [1, 0]);
});

test('a taxi that stood is not joined to one far off', () => {
  const tracks = [{ lat: north(0), lon: 103.8, gateM: 450 }];
  assert.deepEqual([...matchLiveTracks(tracks, [{ lat: north(600), lon: 103.8 }])], [-1]);
  assert.deepEqual([...matchLiveTracks([], [{ lat: 1.3, lon: 103.8 }])], [-1]);
});

test('tracks keep ids, move from where they are drawn, and fade before going', () => {
  let clock = 1_000_000;
  const tracker = createLiveTracker({ now: () => clock });
  const s0 = 0;
  let tracks = tracker.apply(
    [
      { lat: north(0), lon: 103.8 },
      { lat: north(0), lon: 103.81 },
    ],
    s0,
    clock + 30_000,
  );
  const [a, b] = [...tracks.keys()];
  assert.equal(tracks.get(a).state, 'new');
  clock += 30_000;
  tracks = tracker.apply([{ lat: north(300), lon: 103.8 }], s0 + 30_000, clock + 30_000);
  assert.equal(tracks.get(a).state, 'moving', 'same taxi, same id');
  assert.equal(tracks.get(b).state, 'lost', 'kept one snapshot');
  assert.equal(tracker.last.lost, 1);
  // Half way through its move, a new fix: it goes on from where it is.
  clock += 15_000;
  const drawn = placeOn(tracks.get(a).seg, clock);
  assert.ok(Math.abs((drawn.lat - north(150)) * M) < 1);
  tracks = tracker.apply([{ lat: north(600), lon: 103.8 }], s0 + 60_000, clock + 30_000);
  assert.ok(Math.abs((tracks.get(a).seg.fromLat - north(150)) * M) < 1, 'no jump');
  assert.equal(tracks.has(b), false, 'lost twice: gone');
  assert.equal(tracker.last.dropped, 1);
});

test('a routed segment is placed along its road route at a steady pace', () => {
  const seg = { fromLat: north(0), fromLon: 103.8, toLat: north(100), toLon: 103.8 + 100 / M, t0: 0, t1: 200, path: null };
  routeSegment(seg, [
    { lat: north(0), lon: 103.8 },
    { lat: north(0), lon: 103.8 + 100 / M },
    { lat: north(100), lon: 103.8 + 100 / M },
  ]);
  const quarter = placeOn(seg, 50);
  assert.ok(Math.abs((quarter.lon - 103.8) * M - 50) < 1, 'half way along the first leg');
  assert.ok(Math.abs(quarter.courseDeg - 90) < 1, 'heading east');
  const three = placeOn(seg, 150);
  assert.ok(Math.abs((three.lat - 1.3) * M - 50) < 1);
  assert.ok(Math.abs(three.courseDeg) < 1, 'then north');
});
