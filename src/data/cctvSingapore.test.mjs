import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SG_DATAGOV_URL,
  SG_DATAMALL_URL,
  SG_SOURCE_KIND,
  loadSingaporeSources,
  parseDataGovPayload,
  parseDataMallPayload,
  pinnedSingaporeImageUrl,
  resetSingaporeFeedCache,
  singaporeCurrentFrameUrl,
} from '../../server/providers/cctv/singapore.js';

const dataGov = {
  items: [
    {
      timestamp: '2026-11-19T14:20:30+08:00',
      cameras: [
        {
          camera_id: '2701',
          image:
            'https://images.data.gov.sg/api/traffic-images/2026/11/aaa.jpg',
          location: { latitude: 1.447023728, longitude: 103.7716543 },
        },
        {
          camera_id: '4703',
          image:
            'https://images.data.gov.sg/api/traffic-images/2026/11/bbb.jpg',
          location: { latitude: 1.32814722194857, longitude: 103.862203282048 },
        },
      ],
    },
  ],
};

const dataMall = {
  value: [
    {
      CameraID: '1001',
      Latitude: 1.29531332,
      Longitude: 103.871146,
      ImageLink:
        'https://dm-traffic-camera-itsc.s3.amazonaws.com/2026-11-19/14-20/1001_x.jpg?X-Amz-Signature=abc',
    },
    {
      CameraID: '1002',
      Latitude: 1.319541067,
      Longitude: 103.8785627,
      ImageLink:
        'https://dm-traffic-camera-itsc.s3.ap-southeast-1.amazonaws.com/2026-11-19/14-20/1002_x.jpg',
    },
  ],
};

test('pins frames to the published SG image directories', () => {
  assert.ok(
    pinnedSingaporeImageUrl(
      'https://images.data.gov.sg/api/traffic-images/2026/11/a.jpg',
    ),
  );
  assert.ok(
    pinnedSingaporeImageUrl(
      'https://dm-traffic-camera-itsc.s3.amazonaws.com/a.jpg?sig=1',
    ),
  );
  for (const bad of [
    'http://images.data.gov.sg/api/traffic-images/a.jpg',
    'https://images.data.gov.sg/other/a.jpg',
    'https://evil.example/api/traffic-images/a.jpg',
    'https://user:pw@images.data.gov.sg/api/traffic-images/a.jpg',
    'https://other-bucket.s3.amazonaws.com/a.jpg',
    'not a url',
  ])
    assert.equal(pinnedSingaporeImageUrl(bad), '', bad);
});

test('parses both feeds into the same LTA camera IDs', () => {
  assert.deepEqual(
    parseDataGovPayload(dataGov).map((r) => r.cameraId),
    ['sg-lta-2701', 'sg-lta-4703'],
  );
  assert.deepEqual(
    parseDataMallPayload(dataMall).map((r) => r.cameraId),
    ['sg-lta-1001', 'sg-lta-1002'],
  );
});

test('drops rows outside Singapore, off-host images or bad IDs', () => {
  const rows = parseDataMallPayload({
    value: [
      { ...dataMall.value[0], Latitude: 22.3 },
      { ...dataMall.value[0], ImageLink: 'https://evil.example/x.jpg' },
      { ...dataMall.value[0], CameraID: '../1' },
    ],
  });
  assert.deepEqual(rows, []);
  assert.deepEqual(parseDataGovPayload(null), []);
  assert.deepEqual(parseDataMallPayload({}), []);
});

function mockFeeds(t, { mall = dataMall, mallStatus = 200 } = {}) {
  const requested = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requested.push({ url: String(url), headers: options?.headers || {} });
    assert.equal(options.redirect, 'manual');
    if (url === SG_DATAMALL_URL)
      return mallStatus === 200
        ? Response.json(mall)
        : new Response('no', { status: mallStatus });
    if (url === SG_DATAGOV_URL) return Response.json(dataGov);
    return new Response('?', { status: 404 });
  });
  return requested;
}

function withEnv(t, key, value) {
  const prior = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  });
}

test('keyless: loads data.gov.sg and never calls DataMall', async (t) => {
  withEnv(t, 'LTA_DATAMALL_ACCOUNT_KEY', undefined);
  resetSingaporeFeedCache();
  const requested = mockFeeds(t);
  const sources = await loadSingaporeSources();
  assert.deepEqual(
    sources.map((s) => s.id),
    ['sg-lta-2701', 'sg-lta-4703'],
  );
  assert.ok(sources.every((s) => s.sourceKind === SG_SOURCE_KIND));
  assert.ok(sources.every((s) => s.cityId === 'singapore'));
  assert.equal(sources[0].name, 'Woodlands Causeway (Towards Johor)');
  assert.deepEqual(
    requested.map((r) => r.url),
    [SG_DATAGOV_URL],
  );
});

test('keyed: uses DataMall with the AccountKey header', async (t) => {
  withEnv(t, 'LTA_DATAMALL_ACCOUNT_KEY', 'test-key');
  resetSingaporeFeedCache();
  const requested = mockFeeds(t);
  const sources = await loadSingaporeSources();
  assert.deepEqual(
    sources.map((s) => s.id),
    ['sg-lta-1001', 'sg-lta-1002'],
  );
  assert.equal(requested[0].url, SG_DATAMALL_URL);
  assert.equal(requested[0].headers.AccountKey, 'test-key');
  assert.match(sources[0].credit, /DataMall/);
});

test('keyed but DataMall failing falls back to data.gov.sg', async (t) => {
  withEnv(t, 'LTA_DATAMALL_ACCOUNT_KEY', 'test-key');
  resetSingaporeFeedCache();
  const requested = mockFeeds(t, { mallStatus: 401 });
  const sources = await loadSingaporeSources();
  assert.deepEqual(
    sources.map((s) => s.id),
    ['sg-lta-2701', 'sg-lta-4703'],
  );
  assert.deepEqual(
    requested.map((r) => r.url),
    [SG_DATAMALL_URL, SG_DATAGOV_URL],
  );
});

test('frame route gets the newest link and shares one cached feed', async (t) => {
  withEnv(t, 'LTA_DATAMALL_ACCOUNT_KEY', undefined);
  resetSingaporeFeedCache();
  const requested = mockFeeds(t);
  const [a, b] = await Promise.all([
    singaporeCurrentFrameUrl('sg-lta-2701'),
    singaporeCurrentFrameUrl('sg-lta-4703'),
  ]);
  assert.equal(
    a,
    'https://images.data.gov.sg/api/traffic-images/2026/11/aaa.jpg',
  );
  assert.equal(
    b,
    'https://images.data.gov.sg/api/traffic-images/2026/11/bbb.jpg',
  );
  assert.equal(await singaporeCurrentFrameUrl('sg-lta-9999'), '');
  assert.equal(requested.length, 1, 'one feed request serves every camera');
});

test('both feeds down: no sources, no throw', async (t) => {
  withEnv(t, 'LTA_DATAMALL_ACCOUNT_KEY', undefined);
  resetSingaporeFeedCache();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('offline');
  });
  assert.deepEqual(await loadSingaporeSources(), []);
  assert.equal(await singaporeCurrentFrameUrl('sg-lta-2701'), '');
});

test('octet-stream frames pass only when opted in and the bytes are JPEG', async () => {
  const { fetchCctvImageFromUpstream } =
    await import('../../server/providers/cctv/media.js');
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const reply = (bytes) => async () =>
    new Response(bytes, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    });
  const url = 'https://images.data.gov.sg/api/traffic-images/2026/11/a.jpg';
  assert.equal(
    await fetchCctvImageFromUpstream(url, { fetchImpl: reply(jpeg) }),
    null,
    'without the opt-in an octet-stream body is refused',
  );
  const ok = await fetchCctvImageFromUpstream(url, {
    fetchImpl: reply(jpeg),
    sniffBinaryJpeg: true,
  });
  assert.equal(ok?.contentType, 'image/jpeg');
  assert.equal(
    await fetchCctvImageFromUpstream(url, {
      fetchImpl: reply(new TextEncoder().encode('<html>')),
      sniffBinaryJpeg: true,
    }),
    null,
    'non-JPEG bytes are refused even with the opt-in',
  );
});
