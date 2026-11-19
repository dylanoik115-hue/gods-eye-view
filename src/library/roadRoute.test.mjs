import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRoadGraph, routeBetween, simplifyPath } from './roadRoute.js';
import { createRoadSnapper } from './roadSnap.js';

const M = 111_320;
const p = (east, north) => [103.8 + east / M, 1.3 + north / M];

test('a route follows the roads round a block, not across it', async () => {
  // A 200 m square block: the way from its SW to NE corner is 400 m of road.
  const roads = [
    { coordinates: [p(0, 0), p(200, 0), p(200, 200)], oneway: 0 },
    { coordinates: [p(0, 0), p(0, 200), p(200, 200)], oneway: 0 },
  ];
  const snapper = createRoadSnapper({ loadRoads: async () => roads });
  snapper.ensure({ lat: 1.3, lon: 103.8 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const [lon0, lat0] = p(5, 0);
  const [lon1, lat1] = p(200, 190);
  const way = snapper.route(lat0, lon0, lat1, lon1);
  assert.ok(way, 'a route');
  assert.ok(Math.abs(way.lengthM - 385) < 3, `${way.lengthM.toFixed(0)} m along the roads`);
  assert.equal(way.points.length, 3, 'start, the corner, the end');
});

test('a one-way road is driven its own way when another way exists', () => {
  // A one-way east road, and a longer two-way detour.
  const graph = buildRoadGraph([
    { coordinates: [p(0, 0), p(100, 0)], oneway: 1 },
    { coordinates: [p(0, 0), p(0, 60), p(100, 60), p(100, 0)], oneway: 0 },
  ]);
  const node = (e, n) => graph.nodeAt(p(e, n)[1], p(e, n)[0]);
  const end = { lat: 1.3, lon: 103.8, a: node(0, 0), b: node(0, 60) };
  const start = { lat: 1.3, lon: 103.8 + 100 / M, a: node(100, 0), b: node(100, 60) };
  const back = routeBetween(graph, start, end, { maxM: 1_000 });
  assert.ok(back.lengthM > 200, 'against the one-way: round by the detour');
});

test('survey kinks are taken out of a path', () => {
  const points = [0, 10, 20, 30].map((e, i) => ({ lat: 1.3 + (i % 2 ? 0.5 : 0) / M, lon: 103.8 + e / M }));
  assert.equal(simplifyPath(points, 2.5).length, 2);
});
