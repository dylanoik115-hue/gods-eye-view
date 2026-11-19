import { CCTV_SOURCE_FETCH_TIMEOUT_MS } from './constants.js';
import { cameraDisplayCode, fallbackHeadingFromId } from './normalize.js';
import { readResponseJsonCapped } from '../common/http.js';

/**
 * Singapore LTA expressway cameras.
 *
 * Two feeds publish the same LTA camera IDs:
 * - LTA DataMall `Traffic-Imagesv2` needs a free AccountKey, read
 *   server-side from LTA_DATAMALL_ACCOUNT_KEY.
 * - data.gov.sg `transport/traffic-images` is keyless but currently returns
 *   a handful too. On 19 Nov 2026 both listed the same 8 cameras
 *   (Woodlands, Tuas, Sentosa Gateway); LTA has published far more before.
 * DataMall is used when a key is set; data.gov.sg is the keyless fallback.
 *
 * Neither feed has a stable frame URL: every capture gets a new image path,
 * and DataMall links are short-lived signed S3 URLs. The shared 15-minute
 * catalog cache would serve dead links, so the frame route asks
 * singaporeCurrentFrameUrl() for the newest link (feed cached ~60 s).
 */

export const SG_DATAGOV_URL =
  'https://api.data.gov.sg/v1/transport/traffic-images';
export const SG_DATAMALL_URL =
  'https://datamall2.mytransport.sg/ltaodataservice/Traffic-Imagesv2';
/** Hosts frames may come from, pinned to their directory. */
export const SG_IMAGE_ORIGINS = Object.freeze([
  'https://images.data.gov.sg/api/traffic-images/',
  'https://dm-traffic-camera-itsc.s3.amazonaws.com/',
  'https://dm-traffic-camera-itsc.s3.ap-southeast-1.amazonaws.com/',
]);
export const SG_SOURCE_KIND = 'sg-lta-traffic';
const SG_MAX_FEED_BYTES = 2 * 1024 * 1024;

/**
 * Camera names from the LTA DataMall API User Guide v6.11 (30 Oct 2026),
 * Annex G "Location description of camera ID for 2.17 Traffic Images".
 * Unknown IDs fall back to "LTA traffic camera <id>".
 */
export const SG_CAMERA_NAMES = Object.freeze({
  2701: 'Woodlands Causeway (Towards Johor)',
  2702: 'Woodlands Checkpoint',
  2704: 'BKE (Woodlands Checkpoint) - Woodlands F/O',
  4703: 'Tuas Second Link',
  4712: 'AYE (Tuas) - Tuas Ave 8 Exit',
  4713: 'Tuas Checkpoint',
  4798: 'Sentosa Tower 1',
  4799: 'Sentosa Tower 2',
});
const SG_FEED_TTL_MS = 60 * 1000;

function datamallKey(env = process.env) {
  return String(env.LTA_DATAMALL_ACCOUNT_KEY || '').trim();
}

function isSingaporeCoordinate(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= 1.15 &&
    lat <= 1.48 &&
    lon >= 103.59 &&
    lon <= 104.1
  );
}

/** Accept only HTTPS links inside a pinned SG image directory. */
export function pinnedSingaporeImageUrl(value) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  const href = url.href;
  return SG_IMAGE_ORIGINS.some((origin) => href.startsWith(origin)) ? href : '';
}

/** One feed row -> {cameraId, lat, lon, imageUrl}, or null. */
export function singaporeRow({ id, lat, lon, image }) {
  const rawId = String(id ?? '').trim();
  if (!/^\d{3,6}$/.test(rawId)) return null;
  const latNum = Number(lat);
  const lonNum = Number(lon);
  if (!isSingaporeCoordinate(latNum, lonNum)) return null;
  const imageUrl = pinnedSingaporeImageUrl(image);
  if (!imageUrl) return null;
  return { cameraId: `sg-lta-${rawId}`, lat: latNum, lon: lonNum, imageUrl };
}

/** Parse a data.gov.sg traffic-images payload. */
export function parseDataGovPayload(payload) {
  const cameras = payload?.items?.[0]?.cameras;
  if (!Array.isArray(cameras)) return [];
  return cameras
    .map((c) =>
      singaporeRow({
        id: c?.camera_id,
        lat: c?.location?.latitude,
        lon: c?.location?.longitude,
        image: c?.image,
      }),
    )
    .filter(Boolean);
}

/** Parse an LTA DataMall Traffic-Imagesv2 payload. */
export function parseDataMallPayload(payload) {
  const rows = payload?.value;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) =>
      singaporeRow({
        id: r?.CameraID,
        lat: r?.Latitude,
        lon: r?.Longitude,
        image: r?.ImageLink,
      }),
    )
    .filter(Boolean);
}

async function readFeed(url, headers, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json', ...headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(CCTV_SOURCE_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      response.status >= 300 && response.status < 400
        ? 'feed redirected; redirects are not followed'
        : `feed HTTP ${response.status}`,
    );
  }
  return readResponseJsonCapped(response, SG_MAX_FEED_BYTES);
}

/**
 * Newest rows from DataMall (when keyed) else data.gov.sg.
 * @returns {Promise<{rows: object[], feed: 'datamall'|'datagov'|null}>}
 */
export async function fetchSingaporeFeed({
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const key = datamallKey(env);
  if (key) {
    try {
      const rows = parseDataMallPayload(
        await readFeed(SG_DATAMALL_URL, { AccountKey: key }, fetchImpl),
      );
      if (rows.length) return { rows, feed: 'datamall' };
      console.warn('[CCTV] Singapore DataMall feed empty; trying data.gov.sg');
    } catch (error) {
      console.warn(
        '[CCTV] Singapore DataMall feed error; trying data.gov.sg:',
        error?.message || error,
      );
    }
  }
  try {
    const rows = parseDataGovPayload(
      await readFeed(SG_DATAGOV_URL, {}, fetchImpl),
    );
    return { rows, feed: rows.length ? 'datagov' : null };
  } catch (error) {
    console.warn(
      '[CCTV] Singapore data.gov.sg feed error:',
      error?.message || error,
    );
    return { rows: [], feed: null };
  }
}

let feedCache = { at: 0, byId: new Map(), feed: null };
let feedInflight = null;

/** Shared ~60 s feed cache; concurrent callers share one request. */
async function currentFeed(options) {
  if (Date.now() - feedCache.at < SG_FEED_TTL_MS && feedCache.byId.size)
    return feedCache;
  if (!feedInflight) {
    feedInflight = fetchSingaporeFeed(options)
      .then(({ rows, feed }) => {
        if (rows.length) {
          feedCache = {
            at: Date.now(),
            byId: new Map(rows.map((row) => [row.cameraId, row])),
            feed,
          };
        }
        return feedCache;
      })
      .finally(() => {
        feedInflight = null;
      });
  }
  return feedInflight;
}

/** Test hook: forget the cached feed. */
export function resetSingaporeFeedCache() {
  feedCache = { at: 0, byId: new Map(), feed: null };
  feedInflight = null;
}

/** Newest frame link for one camera, or '' when unknown. */
export async function singaporeCurrentFrameUrl(cameraId, options) {
  try {
    const { byId } = await currentFeed(options);
    return byId.get(String(cameraId))?.imageUrl || '';
  } catch {
    return '';
  }
}

function rowToSource(row, feed) {
  const number = row.cameraId.slice('sg-lta-'.length);
  const name = SG_CAMERA_NAMES[number] || `LTA traffic camera ${number}`;
  const viaDataMall = feed === 'datamall';
  return {
    id: row.cameraId,
    name,
    city: 'Singapore',
    cityId: 'singapore',
    provider: 'Land Transport Authority',
    lat: row.lat,
    lon: row.lon,
    // LTA publishes no camera facing; low-confidence prior, fix by calibration.
    headingDeg: fallbackHeadingFromId(row.cameraId),
    headingConfidence: 'low',
    pitchDeg: -18,
    fovDeg: 50,
    rangeM: 160,
    mountHeightM: 8,
    groundElevationM: 10,
    feedType: 'image',
    // Registration only: the frame route swaps in the newest link.
    url: row.imageUrl,
    snapshotUrl: row.imageUrl,
    sourceKind: SG_SOURCE_KIND,
    license: viaDataMall
      ? 'LTA DataMall — attribution required (LTA DataMall terms of use)'
      : 'Singapore Open Data Licence v1.0 — data.gov.sg / LTA',
    credit: viaDataMall
      ? 'LTA DataMall'
      : 'via data.gov.sg · Singapore Open Data Licence',
    code: cameraDisplayCode(name.toUpperCase()),
  };
}

/** Catalog loader: one feed request per shared 15-minute catalog refresh. */
export async function loadSingaporeSources(options) {
  resetSingaporeFeedCache();
  const { byId, feed } = await currentFeed(options);
  const rawCap = Number(process.env.CCTV_SINGAPORE_MAX_SOURCES || 200);
  const cap = Number.isFinite(rawCap)
    ? Math.max(1, Math.min(500, Math.floor(rawCap)))
    : 200;
  const sources = [...byId.values()]
    .slice(0, cap)
    .map((row) => rowToSource(row, feed));
  if (sources.length) {
    console.log(
      `[CCTV] Loaded Singapore camera sources: ${sources.length} via ${feed === 'datamall' ? 'LTA DataMall' : 'data.gov.sg (keyless, partial set)'}`,
    );
  }
  return sources;
}
