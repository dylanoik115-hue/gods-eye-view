/**
 * Search for Singapore's buses the way people ask: a postcode ("238801"),
 * a place or building ("ion orchard"), "bus stops near Bedok MRT", "nearest
 * stop to 238801", "stops near me", a stop's code ("83139"), or a bus
 * ("bus 190", "track 190"). Places and postcodes come from OneMap (the
 * Singapore Land Authority's map search, keyless); stops from LTA's list.
 *
 * Results go into the omnibar beside its own: places as place rows (go
 * there), stops and buses as items of the bus layer (their Context card;
 * a bus is followed).
 */

import { metresBetween } from './roadRoute.js';

const ONEMAP_SEARCH = 'https://www.onemap.gov.sg/api/common/elastic/search';
/** Singapore and its waters, for "is this view in Singapore". */
const SG_BOX = Object.freeze({ south: 1.15, north: 1.48, west: 103.59, east: 104.1 });
/** Stops listed for a "near" search. */
const NEAR_STOPS = 5;
/** Places listed from OneMap. */
const PLACES = 3;
const TIMEOUT_MS = 6_000;

export const inSingapore = (at) =>
  Boolean(at) &&
  at.lat >= SG_BOX.south &&
  at.lat <= SG_BOX.north &&
  at.lon >= SG_BOX.west &&
  at.lon <= SG_BOX.east;

const NEAR_WORDS =
  '(?:near(?:est)?(?:\\s+to)?|nearby|close\\s+to|closest\\s+to|around|at|by|next\\s+to|beside|outside|in|to|for)';
const STOP_WORDS = '(?:bus\\s*)?(?:stops?|stations?|interchange)';
const LEAD = '^(?:(?:find|show|search|list|get|where(?:\'s|\\s+is|\\s+are)?)\\s+)?(?:me\\s+)?(?:the\\s+|a\\s+)?(?:nearest|closest|nearby)?\\s*';
const NEAR_STOP = new RegExp(`${LEAD}${STOP_WORDS}\\s+${NEAR_WORDS}\\s+(.+)$`);
const STOP_AFTER = new RegExp(`^(?:(?:nearest|closest)\\s+)?${STOP_WORDS}\\s*$`);
const PLACE_THEN_STOPS = new RegExp(`^(.+?)\\s+(?:nearest\\s+|closest\\s+)?${STOP_WORDS}$`);
const HERE = /^(?:me|here|my\s+location|this\s+(?:place|area|spot|view))$/;
const POSTCODE = /^(?:s(?:ingapore)?\s*)?(\d{6})$/;
const STOP_CODE = /^(?:bus\s*)?(?:stop\s*(?:code\s*)?)?(\d{5})$/;
const SERVICE =
  /^(?:(?:track|follow|find|show|where(?:'s|\s+is))\s+)?(?:the\s+)?(?:bus|service|svc)\s*(?:no\.?\s*|number\s*)?([0-9]{1,3}[a-z]?)(?:\s+bus)?$|^([0-9]{1,3}[a-z]?)\s+bus$|^(?:track|follow)\s+([0-9]{1,3}[a-z]?)$/;

/**
 * What a line asks for: `{kind: 'postcode', postcode}`, `{kind: 'stop',
 * code}`, `{kind: 'service', service}`, `{kind: 'near', place}` (place null
 * for "near me"), or null for anything else.
 * @param {string} text
 */
export function parseTransitQuery(text) {
  const line = String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[?.!]+$/, '')
    .replace(/\s+/g, ' ');
  if (!line) return null;
  let m = line.match(POSTCODE);
  if (m) return { kind: 'postcode', postcode: m[1] };
  m = line.match(STOP_CODE);
  if (m) return { kind: 'stop', code: m[1] };
  m = line.match(SERVICE);
  if (m) return { kind: 'service', service: (m[1] || m[2] || m[3]).toUpperCase() };
  m = line.match(NEAR_STOP);
  if (m) {
    const place = m[1].replace(/^(?:the|a)\s+/, '').trim();
    return HERE.test(place) ? { kind: 'near', place: null } : { kind: 'near', place };
  }
  if (STOP_AFTER.test(line.replace(/^(?:find|show|search|list|get)\s+(?:me\s+)?(?:the\s+)?/, '')))
    return { kind: 'near', place: null };
  m = line.match(PLACE_THEN_STOPS);
  if (m && !/^(?:find|show|search|list|get|nearest|closest|the|a)$/.test(m[1]))
    return { kind: 'near', place: m[1].trim() };
  return null;
}

/** "ION ORCHARD" → "Ion Orchard". */
const titleCase = (text) =>
  String(text)
    .toLowerCase()
    .replace(/\b([a-z])/g, (c) => c.toUpperCase())
    .replace(/\bMrt\b/g, 'MRT')
    .replace(/\bLrt\b/g, 'LRT');

/**
 * Places from OneMap for a search text: `{name, detail, latitude,
 * longitude, postal}`, at most `limit`.
 */
export async function oneMapPlaces(text, { fetchImpl = globalThis.fetch, signal, limit = PLACES } = {}) {
  const url = new URL(ONEMAP_SEARCH);
  url.searchParams.set('searchVal', String(text).slice(0, 80));
  url.searchParams.set('returnGeom', 'Y');
  url.searchParams.set('getAddrDetails', 'Y');
  url.searchParams.set('pageNum', '1');
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetchImpl(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  const places = [];
  const seen = new Set();
  for (const row of Array.isArray(body?.results) ? body.results : []) {
    const lat = Number(row.LATITUDE);
    const lon = Number(row.LONGITUDE);
    if (!inSingapore({ lat, lon })) continue;
    const building = row.BUILDING && row.BUILDING !== 'NIL' ? row.BUILDING : '';
    const name = titleCase(building || row.SEARCHVAL || row.ADDRESS || '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const postal = /^\d{6}$/.test(row.POSTAL) ? row.POSTAL : null;
    const street = [row.BLK_NO !== 'NIL' ? row.BLK_NO : '', row.ROAD_NAME !== 'NIL' ? row.ROAD_NAME : '']
      .filter(Boolean)
      .join(' ');
    places.push({
      name,
      detail: [titleCase(street), postal ? `Singapore ${postal}` : 'Singapore']
        .filter(Boolean)
        .join(', '),
      latitude: lat,
      longitude: lon,
      postal,
      type: 'address',
      countryCode: 'SG',
    });
    if (places.length >= limit) break;
  }
  return places;
}

/** The `limit` stops nearest a point, with their distance. */
export function stopsNearest(stops, at, limit = NEAR_STOPS) {
  const found = [];
  for (const stop of stops) {
    const d = metresBetween(at.lat, at.lon, stop.lat, stop.lon);
    if (found.length < limit || d < found[found.length - 1].d) {
      found.push({ stop, d });
      found.sort((a, b) => a.d - b.d);
      if (found.length > limit) found.pop();
    }
  }
  return found;
}

/**
 * @param {object} options
 * @param {string} options.layerId The bus layer's id.
 * @param {string} options.layerName
 * @param {() => Promise<Array<{code: string, name: string, road?: string, lat: number, lon: number}>>} options.loadStops
 * @param {(code: string) => object|null} [options.stopRecord] The layer's live record for a stop.
 * @param {(service: string) => Array<object>} [options.liveBuses] The layer's records of a service's live buses.
 * @param {typeof fetch} [options.fetchImpl]
 */
export function createTransitSearch({
  layerId,
  layerName,
  loadStops,
  stopRecord = () => null,
  liveBuses = () => [],
  fetchImpl = (...args) => globalThis.fetch(...args),
}) {
  const geocoded = new Map();

  async function geocode(text, signal) {
    const key = text.toLowerCase();
    if (!geocoded.has(key)) {
      const asking = oneMapPlaces(text, { fetchImpl, signal }).catch((error) => {
        geocoded.delete(key);
        throw error;
      });
      geocoded.set(key, asking);
      if (geocoded.size > 60) geocoded.delete(geocoded.keys().next().value);
    }
    return geocoded.get(key);
  }

  const stopItem = (stop, d = null) => {
    const record = stopRecord(stop.code) ?? {
      id: stop.code,
      name: stop.name,
      place: stop.road || undefined,
      stopCode: stop.code,
      latitude: stop.lat,
      longitude: stop.lon,
    };
    const away = d === null ? '' : d < 1000 ? ` · ${Math.round(d)} m` : ` · ${(d / 1000).toFixed(1)} km`;
    return {
      score: 3,
      km: d === null ? 0 : d / 1000,
      key: `${layerId}:${stop.code}`,
      layerId,
      layerName,
      icon: 'directions_bus',
      title: `${stop.name} (${stop.code})${away}`,
      identity: {
        layerId,
        id: stop.code,
        label: stop.name,
        lat: stop.lat,
        lon: stop.lon,
        record,
        // Choosing it turns the bus layer on, so the stop's buses show.
        enableLayer: true,
      },
    };
  };

  /**
   * Places and bus-layer items for a line: `{places, entities}`. Lines that
   * ask nothing of Singapore's buses still get OneMap's places when the
   * view is in Singapore (`here`), so a building or postcode is found.
   * @param {string} text
   * @param {{signal?: AbortSignal, here?: {lat: number, lon: number}|null}} [options]
   */
  async function search(text, { signal, here = null } = {}) {
    const asked = parseTransitQuery(text);
    const local = inSingapore(here);
    if (!asked && (!local || text.trim().length < 3)) return { lead: false, places: [], entities: [] };
    if (asked?.kind === 'service') {
      const away = (record) =>
        here ? metresBetween(here.lat, here.lon, record.latitude, record.longitude) : 0;
      const buses = liveBuses(asked.service)
        .slice()
        .sort((a, b) => away(a) - away(b))
        .slice(0, 5);
      return {
        lead: buses.length > 0,
        places: [],
        entities: buses.map((record) => ({
          score: 3,
          km: here ? metresBetween(here.lat, here.lon, record.latitude, record.longitude) / 1000 : 0,
          key: `${layerId}:${record.id}`,
          layerId,
          layerName,
          icon: 'directions_bus',
          title: record.nextStop ? `${record.name} · ${record.nextStop}` : record.name,
          identity: {
            layerId,
            id: record.id,
            label: record.name,
            lat: record.latitude,
            lon: record.longitude,
          },
        })),
      };
    }
    const stops = await loadStops();
    signal?.throwIfAborted();
    if (asked?.kind === 'stop') {
      const stop = stops.find((s) => s.code === asked.code);
      return { lead: Boolean(stop), places: [], entities: stop ? [stopItem(stop)] : [] };
    }
    if (asked?.kind === 'near' && !asked.place) {
      if (!here) return { lead: false, places: [], entities: [] };
      return {
        lead: true,
        places: [],
        entities: stopsNearest(stops, here).map(({ stop, d }) => stopItem(stop, d)),
      };
    }
    const placeText = asked?.kind === 'postcode' ? asked.postcode : asked?.place ?? text.trim();
    let places = [];
    try {
      places = await geocode(placeText, signal);
    } catch {
      places = [];
    }
    signal?.throwIfAborted();
    // A stop named like the text ("Opp Bedok Stn") is found as itself too.
    const named =
      asked?.kind === 'near' || placeText.length < 3
        ? []
        : stops
            .filter((stop) => stop.name.toLowerCase().includes(placeText.toLowerCase()))
            .slice(0, 2);
    const anchor = places[0]
      ? { lat: places[0].latitude, lon: places[0].longitude }
      : named[0]
        ? { lat: named[0].lat, lon: named[0].lon }
        : null;
    const wantStops = asked?.kind === 'near' || asked?.kind === 'postcode';
    const near =
      anchor && wantStops
        ? stopsNearest(stops, anchor).map(({ stop, d }) => stopItem(stop, d))
        : [];
    return {
      // "stops near …" leads with its stops; a place or postcode with its place.
      lead: asked?.kind === 'near' && near.length > 0,
      places,
      entities: [...near, ...named.map((stop) => stopItem(stop))].slice(0, NEAR_STOPS),
    };
  }

  return { search };
}
