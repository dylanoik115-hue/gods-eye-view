/**
 * The Quick Dock's owner: one-tap toggles for the layers people reach for
 * most, jumps to a few Singapore places, and a Simple/Pro switch that trades
 * the tactical HUD for the minimal one. Everything it does is something the
 * Data Layers panel, the HUD settings and the camera already do; the dock
 * only puts them one tap away.
 *
 * Simple is also the light mode: it caps the frame rate (SIMPLE_FRAME_CAP)
 * while the map is not being moved and switches the detection overlay off.
 * Picture quality (resolution, tile and terrain detail) is never lowered. Pro lifts the cap and turns detection back on if it
 * was on.
 *
 * Framework-free: it takes the operations it needs and a `publish` callback,
 * and the application connects it to the store (src/ui/stores/quickDock.js).
 */
import { msg } from '../i18n/index.js';
import { libraryLayerId } from '../library/manifest.js';

/**
 * The toggles, in dock order. A `layerId` is a core data layer; a
 * `libraryId` is a Data Library entry, added to the panel on first use.
 */
export const QUICK_DOCK_TOGGLES = Object.freeze([
  Object.freeze({
    id: 'cameras',
    layerId: 'cctv',
    label: msg('Cameras'),
    icon: 'videocam',
  }),
  Object.freeze({
    id: 'taxis',
    libraryId: 'sg-taxi-availability',
    label: msg('Taxis'),
    icon: 'local_taxi',
  }),
  Object.freeze({
    id: 'buses',
    layerId: 'lib-sg-buses',
    label: msg('Buses'),
    icon: 'directions_bus',
  }),
  Object.freeze({
    id: 'traffic',
    layerId: 'traffic',
    label: msg('Traffic'),
    icon: 'traffic',
  }),
  Object.freeze({
    id: 'flights',
    layerId: 'flights',
    label: msg('Flights'),
    icon: 'flight',
  }),
  Object.freeze({
    id: 'rain',
    layerId: 'weather-radar',
    label: msg('Rain'),
    icon: 'rainy',
  }),
  Object.freeze({
    id: 'vessels',
    layerId: 'ais-live-vessels',
    label: msg('Vessels'),
    icon: 'directions_boat',
  }),
]);

/**
 * Place jumps: what to look at, from how far and how steeply. Place names
 * are proper nouns and stay as written.
 */
export const QUICK_DOCK_PLACES = Object.freeze([
  // i18n-ignore: place name
  Object.freeze({ id: 'island', label: 'Singapore', lat: 1.352, lon: 103.8198, rangeM: 52_000, pitchDeg: -62 }),
  // i18n-ignore: place name
  Object.freeze({ id: 'cbd', label: 'CBD', lat: 1.2834, lon: 103.8545, rangeM: 4_500, pitchDeg: -35 }),
  // i18n-ignore: place name
  Object.freeze({ id: 'sentosa', label: 'Sentosa', lat: 1.2494, lon: 103.8303, rangeM: 4_000, pitchDeg: -40 }),
  // i18n-ignore: place name
  Object.freeze({ id: 'woodlands', label: 'Woodlands', lat: 1.445, lon: 103.769, rangeM: 3_500, pitchDeg: -40 }),
  // i18n-ignore: place name
  Object.freeze({ id: 'changi', label: 'Changi', lat: 1.3644, lon: 103.9915, rangeM: 7_000, pitchDeg: -40 }),
]);

/**
 * Map looks, one tap each: Google's photoreal 3D city, plain 3D building
 * models on a street map, or flat satellite imagery. Each is a map stack.
 */
export const QUICK_DOCK_MAPS = Object.freeze([
  Object.freeze({ id: 'photo', stack: 'photoreal', label: msg('Photo') }),
  Object.freeze({ id: 'models', stack: 'osm-3d', label: msg('Models') }),
  Object.freeze({ id: 'flat', stack: 'esri-imagery', label: msg('Flat') }),
]);

export const QUICK_DOCK_MODES = Object.freeze(['simple', 'pro']);
/** Frames a second Simple mode draws at most. */
export const SIMPLE_FRAME_CAP = 60;
const MODE_STORAGE_KEY = 'gev.quickDock.mode';
const METRES_PER_DEGREE_LAT = 111_320;

/**
 * Where the camera stands to look north at a place from `rangeM` away at
 * `pitchDeg` (negative is down): `{ lon, lat, height }` plus the orientation
 * in radians.
 * @param {{ lat: number, lon: number, rangeM: number, pitchDeg: number }} place
 */
export function quickDockCameraFor(place) {
  const pitch = (place.pitchDeg * Math.PI) / 180;
  const height = place.rangeM * Math.sin(-pitch);
  const back = place.rangeM * Math.cos(-pitch);
  return {
    destination: {
      lon: place.lon,
      lat: place.lat - back / METRES_PER_DEGREE_LAT,
      height,
    },
    orientation: { heading: 0, pitch, roll: 0 },
  };
}

function readStoredMode(storage) {
  try {
    const value = storage?.getItem(MODE_STORAGE_KEY);
    return QUICK_DOCK_MODES.includes(value) ? value : null;
  } catch {
    return null;
  }
}

function writeStoredMode(storage, mode) {
  try {
    storage?.setItem(MODE_STORAGE_KEY, mode);
  } catch {
    // A private window or blocked storage keeps the mode for this visit only.
  }
}

/**
 * @param {object} options
 * @param {{ isEnabled(id: string): boolean, setEnabled(id: string, on: boolean, options?: object): Promise<unknown>, layers?: Map<string, unknown>, subscribe(listener: Function): Function }} options.dataManager
 * @param {{ add(id: string): Promise<boolean>, list?(): object[], subscribe?(listener: Function): Function } | null} [options.dataLibrary]
 * @param {(destination: object, orientation: object) => boolean|void} options.flyTo
 *   Fly the camera; the application routes it through its navigation policy.
 * @param {(layout: 'minimal'|'tactical') => unknown} options.setHudLayout
 * @param {(fps: number) => void} [options.setFrameCap] 0 lifts the cap.
 * @param {() => boolean} [options.isDetectionOn]
 * @param {(on: boolean) => unknown} [options.setDetectionEnabled]
 * @param {{ getActiveId(): string|null, isStackAvailable(id: string): boolean, subscribe?(listener: Function): Function } | null} [options.mapStacks]
 * @param {(stackId: string) => unknown} [options.setMapStack]
 * @param {(mode: 'simple'|'pro') => void} [options.applyModeClass]
 *   Reflect the mode on the page (a body class), for the chrome Simple hides.
 * @param {(view: object) => void} options.publish
 * @param {Storage|null} [options.storage]
 * @param {(error: unknown) => void} [options.onError]
 */
export function createQuickDock({
  dataManager,
  dataLibrary = null,
  flyTo,
  setHudLayout,
  applyModeClass = () => {},
  mapStacks = null,
  setMapStack = () => {},
  setFrameCap = () => {},
  isDetectionOn = () => false,
  setDetectionEnabled = () => {},
  publish,
  storage = null,
  onError = (error) => console.warn('[QuickDock]', error),
}) {
  const busy = new Set();
  // Simple is the default: the clean, light view; Pro is one tap away.
  let mode = readStoredMode(storage) || 'simple';
  let destroyed = false;
  // Whether detection was on when Simple turned it off, so Pro restores it.
  // A page that loads in Simple never saw it; the app's default is on.
  let detectionWasOn = true;

  const layerIdOf = (toggle) =>
    toggle.layerId || libraryLayerId(toggle.libraryId);
  const registered = (toggle) =>
    dataManager.layers ? dataManager.layers.has(layerIdOf(toggle)) : true;
  // A toggle shows only when this build can switch it: its core layer exists,
  // or its library entry can be added (a library is present).
  const available = (toggle) =>
    toggle.libraryId ? Boolean(dataLibrary) : registered(toggle);

  function view() {
    return Object.freeze({
      mode,
      toggles: Object.freeze(
        QUICK_DOCK_TOGGLES.filter(available).map((toggle) =>
          Object.freeze({
            id: toggle.id,
            // The English key; the view translates it, so it follows the locale.
            label: toggle.label,
            icon: toggle.icon,
            on: registered(toggle) && dataManager.isEnabled(layerIdOf(toggle)),
            busy: busy.has(toggle.id),
          }),
        ),
      ),
      places: Object.freeze(
        QUICK_DOCK_PLACES.map(({ id, label }) => Object.freeze({ id, label })),
      ),
      maps: Object.freeze(
        QUICK_DOCK_MAPS.filter(
          (look) => mapStacks?.isStackAvailable?.(look.stack) === true,
        ).map(({ id, label }) => Object.freeze({ id, label })),
      ),
      // The look the active stack is, else null (another stack is on).
      map:
        QUICK_DOCK_MAPS.find(
          (look) => look.stack === mapStacks?.getActiveId?.(),
        )?.id ?? null,
    });
  }

  function setMap(id) {
    const look = QUICK_DOCK_MAPS.find((item) => item.id === id);
    if (destroyed || !look || !mapStacks?.isStackAvailable?.(look.stack))
      return false;
    Promise.resolve(setMapStack(look.stack))
      .catch(onError)
      .finally(paint);
    return true;
  }

  function paint() {
    if (!destroyed) publish(view());
  }

  async function toggle(id) {
    const entry = QUICK_DOCK_TOGGLES.find((item) => item.id === id);
    if (destroyed || !entry || !available(entry) || busy.has(id)) return false;
    busy.add(id);
    paint();
    try {
      const layerId = layerIdOf(entry);
      // A library entry not yet in the panel is added, which switches it on.
      if (entry.libraryId && !registered(entry))
        return await dataLibrary.add(entry.libraryId);
      await dataManager.setEnabled(layerId, !dataManager.isEnabled(layerId), {
        origin: 'user',
      });
      return true;
    } catch (error) {
      onError(error);
      return false;
    } finally {
      busy.delete(id);
      paint();
    }
  }

  function goTo(id) {
    const place = QUICK_DOCK_PLACES.find((item) => item.id === id);
    if (destroyed || !place) return false;
    const { destination, orientation } = quickDockCameraFor(place);
    return flyTo(destination, orientation) !== false;
  }

  function setMode(next) {
    if (destroyed || !QUICK_DOCK_MODES.includes(next)) return false;
    if (next === mode) return true;
    mode = next;
    writeStoredMode(storage, mode);
    applyMode();
    paint();
    return true;
  }

  function applyMode() {
    applyModeClass(mode);
    const simple = mode === 'simple';
    try {
      setHudLayout(simple ? 'minimal' : 'tactical');
      setFrameCap(simple ? SIMPLE_FRAME_CAP : 0);
      if (simple) {
        detectionWasOn = isDetectionOn();
        if (detectionWasOn) setDetectionEnabled(false);
      } else if (detectionWasOn && !isDetectionOn()) {
        setDetectionEnabled(true);
      }
    } catch (error) {
      onError(error);
    }
  }

  const unsubscribers = [
    dataManager.subscribe?.(paint),
    dataLibrary?.subscribe?.(paint),
    mapStacks?.subscribe?.(paint),
  ].filter((stop) => typeof stop === 'function');

  // Simple applies on load; Pro is the app's own look and leaves the HUD
  // (and any shared link's layout) as it is.
  if (mode === 'simple') applyMode();
  paint();

  return {
    controls: Object.freeze({ toggle, goTo, setMode, setMap }),
    /** The view as it stands (tests). */
    view,
    destroy() {
      destroyed = true;
      for (const stop of unsubscribers) stop();
    },
  };
}
