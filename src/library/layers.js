/**
 * Layer modules for Data Library entries. A dataset renders through the same
 * GeoJSON layer as Datacenters and Dams; tiles drape through the renderer's
 * globe port on whichever imagery host the active map stack offers, as
 * Recent Imagery does; view-bounded datasets, dense live dot feeds and
 * coverage outlines draw through the draw port.
 */
import {
  createLocalGeoJsonLayer,
  fillOf,
  localDatasetError,
  localGeojsonParts,
  rhumbPositions,
  strokeOf,
} from '../data/localGeojsonCore.js';
import {
  canvasOf,
  drawOf,
  findCamera,
  findGlobe,
  findQuery,
  rendererOf,
} from '../render/rendererOf.js';
import { cssColor } from '../render/color.js';
import { markBaseTileset } from '../render/baseTilesets.js';
import { fromDegrees, toLonLatH } from '../geo/ellipsoid.js';
import {
  NATURAL_EARTH_CREDIT,
  registerDynamicCredit,
} from '../data/dataCredits.js';
import { loadCountryOutlines, outlineRings } from './outlines.js';
import { NO_IMAGERY_HOST, resolveImageryHost } from '../maps/imageryHost.js';
import { msg, t } from '../i18n/index.js';
import { libraryLayerId } from './manifest.js';
import { createRoadSnapper } from './roadSnap.js';
import { metresBetween } from './roadRoute.js';
import {
  createLiveTracker,
  legIndex,
  legOf,
  placeOn,
  routeSegment,
} from './liveTracks.js';
import { coverageExtent, featureExtent } from './extent.js';
import { RELIEF_CLASSES, metresPerPixel, terrariumToRelief } from './relief.js';

const DEFAULT_DATASET_COLOR = '#8ad4ff';
const TILE_ERROR_LIMIT = 24;
const TILES_UNAVAILABLE = msg('tiles unavailable');
/** Imagery coverage outlines: a thin bright line that reads on photos. */
const OUTLINE_COLOR = '#ffffff';
const OUTLINE_WIDTH_PX = 2.5;
const ZOOM_IN_HINT = msg('zoom in to load this layer');
const VIEW_DEBOUNCE_MS = 450;
// The query window's half-size: half the camera height each way, between
// about 330 m and 5.5 km.
const VIEW_HALF_PER_METRE = 0.5;
const VIEW_MIN_HALF_DEG = 0.003;
const VIEW_MAX_HALF_DEG = 0.05;

/**
 * The row's chips. Unlike other layers' row controls they stay visible while
 * the layer is off (layerPanel.js honours `whileOff`).
 * Both are icon actions that also work while the layer is off: Zoom to
 * layer (the controller switches the layer on first) and Remove.
 * @param {() => object|null} getExtent
 * @param {(() => void) | null} onZoom
 * @param {(() => void) | null} onRemove
 */
function libraryRowControls(getExtent, onZoom, onRemove, legend = []) {
  const chips = [];
  if (typeof onZoom === 'function')
    chips.push({
      id: 'zoom',
      icon: 'zoom_in_map',
      action: true,
      whileOff: true,
      label: t('Zoom to layer'),
      title: t('Zoom to layer · fly to where this layer has data'),
      onClick: onZoom,
    });
  if (typeof onRemove === 'function')
    chips.push({
      id: 'remove',
      icon: 'delete',
      action: true,
      whileOff: true,
      label: t('Remove from Data Layers'),
      title: t('Remove from Data Layers · add it again from the library'),
      onClick: onRemove,
    });
  return legend.length ? { chips, legend } : { chips };
}

/**
 * The row legend: for `display.colorBy` one swatch per value, labelled from
 * `colorBy.labels` (else the value itself) and counted when counts are
 * given; otherwise the manifest's static `display.legend` (a tile layer's
 * colour scale). Labels travel with the colours, so colour is never alone.
 */
export function colorByLegend(display, counts = null) {
  const colorBy = display?.colorBy;
  if (!colorBy)
    return (display?.legend || []).map(({ label, color }) => ({
      label,
      color,
    }));
  const labels = colorBy.labels || {};
  // Values sharing a label are one legend group (coal, gas and oil are
  // "Fossil"); the first value's colour stands for the group.
  const groups = new Map();
  for (const [value, color] of Object.entries(colorBy.colors)) {
    const label = labels[value] || value;
    const group = groups.get(label) || { label, color, count: 0 };
    group.count += counts?.get(value) || 0;
    groups.set(label, group);
  }
  const items = [...groups.values()];
  // Values the manifest does not colour draw in the entry's colour.
  let other = 0;
  for (const [value, count] of counts || [])
    if (!Object.hasOwn(colorBy.colors, value)) other += count;
  if (other)
    items.push({
      label: t('Other'),
      color: display.color || DEFAULT_DATASET_COLOR,
      count: other,
    });
  return counts ? items : items.map(({ label, color }) => ({ label, color }));
}

/** Count features by their colorBy key. */
function countColorKeys(features) {
  const counts = new Map();
  for (const feature of features) {
    const key = String(feature?.properties?.__gevColorKey ?? '');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function escapeHtml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ],
  );
}

/**
 * The attribution credit an entry registers while it is in use.
 * @param {object} entry
 * @returns {{ key: string, html: string }}
 */
export function libraryCredit(entry) {
  const text = escapeHtml(entry.attribution.text);
  const linked = entry.attribution.url
    ? `<a href="${escapeHtml(entry.attribution.url)}" target="_blank" rel="noopener">${text}</a>`
    : text;
  return {
    key: `library:${entry.id}`,
    html: `${linked} · <a href="${escapeHtml(entry.licence.url)}" target="_blank" rel="noopener">${escapeHtml(entry.licence.name)}</a>`,
  };
}

/**
 * A dataset entry as a manager layer.
 * @param {object} entry Validated dataset entry.
 * @param {{ services: object, source: ReturnType<import('./source.js').createLibrarySource> }} options
 */
export function createLibraryDatasetLayer(
  entry,
  { services, source, onZoom = null, onRemove = null, inputFor },
) {
  let truncated = false;
  let loaded = 0;
  let extent = null;
  let rowListener = null;
  let legendCounts = null;
  // Live data: features older than the source's cacheSeconds are loaded
  // again, on the next enable and on the manager's refresh tick while the
  // layer is on. Their age counts from when they were requested, and a tick
  // allows a little slack, so a tick every cacheSeconds refreshes on every
  // tick rather than every other one.
  const maxAgeMs = entry.source.cacheSeconds * 1000;
  const tickSlackMs = Math.min(5000, maxAgeMs / 10);
  /** When the drawn data was requested; 0 until a load succeeds. */
  let loadedAt = 0;
  let refreshController = null;
  let on = false;
  const age = () => Date.now() - loadedAt;
  function take(result, requestedAt) {
    loadedAt = requestedAt;
    truncated = result.truncated;
    loaded = result.features.length;
    extent = featureExtent(result.features);
    if (colorBy) legendCounts = countColorKeys(result.features);
    rowListener?.();
  }
  const colorBy = entry.display.colorBy || null;
  const layer = createLocalGeoJsonLayer(
    {
      id: libraryLayerId(entry.id),
      url: null,
      name: entry.title,
      color: entry.display.color || DEFAULT_DATASET_COLOR,
      icon: entry.icon,
      source: entry.provider,
      labels: true,
      // The pointer input the layer's clicks come through (tests pass one).
      ...(inputFor ? { inputFor } : {}),
      featureColor: colorBy
        ? (properties) =>
            colorBy.colors[String(properties?.__gevColorKey ?? '')] || null
        : null,
      loadFeatures: async ({ signal }) => {
        const requestedAt = Date.now();
        const result = await source.loadDataset(entry, { signal });
        take(result, requestedAt);
        return result.features;
      },
    },
    services,
  );
  const enable = layer.enable;
  const disable = layer.disable;
  const destroy = layer.destroy;
  const getStats = layer.getStats;
  const cancelRefresh = () => {
    refreshController?.abort();
    refreshController = null;
  };
  return Object.assign(layer, {
    libraryEntryId: entry.id,
    refreshInterval: maxAgeMs,
    async enable(viewer, ...rest) {
      on = true;
      registerDynamicCredit(viewer, libraryCredit(entry));
      if (loadedAt && age() >= maxAgeMs) layer.dropCachedFeatures();
      return enable(viewer, ...rest);
    },
    /**
     * The manager's refresh tick: once the data is due, load it again and
     * swap it in where it is drawn, so the old features (and a selected
     * one) stay while the request runs and stay if it fails. Nothing to
     * refresh before a first load has succeeded: the tick that follows
     * enable() must not retry a failed load and fail the switch-on.
     */
    async update(viewer) {
      if (!on || !loadedAt || refreshController) return;
      if (age() < maxAgeMs - tickSlackMs) return;
      const current = new AbortController();
      refreshController = current;
      const requestedAt = Date.now();
      try {
        const result = await source.loadDataset(entry, {
          signal: current.signal,
        });
        if (!on || current.signal.aborted) return;
        await layer.replaceFeatures(viewer, result.features);
        if (!on || current.signal.aborted) return;
        take(result, requestedAt);
      } finally {
        if (refreshController === current) refreshController = null;
      }
    },
    disable(viewer, ...rest) {
      on = false;
      cancelRefresh();
      return disable(viewer, ...rest);
    },
    destroy(viewer, ...rest) {
      on = false;
      cancelRefresh();
      return destroy(viewer, ...rest);
    },
    getStats() {
      const stats = getStats();
      // A capped dataset reads PARTIAL ("incomplete snapshot"), never as
      // the whole upstream set.
      return truncated && !stats.error
        ? { ...stats, partial: true, acceptedRowCount: loaded }
        : stats;
    },
    /** Where the loaded features are, or null before the first load. */
    getExtent: () => extent,
    getRowControls: () =>
      libraryRowControls(
        () => extent,
        onZoom,
        onRemove,
        colorByLegend(entry.display, legendCounts),
      ),
    setRowControlsListener(listener) {
      rowListener = typeof listener === 'function' ? listener : null;
    },
  });
}

/** A canvas for one tile: an offscreen one where the browser has it. */
function tileCanvas(width, height) {
  if (typeof OffscreenCanvas === 'function')
    return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/**
 * Make every pixel within `threshold` (the largest channel difference, 0–1)
 * of `rgba` transparent, as a renderer's colour-to-alpha draws it.
 * @param {Uint8ClampedArray} pixels RGBA, changed in place.
 * @param {number[]} rgba Colour 0–1.
 * @param {number} threshold
 */
export function clearNoData(pixels, rgba, threshold) {
  const [r, g, b] = rgba.map((channel) => channel * 255);
  const limit = threshold * 255;
  for (let i = 0; i < pixels.length; i += 4) {
    const diff = Math.max(
      Math.abs(pixels[i] - r),
      Math.abs(pixels[i + 1] - g),
      Math.abs(pixels[i + 2] - b),
    );
    if (diff < limit) pixels[i + 3] = 0;
  }
  return pixels;
}

/**
 * The tile hook an entry needs, or null: a Terrarium elevation tile drawn as
 * shaded relief, and the provider's "no imagery here" fill (`noDataColor`)
 * made transparent. The globe port hands each tile upright and takes back
 * an upright bitmap.
 * @param {object} entry
 * @returns {((tile: {x: number, y: number, level: number}, image: ImageBitmap) => Promise<ImageBitmap>) | null}
 */
export function libraryTileTransform(entry) {
  const relief = entry.source.encoding === 'terrarium';
  const noData = entry.display.noDataColor
    ? cssColor(entry.display.noDataColor)
    : null;
  if (!relief && !noData) return null;
  return async (tile, image) => {
    const { width, height } = image;
    const canvas = tileCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    let pixels = context.getImageData(0, 0, width, height).data;
    if (relief)
      pixels = terrariumToRelief(
        pixels,
        width,
        height,
        metresPerPixel(tile.level, tile.y, width),
      );
    if (noData) clearNoData(pixels, noData, NO_DATA_THRESHOLD);
    context.putImageData(new ImageData(pixels, width, height), 0, 0);
    return createImageBitmap(canvas);
  };
}

/** The relief legend: elevation classes in metres. */
const reliefLegend = () =>
  RELIEF_CLASSES.map(({ label, color }) => ({ label: t(label), color }));

/** colorToAlpha threshold (max channel distance, 0–1) for `noDataColor`. */
const NO_DATA_THRESHOLD = 0.02;

/** The most tiles an entry's coverage may need at its minimum zoom. */
const COARSE_TILE_BUDGET = 256;

function webMercatorTileSpan(bbox, zoom) {
  const n = 2 ** zoom;
  const clampLat = (lat) => Math.max(-85.0511, Math.min(85.0511, lat));
  const tileX = (lon) =>
    Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
  const tileY = (lat) => {
    const rad = (clampLat(lat) * Math.PI) / 180;
    const y = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
    return Math.min(n - 1, Math.max(0, Math.floor(y * n)));
  };
  const [west, south, east, north] = bbox;
  return (tileX(east) - tileX(west) + 1) * (tileY(south) - tileY(north) + 1);
}

/**
 * The globe level below which a tile entry is hidden, or undefined when it
 * draws at every scale. The default renderer fetches an imagery layer's
 * minimum level for every globe tile it covers, however far out the camera
 * is: an entry whose coverage needs more than COARSE_TILE_BUDGET tiles at
 * its minimum zoom (Norway's cadastre from z14 is about two million) would
 * allocate them all when zoomed out. Such an entry is shown only from the
 * globe level that matches its minimum zoom (a geographic level spans two
 * Web Mercator ones, so level z − 1): it names no minimum level and holds
 * back every tile below its minimum zoom (`libraryImagerySpec`).
 * @param {object} entry
 * @returns {number|undefined}
 */
export function minimumTerrainLevelFor(entry) {
  const minZoom = entry?.source?.minZoom ?? 0;
  if (minZoom <= 0) return undefined;
  const bbox = entry.coverage?.bbox ?? [-180, -85.0511, 180, 85.0511];
  return webMercatorTileSpan(bbox, minZoom) > COARSE_TILE_BUDGET
    ? minZoom - 1
    : undefined;
}

/**
 * Draw order of aerial photography among the globe port's imagery: above
 * every other drape (basemaps at 0, heat, weather up to 4, other library
 * tiles), whenever they were added.
 */
export const LIBRARY_AERIAL_Z = 10;

/**
 * The globe port imagery spec for a tiles entry.
 * @param {object} entry Validated tiles entry.
 * @param {string} url Tile URL template.
 * @param {import('../render/contract/globe').ImagerySpec['fetchTile']|null} [fetchTile]
 *   Fetches each tile in place of the renderer (`source.tileFetch`).
 * @returns {import('../render/contract/globe').ImagerySpec}
 */
export function libraryImagerySpec(entry, url, fetchTile = null) {
  const bbox = entry.source.bounded ? entry.coverage.bbox : null;
  const minZoom = entry.source.minZoom ?? 0;
  // A dense entry (`minimumTerrainLevelFor`) is hidden where the view is
  // coarser than its minimum zoom, so nothing is drawn or fetched until the
  // view is close enough; from there on it draws as any entry does.
  const dense = minimumTerrainLevelFor(entry) !== undefined;
  const tileTransform = libraryTileTransform(entry);
  return {
    kind: 'xyz',
    url,
    tiling: 'webMercator',
    tileSize: entry.source.tileSize ?? 256,
    minLevel: minZoom,
    ...(dense ? { hiddenBelowMinLevel: true } : {}),
    maxLevel: entry.source.maxZoom ?? 18,
    credit: { text: entry.provider },
    // A bounded entry requests tiles inside its coverage only.
    ...(bbox
      ? {
          rectangle: {
            west: bbox[0],
            south: bbox[1],
            east: bbox[2],
            north: bbox[3],
          },
        }
      : {}),
    ...(entry.display.aerial ? { zOrder: LIBRARY_AERIAL_Z } : {}),
    ...(tileTransform ? { tileTransform } : {}),
    ...(fetchTile ? { fetchTile } : {}),
  };
}

/**
 * A tiles entry as a manager layer. It drapes through the viewer's globe
 * port, on whichever surface the map stack draws (`resolveImageryHost`).
 * @param {object} entry Validated tiles entry.
 * @param {{ source: object, getTileset?: () => object|null, mapStackController?: object, requestRender?: (reason: string) => void, onZoom?: Function|null, onRemove?: Function|null, host?: typeof resolveImageryHost }} options
 */
export function createLibraryTileLayer(
  entry,
  {
    source,
    getTileset = () => null,
    mapStackController = null,
    requestRender = () => {},
    onZoom = null,
    onRemove = null,
    host: resolveHost = resolveImageryHost,
  },
) {
  const id = libraryLayerId(entry.id);
  const extent = coverageExtent(entry);
  const outlineMode = entry.display.outline || null;
  /** The coverage outline's set, and how many rings it draws. */
  let outline = null;
  let outlineCount = 0;
  let outlineEpoch = 0;
  let outlineBuilds = 0;

  function removeOutline() {
    outlineEpoch += 1;
    try {
      outline?.dispose();
    } catch {
      /* its scene is already gone */
    }
    outline = null;
    outlineCount = 0;
  }

  /**
   * Draw the covered countries' borders as lines on the ground, so the edge
   * of the imagery is plain on the map. A failed border fetch costs only the
   * outline, never the imagery.
   */
  async function drawOutline() {
    if (!outlineMode || !viewer) return;
    const epoch = ++outlineEpoch;
    try {
      const rings = outlineRings(
        outlineMode === 'bbox' ? [] : await loadCountryOutlines(),
        entry,
      );
      if (epoch !== outlineEpoch || !enabled || !rings.length) return;
      const color = cssColor(OUTLINE_COLOR);
      const set = drawOf(viewer).lines({
        id: `${id}:outline:${++outlineBuilds}`,
        pickable: false,
      });
      try {
        set.set(
          rings.map((ring, index) => ({
            id: String(index),
            positions: ring.map(([lon, lat]) => fromDegrees(lon, lat, 0)),
            widthPx: OUTLINE_WIDTH_PX,
            mode: 'draped',
            clampTo: 'both',
            style: { kind: 'solid', color },
            pickable: false,
          })),
        );
      } catch (error) {
        set.dispose();
        throw error;
      }
      outline = set;
      outlineCount = rings.length;
      if (outlineMode !== 'bbox')
        registerDynamicCredit(viewer, NATURAL_EARTH_CREDIT);
      requestRender(`library-tiles:${entry.id}`);
    } catch (error) {
      console.warn(`[Library] ${entry.id} outline unavailable:`, error);
    }
  }
  const baseLegend =
    entry.source.encoding === 'terrarium'
      ? reliefLegend()
      : colorByLegend(entry.display);
  const legend = outlineMode
    ? [...baseLegend, { label: t('Coverage outline'), color: OUTLINE_COLOR }]
    : baseLegend;
  let viewer = null;
  let enabled = false;
  /** The globe port's layer while draped. */
  let imagery = null;
  /** The renderer could not take this entry's tiles (no tile hooks). */
  let refused = false;
  let tileErrors = 0;
  let lastUpdate = null;
  let unsubscribeMap = null;
  let removeErrorListener = null;

  function detach() {
    removeErrorListener?.();
    removeErrorListener = null;
    imagery?.remove();
    imagery = null;
  }

  function attach() {
    detach();
    refused = false;
    const tileset = getTileset();
    const host = resolveHost({ viewer, tileset });
    const globe = findGlobe(viewer);
    if (!host.collection || !globe) return false;
    // The globe port drapes on a tileset marked as a base.
    if (host.kind === 'tileset') markBaseTileset(tileset);
    try {
      imagery = globe.imagery.add(
        libraryImagerySpec(
          entry,
          source.tileTemplate(entry),
          source.tileFetch?.(entry) ?? null,
        ),
      );
    } catch (error) {
      // A renderer without tile hooks cannot draw relief or clear the
      // no-data fill: no drape, not a wrong one.
      console.warn(`[Library] ${entry.id} tiles refused:`, error);
      refused = true;
      return false;
    }
    imagery.alpha = entry.display.opacity ?? 1;
    removeErrorListener = imagery.on('tileError', (error) => {
      // A 4xx is the provider saying "no imagery here" (outside its
      // coverage), not a failure.
      const status = error?.status;
      if (status >= 400 && status < 500) return;
      tileErrors += 1;
    });
    lastUpdate = Date.now();
    return true;
  }

  function followMap() {
    if (!enabled) return;
    attach();
    requestRender(`library-tiles:${entry.id}`);
  }

  return {
    id,
    name: entry.title,
    icon: entry.icon,
    source: entry.provider,
    libraryEntryId: entry.id,
    updateInterval: 0,
    statsRefreshInterval: 1000,
    async init(nextViewer) {
      viewer = nextViewer;
    },
    async update() {},
    async enable(nextViewer) {
      viewer = nextViewer || viewer;
      enabled = true;
      tileErrors = 0;
      registerDynamicCredit(viewer, libraryCredit(entry));
      attach();
      unsubscribeMap?.();
      const off = mapStackController?.subscribe?.(followMap);
      unsubscribeMap = typeof off === 'function' ? off : null;
      void drawOutline();
      requestRender(`library-tiles:${entry.id}`);
    },
    async disable() {
      enabled = false;
      unsubscribeMap?.();
      unsubscribeMap = null;
      detach();
      removeOutline();
      requestRender(`library-tiles:${entry.id}`);
    },
    async destroy() {
      enabled = false;
      unsubscribeMap?.();
      unsubscribeMap = null;
      detach();
      removeOutline();
      viewer = null;
    },
    getStats() {
      if (!enabled) return { count: 0, lastUpdate };
      if (refused) return { count: 0, lastUpdate, error: TILES_UNAVAILABLE };
      if (!imagery)
        return {
          count: 0,
          lastUpdate,
          status: 'idle',
          statusMessage: NO_IMAGERY_HOST,
        };
      return {
        count: 1,
        // A drape has no feature count; say what the row's ON means.
        countLabel: t('DRAPED'),
        lastUpdate,
        error: tileErrors >= TILE_ERROR_LIMIT ? TILES_UNAVAILABLE : null,
      };
    },
    /** The manifest's declared coverage (the world when global). */
    getExtent: () => extent,
    getRowControls: () =>
      libraryRowControls(() => extent, onZoom, onRemove, legend),
    /** QA/test view of where the drape lives. */
    getDiagnostics() {
      return {
        draped: Boolean(imagery),
        tileErrors,
        outlineRings: outlineCount,
      };
    },
  };
}

/**
 * A view-bounded dataset (`source.view`): a layer too large to load whole,
 * such as every US building footprint. Below `view.maxAltitudeM` it loads
 * what intersects the camera's box, after the camera settles, and replaces
 * the previous set only once the new one is ready; higher up it asks the
 * viewer to zoom in. It draws through the viewer's draw port: polygons
 * fill the ground (and Google 3D tiles) without an outline, lines drape,
 * and points are small dots on the ground.
 * @param {object} entry Validated dataset entry with `source.view`.
 * @param {{ source: object, onZoom?: Function|null, onRemove?: Function|null, requestRender?: (reason: string) => void, debounceMs?: number }} options
 */
export function createLibraryViewLayer(
  entry,
  {
    source,
    onZoom = null,
    onRemove = null,
    requestRender = () => {},
    debounceMs = VIEW_DEBOUNCE_MS,
  },
) {
  const id = libraryLayerId(entry.id);
  const { maxAltitudeM, sample } = entry.source.view;
  // Zoom lands on the sample area, low enough for the layer to load.
  const extent = {
    ...(sample
      ? { west: sample[0], south: sample[1], east: sample[2], north: sample[3] }
      : coverageExtent(entry)),
    maxAltitudeM,
  };
  const color = cssColor(entry.display.color || DEFAULT_DATASET_COLOR) ?? [
    1, 1, 1, 1,
  ];
  const colorBy = entry.display.colorBy || null;
  const colorByValue = new Map(
    Object.entries(colorBy?.colors || {})
      .map(([value, css]) => [value, cssColor(css)])
      .filter(([, rgba]) => rgba),
  );
  let legendCounts = null;
  /** A feature's colour: its colorBy value's, else the entry's. */
  function colorOf(properties) {
    if (!colorBy) return color;
    const key = properties?.__gevColorKey ?? properties?.[colorBy.field];
    return colorByValue.get(String(key ?? '')) || color;
  }
  const withAlpha = (rgba, alpha) => [rgba[0], rgba[1], rgba[2], alpha];
  let viewer = null;
  let enabled = false;
  /** The sets drawing the current view's features, or null. */
  let drawn = null;
  let builds = 0;
  let controller = null;
  let timer = null;
  let removeMoveEnd = null;
  let count = 0;
  let truncated = false;
  let loading = false;
  let error = null;
  let tooHigh = false;
  let lastUpdate = null;
  let loadedKey = null;

  const render = () => requestRender(`library-view:${entry.id}`);

  function abort() {
    controller?.abort();
    controller = null;
  }

  function disposeSets(sets) {
    for (const set of Object.values(sets || {})) {
      try {
        set.dispose();
      } catch {
        /* its scene is already gone */
      }
    }
  }

  function clear() {
    disposeSets(drawn);
    drawn = null;
    loadedKey = null;
    count = 0;
    truncated = false;
    legendCounts = null;
  }

  /** The sets for one view's features, hidden until swapped in. */
  function build(features) {
    const draw = drawOf(viewer);
    const prefix = `${id}:view:${++builds}`;
    const sets = {};
    try {
      sets.fills = draw.shapes({ id: `${prefix}:fills`, show: false });
      sets.lines = draw.lines({ id: `${prefix}:lines`, show: false });
      sets.dots = draw.points({ id: `${prefix}:dots`, show: false });
      const fills = [];
      const lines = [];
      const dots = [];
      for (const part of localGeojsonParts(features)) {
        const meta = { layerId: id, id: part.id };
        const style = part.feature.properties;
        const own = colorOf(style);
        // As the GeoJSON loader drew them: edges along rhumb lines, and a
        // feature's simplestyle fill and stroke over the entry's colour (a
        // colorBy fill over both).
        if (part.kind === 'polygon')
          fills.push({
            id: part.id,
            geometry: {
              kind: 'polygon',
              rings: part.coordinates.map(rhumbPositions),
            },
            fill: colorBy
              ? withAlpha(own, 0.45)
              : fillOf(style, withAlpha(color, 0.35)),
            height: 'clampGround',
            clampTo: 'both',
            meta,
          });
        else if (part.kind === 'line') {
          const stroke = strokeOf(style, color);
          lines.push({
            id: part.id,
            positions: rhumbPositions(part.coordinates).map(({ lon, lat }) =>
              fromDegrees(lon, lat, 0),
            ),
            widthPx: stroke.widthPx,
            mode: 'draped',
            clampTo: 'both',
            style: { kind: 'solid', color: stroke.color },
            meta,
          });
        }
        // Points draw as small dots, not pins: a view can hold thousands.
        else if (part.kind === 'point')
          dots.push({
            id: part.id,
            pos: { lon: part.coordinates[0], lat: part.coordinates[1] },
            height: 'clampGround',
            pixelSize: 6,
            color: own,
            outlineColor: [0, 0, 0, 0.55],
            outlineWidth: 1,
            meta,
          });
      }
      sets.fills.set(fills);
      sets.lines.set(lines);
      sets.dots.set(dots);
    } catch (caught) {
      disposeSets(sets);
      throw caught;
    }
    return sets;
  }

  /**
   * The box to query: a window around the point the camera looks at, sized
   * by camera height (an oblique view's visible area reaches the horizon,
   * far beyond what one page can fill), clipped to what is in view.
   */
  function viewBox(camera, pose) {
    const canvas = canvasOf(viewer);
    const target =
      (canvas &&
        findQuery(viewer)?.pickEllipsoid(
          canvas.clientWidth / 2,
          canvas.clientHeight / 2,
        )) ||
      pose.position;
    if (!target) return null;
    const { lon, lat } = toLonLatH(target);
    const halfLat = Math.min(
      VIEW_MAX_HALF_DEG,
      Math.max(
        VIEW_MIN_HALF_DEG,
        (pose.height * VIEW_HALF_PER_METRE) / 111_320,
      ),
    );
    const halfLon = halfLat / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    let box = [lon - halfLon, lat - halfLat, lon + halfLon, lat + halfLat];
    const visible = camera.viewRectangle?.();
    if (visible && visible.west < visible.east)
      box = [
        Math.max(box[0], visible.west),
        Math.max(box[1], visible.south),
        Math.min(box[2], visible.east),
        Math.min(box[3], visible.north),
      ];
    // A view across the antimeridian or off the globe is skipped.
    return box[0] < box[2] && box[1] < box[3] && box[0] >= -180 && box[2] <= 180
      ? box
      : null;
  }

  async function refresh() {
    timer = null;
    if (!enabled || !viewer) return;
    const camera = findCamera(viewer);
    const pose = camera?.pose();
    const height = pose?.height;
    if (!(Number.isFinite(height) && height <= maxAltitudeM)) {
      tooHigh = true;
      abort();
      loading = false;
      clear();
      render();
      return;
    }
    tooHigh = false;
    const box = viewBox(camera, pose);
    if (!box) return;
    const key = box.map((value) => value.toFixed(4)).join(',');
    // Back on the view already drawn: a request for the view in between is
    // obsolete and must not replace it.
    if (key === loadedKey && drawn) {
      // What is drawn is this view's, so an error from the view in between
      // no longer applies.
      if (controller || error) {
        abort();
        loading = false;
        error = null;
        render();
      }
      return;
    }
    abort();
    const current = new AbortController();
    controller = current;
    loading = true;
    error = null;
    try {
      const result = await source.loadDataset(entry, {
        signal: current.signal,
        bbox: box,
      });
      if (!enabled || current.signal.aborted) return;
      const sets = build(result.features);
      const previous = drawn;
      drawn = sets;
      for (const set of Object.values(sets)) set.show = true;
      disposeSets(previous);
      count = result.features.length;
      truncated = result.truncated;
      if (colorBy) legendCounts = countColorKeys(result.features);
      lastUpdate = Date.now();
      loadedKey = key;
    } catch (caught) {
      if (current.signal.aborted || caught?.name === 'AbortError') return;
      error = localDatasetError(caught);
    } finally {
      if (controller === current) {
        controller = null;
        loading = false;
      }
      render();
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), debounceMs);
  }

  function stop() {
    clearTimeout(timer);
    timer = null;
    abort();
    loading = false;
    removeMoveEnd?.();
    removeMoveEnd = null;
  }

  return {
    id,
    name: entry.title,
    icon: entry.icon,
    source: entry.provider,
    libraryEntryId: entry.id,
    updateInterval: 0,
    statsRefreshInterval: 1000,
    async init(nextViewer) {
      viewer = nextViewer;
    },
    async update() {},
    async enable(nextViewer) {
      viewer = nextViewer || viewer;
      enabled = true;
      error = null;
      registerDynamicCredit(viewer, libraryCredit(entry));
      removeMoveEnd?.();
      removeMoveEnd = findCamera(viewer)?.on('moveEnd', schedule) ?? null;
      await refresh();
    },
    async disable() {
      enabled = false;
      stop();
      clear();
      render();
    },
    async destroy() {
      enabled = false;
      stop();
      clear();
      viewer = null;
    },
    getStats() {
      if (!enabled) return { count: 0, lastUpdate };
      if (tooHigh)
        return {
          count: 0,
          lastUpdate,
          status: 'zoom-in',
          statusMessage: ZOOM_IN_HINT,
        };
      const stats = { count, lastUpdate, loading, error };
      // One page per view: a dense view reads PARTIAL, never complete.
      return truncated && !error
        ? { ...stats, partial: true, acceptedRowCount: count }
        : stats;
    },
    /** The sample area (or coverage) for Zoom to layer. */
    getExtent: () => extent,
    getRowControls: () =>
      libraryRowControls(
        () => extent,
        onZoom,
        onRemove,
        colorByLegend(entry.display, legendCounts),
      ),
    /** QA/test view of the current load. */
    getDiagnostics() {
      return { loadedKey, count, tooHigh, loading };
    },
  };
}

/** Pixel size of a live dot; the outline adds a pixel round it. */
const LIVE_DOT_PX = 5;
/**
 * Live dots stand at this height above the ellipsoid, drawn over everything,
 * rather than clamped to the ground: clamping thousands of points to
 * photoreal 3D tiles re-samples every one of them as tiles load, which on a
 * city's taxis cost ~10 ms a frame and froze pans for up to 650 ms (measured
 * on an Apple M4). About street level for a low-lying city.
 */
const LIVE_DOT_HEIGHT_M = 25;
/** How often the layer checks whether the next snapshot is due, ms. */
const LIVE_POLL_MS = 1_000;
/** The same snapshot came back: ask again this soon, ms… */
const LIVE_RETRY_MS = 2_000;
/** …this many times, then wait a whole interval. */
const LIVE_RETRIES_MAX = 15;
/**
 * The next snapshot is asked for this long before it is expected, so the
 * layer's clock creeps up to the feed's (a repeat answer costs a retry).
 */
const LIVE_EARLY_MS = 1_500;
/**
 * A vehicle's move ends this long after the next snapshot is expected: it
 * is still moving when its next fix comes, and goes on from where it is,
 * rather than standing and jumping.
 */
const LIVE_ARRIVE_SLACK_MS = 2_500;
/** Moves shorter than this are drawn straight, not routed on roads. */
const LIVE_ROUTE_MIN_M = 30;
/** Road routes worked out per snapshot at most (nearest the view first). */
const LIVE_ROUTES_MAX = 400;
/** Roads are loaded, and moves routed on them, with the eye below this. */
const LIVE_ROAD_EYE_MAX_M = 6_000;
/** Roads are loaded round where the camera looks, at most this far from under the eye. */
const LIVE_ROAD_LOOK_MAX_M = 1_000;
/**
 * Moving dots draw a trail along the way they go, its dashes flowing the
 * way they go: from afar a taxi moves a pixel a second, and the flow is what
 * reads as traffic. Hidden below this eye height, where the cars are models.
 */
const LIVE_TRAIL_MIN_EYE_M = 1_100;
const LIVE_TRAIL_CELL_M = 30;
const METRES_PER_DEG = 111_320;

/**
 * With a vehicle model (`display.model`), a dot nearer the eye than this is
 * drawn as the model instead (the dot hides past the same distance).
 */
const LIVE_MODEL_RANGE_M = 900;
/** Smallest a vehicle model is drawn on screen, CSS px. */
const LIVE_MODEL_MIN_PX = 36;

/** Models drawn at most, nearest first. */
const LIVE_MODEL_MAX = 200;
/** How often vehicles step along their road routes and models move, ms. */
const LIVE_MODEL_TICK_MS = 100;
const DEG = Math.PI / 180;

/** A round dot as an icon, for dots that glide (icons move on the renderer's clock). */
function liveDotImage(css, opacity = 1) {
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6" fill="${css}" fill-opacity="${opacity}" stroke="rgba(0,0,0,${0.65 * opacity})" stroke-width="2"/></svg>`,
  };
}

/** A moving dot is drawn this much larger than one that holds. */
const LIVE_DOT_MOVING_PX = 9;
const LIVE_DOT_HOLDING_PX = 5;
const LIVE_DOT_LOST_PX = 4;

/** The feed's own time of a snapshot (its features' latest `timestamp`), or null. */
export function liveSnapshotTime(features) {
  let latest = null;
  for (const feature of features || []) {
    const time = Date.parse(feature?.properties?.timestamp);
    if (Number.isFinite(time) && (latest === null || time > latest)) latest = time;
  }
  return latest;
}

/** A cheap signature of positions, to tell a repeat of a timeless feed. */
function positionsKey(positions) {
  let hash = positions.length;
  const step = Math.max(1, positions.length >> 6);
  for (let i = 0; i < positions.length; i += step)
    hash =
      (Math.imul(hash, 31) +
        Math.round(positions[i].lat * 1e5) * 7 +
        Math.round(positions[i].lon * 1e5)) |
      0;
  return `p${hash}`;
}

/**
 * A dense live dataset drawn as dots (`display.dots`): every point a small
 * dot at street height, drawn over the scene, in one draw-port set, loaded
 * whole on enable and again as each new snapshot comes out. No pins, stems
 * or labels: a city's taxis are thousands of unnamed positions. Points only;
 * other geometry is not drawn.
 *
 * Positions carry no ids, so they are tracked (`liveTracks.js`): each keeps
 * its id from snapshot to snapshot and moves from where it is drawn to its
 * new fix, along the roads when the roads round the view are loaded, until
 * just after the next snapshot is due. Snapshots are asked for on the feed's
 * own clock (its `timestamp`), so none is missed or taken twice.
 * @param {object} entry Validated dataset entry with `display.dots`.
 * @param {{ source: object, onZoom?: Function|null, onRemove?: Function|null, requestRender?: (reason: string) => void, setInterval?: typeof setInterval, clearInterval?: typeof clearInterval }} options
 */
export function createLibraryDotsLayer(
  entry,
  {
    source,
    onZoom = null,
    onRemove = null,
    requestRender = () => {},
    holdRender = () => {},
    releaseRender = () => {},
    /**
     * `(name) => Promise<{url, gltf?, scale, clearanceM}|null>`: the vehicle
     * model `display.model` names, from the application's model set.
     */
    loadVehicleModel = null,
    /**
     * `(box, {signal}) => Promise<Array<{coordinates: [lon, lat][], oneway}>>`:
     * drivable roads in a box, to route vehicles along and put models on.
     */
    loadRoads = null,
    now = () => Date.now(),
    setInterval: every = globalThis.setInterval,
    clearInterval: stopEvery = globalThis.clearInterval,
  },
) {
  const id = libraryLayerId(entry.id);
  const cssFill = entry.display.color || DEFAULT_DATASET_COLOR;
  const color = cssColor(cssFill) ?? [1, 1, 1, 1];
  // Moving dots bright and larger; dots that hold (a taxi at a stand) small
  // and faint, so what moves is what the eye finds; ones the feed lost
  // fainter still, for the one snapshot they are kept.
  const looks = {
    moving: { image: liveDotImage(cssFill), px: LIVE_DOT_MOVING_PX },
    still: { image: liveDotImage(cssFill, 0.45), px: LIVE_DOT_HOLDING_PX },
    new: { image: liveDotImage(cssFill, 0.45), px: LIVE_DOT_HOLDING_PX },
    lost: { image: liveDotImage(cssFill, 0.2), px: LIVE_DOT_LOST_PX },
  };
  /** Whether dots glide: icons on the renderer's clock, else still points. */
  let glides = false;
  const tracker = createLiveTracker({ now });
  const holdId = `library-dots:${entry.id}`;
  /** The vehicle model: undefined until asked for, null when there is none. */
  let vehicle;
  let modelSet = null;
  let modelSetKind = null;
  let trailSet = null;
  let trails = [];
  /** The roads round the view, to route vehicles along and put models on. */
  const roads = createRoadSnapper({ loadRoads, isActive: () => enabled });
  let fastTimer = null;
  let fastTicks = 0;
  let modelsShown = false;
  const modelTint = cssColor(entry.display.modelColor || cssFill) ?? color;
  let viewer = null;
  let enabled = false;
  let set = null;
  let timer = null;
  let controller = null;
  let count = 0;
  let truncated = false;
  let loading = false;
  let error = null;
  let lastUpdate = null;
  let extent = coverageExtent(entry);
  // The feed's clock: when the next snapshot is due, the last one's key and
  // time, the gap between snapshots, and how far this clock runs past the
  // feed's (the least seen of arrival minus snapshot time).
  let dueAt = 0;
  let lastKey = null;
  let lastSnapshotAt = null;
  const nominalMs = entry.source.cacheSeconds * 1000;
  let gapMs = nominalMs;
  let skewMs = null;
  let retries = 0;
  let repeats = 0;
  let routed = 0;

  const render = () => requestRender(`library-dots:${entry.id}`);

  function dispose() {
    try {
      set?.dispose();
    } catch {
      /* its scene is already gone */
    }
    set = null;
    tracker.clear();
    lastKey = null;
    try {
      modelSet?.dispose();
    } catch {
      /* its scene is already gone */
    }
    modelSet = null;
    modelSetKind = null;
    modelsShown = false;
    try {
      trailSet?.dispose();
    } catch {
      /* its scene is already gone */
    }
    trailSet = null;
    trails = [];
    roads.clear();
    releaseRender(holdId);
  }

  function stop() {
    if (timer !== null) stopEvery(timer);
    timer = null;
    if (fastTimer !== null) stopEvery(fastTimer);
    fastTimer = null;
    controller?.abort();
    controller = null;
    loading = false;
  }

  const at = ({ lon, lat }) => fromDegrees(lon, lat, LIVE_DOT_HEIGHT_M);

  /** Still points, for a renderer that cannot move icons on its clock. */
  function stillDots(positions) {
    return positions.map(({ lon, lat }, index) => ({
      id: `p${index}`,
      pos: { lon, lat, height: LIVE_DOT_HEIGHT_M },
      height: 'absolute',
      disableDepthTest: Infinity,
      pixelSize: LIVE_DOT_PX,
      color,
      outlineColor: [0, 0, 0, 0.6],
      outlineWidth: 1,
    }));
  }

  /**
   * A track's icon at `t`: on a road route, the leg it is on (the next leg
   * is sent as it gets there); else straight to its fix, or standing.
   */
  function iconFor(track, t) {
    const seg = track.seg;
    const look = looks[track.state] ?? looks.still;
    let motion = { kind: 'hold' };
    if (seg.path) {
      const i = legIndex(seg, t);
      track.leg = i;
      const leg = legOf(seg, i);
      motion = { kind: 'lerp', from: at(leg.from), to: at(leg.to), t0: leg.t0, t1: leg.t1 };
    } else if (
      seg.t1 > seg.t0 &&
      (seg.fromLat !== seg.toLat || seg.fromLon !== seg.toLon)
    ) {
      motion = {
        kind: 'lerp',
        from: at({ lat: seg.fromLat, lon: seg.fromLon }),
        to: at({ lat: seg.toLat, lon: seg.toLon }),
        t0: seg.t0,
        t1: seg.t1,
      };
    }
    return {
      id: track.id,
      pos: at({ lat: seg.toLat, lon: seg.toLon }),
      height: 'absolute',
      disableDepthTest: Infinity,
      image: look.image,
      size: [look.px, look.px],
      // Nearer than this the dot is a vehicle model instead.
      ...(vehicle ? { displayRange: [LIVE_MODEL_RANGE_M, Infinity] } : {}),
      motion,
    };
  }

  /** A moving track's trail: along its route, or straight. */
  function trailFor(track) {
    const seg = track.seg;
    const points = seg.path
      ? seg.path.points
      : [
          { lat: seg.fromLat, lon: seg.fromLon },
          { lat: seg.toLat, lon: seg.toLon },
        ];
    const length = seg.path
      ? seg.path.total
      : metresBetween(seg.fromLat, seg.fromLon, seg.toLat, seg.toLon);
    return {
      id: track.id,
      positions: points.map(at),
      widthPx: 2,
      mode: '3d',
      style: {
        kind: 'flow',
        color: [color[0], color[1], color[2], 0.7],
        repeat: Math.max(2, Math.round(length / LIVE_TRAIL_CELL_M)),
        duty: 0.5,
        speed: 1.2,
      },
      // Under a 3D city's surface it still shows, as bright dashes.
      depthFail: {
        kind: 'dash',
        color: [color[0], color[1], color[2], 0.9],
        length: 12,
      },
    };
  }

  /** Put this snapshot's moves on the roads, where the roads are loaded. */
  function routeMoves(tracks) {
    routed = 0;
    if (!roads.ready()) return;
    for (const track of tracks.values()) {
      if (routed >= LIVE_ROUTES_MAX) break;
      if (track.state !== 'moving') continue;
      const seg = track.seg;
      if (
        metresBetween(seg.fromLat, seg.fromLon, seg.toLat, seg.toLon) <
          LIVE_ROUTE_MIN_M ||
        !roads.covers(seg.fromLat, seg.fromLon) ||
        !roads.covers(seg.toLat, seg.toLon)
      )
        continue;
      const way = roads.route(seg.fromLat, seg.fromLon, seg.toLat, seg.toLon);
      if (!way) continue;
      routeSegment(seg, way.points);
      routed++;
    }
  }

  /** Icons (and trails) for every track after a snapshot. */
  function glidingDots(positions, snapshotAt, arriveBy) {
    const tracks = tracker.apply(positions, snapshotAt, arriveBy);
    routeMoves(tracks);
    const t = now();
    const items = [];
    trails = [];
    for (const track of tracks.values()) {
      items.push(iconFor(track, t));
      if (track.state === 'moving') trails.push(trailFor(track));
    }
    return items;
  }

  /** Routed tracks that reached their next leg get it. */
  function advanceLegs(t) {
    if (!set) return;
    const batch = [];
    for (const track of tracker.tracks.values())
      if (track.seg.path && legIndex(track.seg, t) !== track.leg)
        batch.push(iconFor(track, t));
    if (batch.length) set.upsert(batch);
  }

  /**
   * What the ground is: with the globe shown (a map under 3D building
   * models), its terrain, so a car never lands on a building's roof; with
   * only the photoreal city drawn, its surface (roads where taxis are).
   */
  function groundKind() {
    return findGlobe(viewer)?.isGlobeVisible?.() === false
      ? 'surface'
      : 'terrain';
  }

  /** A height worth drawing on: a real surface's, not the bare ellipsoid's. */
  const usableHeight = (sample) =>
    sample && sample.source !== 'ellipsoid' && Number.isFinite(sample.height)
      ? sample.height
      : null;

  /** Sample the ground at near segments' ends, once each (again if it missed). */
  function sampleGround(near) {
    const query = findQuery(viewer);
    if (!query?.sampleHeight) return;
    const wanted = near.filter(
      ({ segment }) => segment.toH === undefined && !segment.sampling,
    );
    if (!wanted.length) return;
    for (const { segment } of wanted) segment.sampling = true;
    const points = wanted.flatMap(({ segment }) => [
      { lon: segment.fromLon, lat: segment.fromLat },
      { lon: segment.toLon, lat: segment.toLat },
    ]);
    query
      .sampleHeight(points, { against: groundKind() })
      .then((samples) => {
        wanted.forEach(({ segment }, index) => {
          segment.sampling = false;
          const fromH = usableHeight(samples[index * 2]);
          const toH = usableHeight(samples[index * 2 + 1]);
          if (fromH === null || toH === null) return;
          segment.fromH = fromH;
          segment.toH = toH;
        });
      })
      .catch(() => {
        for (const { segment } of wanted) segment.sampling = false;
      });
  }

  /** The ground under `place` from what is loaded now; null if unknown. */
  function groundNow(place) {
    const height = findQuery(viewer)?.sampleHeightNow?.(
      { lon: place.lon, lat: place.lat },
      { against: groundKind() },
    );
    return Number.isFinite(height) && height !== 0 ? height : null;
  }

  /**
   * Where the roads are loaded round: where the camera looks (the screen
   * centre on the ground), kept within reach of the eye so the cars under
   * it are on roads too.
   */
  function roadCentre(eye) {
    const canvas = canvasOf(viewer);
    const centre =
      canvas &&
      findQuery(viewer)?.pickEllipsoid?.(
        canvas.clientWidth / 2,
        canvas.clientHeight / 2,
      );
    if (!centre) return eye;
    const look = toLonLatH(centre);
    const d = metresBetween(eye.lat, eye.lon, look.lat, look.lon);
    if (!(d > LIVE_ROAD_LOOK_MAX_M)) return look;
    const k = LIVE_ROAD_LOOK_MAX_M / d;
    return {
      lat: eye.lat + (look.lat - eye.lat) * k,
      lon: eye.lon + (look.lon - eye.lon) * k,
    };
  }

  /** Every tick: roads round the view, routed legs, trails, near models. */
  function tick() {
    if (!enabled || !viewer || !glides) return;
    const pose = findCamera(viewer)?.pose?.();
    if (!pose?.position) return;
    const eye = toLonLatH(pose.position);
    const t = now();
    if (fastTicks++ % 10 === 0 && eye.height < LIVE_ROAD_EYE_MAX_M)
      roads.ensure(roadCentre(eye));
    advanceLegs(t);
    if (trailSet) {
      const want = eye.height > LIVE_TRAIL_MIN_EYE_M;
      if (trailSet.show !== want) trailSet.show = want;
    }
    if (vehicle) tickModels(eye, t);
  }

  /** Draw the vehicles near the eye as models moving along their routes. */
  function tickModels(eye, t) {
    const clear = () => {
      if (!modelsShown) return;
      modelSet?.set([]);
      modelsShown = false;
      render();
    };
    if (!(eye.height < LIVE_MODEL_RANGE_M * 1.5)) return clear();
    const cos = Math.cos(eye.lat * DEG);
    const range2 = LIVE_MODEL_RANGE_M * LIVE_MODEL_RANGE_M;
    const near = [];
    for (const track of tracker.tracks.values()) {
      const place = placeOn(track.seg, t);
      const dx = (place.lon - eye.lon) * METRES_PER_DEG * cos;
      const dy = (place.lat - eye.lat) * METRES_PER_DEG;
      const d2 = dx * dx + dy * dy + eye.height * eye.height;
      if (d2 < range2) near.push({ track, segment: track.seg, place, d2 });
    }
    if (!near.length) return clear();
    roads.ensure(eye);
    near.sort((a, b) => a.d2 - b.d2);
    if (near.length > LIVE_MODEL_MAX) near.length = LIVE_MODEL_MAX;
    // Models stand at absolute heights (the renderer clamps none): the
    // ground at each segment's two ends, sampled once, blended along it;
    // the terrain under a map, so a car never lands on a building's roof.
    const kind = groundKind();
    if (modelSetKind !== kind) {
      for (const track of tracker.tracks.values()) {
        track.seg.toH = undefined;
        track.seg.fromH = undefined;
      }
      modelSetKind = kind;
    }
    sampleGround(near);
    modelSet ??= drawOf(viewer).models({ id: `${id}:models`, pickable: false });
    modelSet.set(
      near.map(({ track, segment, place }) => {
        const ground =
          segment.toH === undefined
            ? groundNow(place)
            : segment.fromH + (segment.toH - segment.fromH) * place.f;
        // In the left lane of its road, facing along it the way the car goes.
        const onRoad = roads.snap(
          place.lat,
          place.lon,
          place.courseDeg ?? track.lastCourseDeg ?? null,
        );
        if (onRoad) {
          place.lat = onRoad.lat;
          place.lon = onRoad.lon;
        }
        track.lastCourseDeg =
          onRoad?.courseDeg ?? place.courseDeg ?? track.lastCourseDeg ?? 0;
        return {
          id: track.id,
          url: vehicle.url,
          ...(vehicle.gltf ? { gltf: vehicle.gltf } : {}),
          pos: {
            lon: place.lon,
            lat: place.lat,
            height: (ground ?? 0) + (vehicle.clearanceM || 0),
          },
          // Unknown ground (not yet loaded): not drawn this tick.
          show: ground !== null,
          height: 'absolute',
          // Fleet models face -X: half a turn from the contract's heading 0.
          orientation: {
            heading: (track.lastCourseDeg + 180) * DEG,
            pitch: 0,
            roll: 0,
          },
          scale: vehicle.scale,
          // A car stays readable from a few hundred metres up.
          minPixelSize: LIVE_MODEL_MIN_PX,
          tint: modelTint,
          colorBlend: { mode: 'mix', amount: 0.65 },
          displayRange: [0, LIVE_MODEL_RANGE_M],
        };
      }),
    );
    modelsShown = true;
  }

  async function ensureVehicle() {
    if (vehicle !== undefined || !entry.display.model || !loadVehicleModel)
      return;
    vehicle = null;
    try {
      vehicle = (await loadVehicleModel(entry.display.model)) ?? null;
    } catch (error) {
      console.warn(`[Library] ${entry.id} vehicle model unavailable:`, error);
      vehicle = null;
    }
  }

  /** Ask for the next snapshot once it is due. */
  function poll() {
    if (enabled && !controller && now() >= dueAt) void load();
  }

  async function load() {
    if (!enabled || !viewer || controller) return;
    const current = new AbortController();
    controller = current;
    loading = true;
    try {
      const result = await source.loadDataset(entry, {
        signal: current.signal,
      });
      if (!enabled || current.signal.aborted) return;
      const positions = [];
      for (const part of localGeojsonParts(result.features))
        if (part.kind === 'point')
          positions.push({ lon: part.coordinates[0], lat: part.coordinates[1] });
      const t = now();
      const snapshotAt = liveSnapshotTime(result.features);
      const key = snapshotAt !== null ? `t${snapshotAt}` : positionsKey(positions);
      if (key === lastKey) {
        // Not out yet: the same snapshot again. Ask again soon, or, when the
        // feed has lately gone longer between snapshots than its nominal
        // gap, when the longer gap ends.
        repeats++;
        retries++;
        const longer =
          lastSnapshotAt !== null
            ? lastSnapshotAt + skewMs + gapMs - LIVE_EARLY_MS
            : 0;
        dueAt =
          longer > t + LIVE_RETRY_MS
            ? longer
            : t + (retries > LIVE_RETRIES_MAX ? gapMs : LIVE_RETRY_MS);
        return;
      }
      retries = 0;
      if (snapshotAt !== null) {
        if (lastSnapshotAt !== null && snapshotAt > lastSnapshotAt)
          gapMs = Math.min(120_000, Math.max(10_000, snapshotAt - lastSnapshotAt));
        skewMs = Math.min(skewMs ?? Infinity, t - snapshotAt);
        lastSnapshotAt = snapshotAt;
        // Asked for at the feed's nominal gap (it is sometimes twice that).
        dueAt = Math.max(
          t + LIVE_RETRY_MS,
          snapshotAt + skewMs + Math.min(nominalMs, gapMs) - LIVE_EARLY_MS,
        );
      } else {
        dueAt = t + nominalMs;
      }
      lastKey = key;
      // Moves last until just after the next snapshot is expected, at the
      // gap the feed last kept.
      const expected =
        snapshotAt !== null ? snapshotAt + skewMs + gapMs : t + gapMs;
      const arriveBy = Math.max(expected + LIVE_ARRIVE_SLACK_MS, t + gapMs / 2);
      glides = rendererOf(viewer)?.capabilities?.has?.('motionSegments') === true;
      const dots = glides
        ? glidingDots(positions, snapshotAt ?? t, arriveBy)
        : stillDots(positions);
      set ??= glides
        ? drawOf(viewer).icons({
            id: `${id}:dots`,
            pickable: false,
            horizonCull: true,
            blend: 'translucent',
            motionClock: { kind: 'live', delayMs: 0 },
          })
        : drawOf(viewer).points({
            id: `${id}:dots`,
            pickable: false,
            // Drawn over everything, so the far side of the globe is culled.
            horizonCull: true,
          });
      set.set(dots);
      if (glides) {
        trailSet ??= drawOf(viewer).lines({ id: `${id}:trails`, pickable: false });
        trailSet.set(trails);
        holdRender(holdId);
        fastTimer ??= every(tick, LIVE_MODEL_TICK_MS);
      }
      count = dots.length;
      truncated = result.truncated;
      extent = featureExtent(result.features) || extent;
      error = null;
      lastUpdate = Date.now();
    } catch (caught) {
      if (current.signal.aborted || caught?.name === 'AbortError') return;
      error = localDatasetError(caught);
      dueAt = now() + nominalMs;
    } finally {
      if (controller === current) {
        controller = null;
        loading = false;
      }
      render();
    }
  }

  return {
    id,
    name: entry.title,
    icon: entry.icon,
    source: entry.provider,
    libraryEntryId: entry.id,
    updateInterval: 0,
    statsRefreshInterval: 1000,
    async init(nextViewer) {
      viewer = nextViewer;
    },
    async update() {},
    async enable(nextViewer) {
      viewer = nextViewer || viewer;
      enabled = true;
      error = null;
      registerDynamicCredit(viewer, libraryCredit(entry));
      if (set) set.show = true;
      stop();
      timer = every(poll, LIVE_POLL_MS);
      await ensureVehicle();
      await load();
    },
    async disable() {
      enabled = false;
      stop();
      dispose();
      count = 0;
      render();
    },
    async destroy() {
      enabled = false;
      stop();
      dispose();
      viewer = null;
    },
    getStats() {
      if (!enabled) return { count: 0, lastUpdate };
      const stats = { count, lastUpdate, loading, error };
      return truncated && !error
        ? { ...stats, partial: true, acceptedRowCount: count }
        : stats;
    },
    /** Where the dots are, for Zoom to layer. */
    getExtent: () => extent,
    getRowControls: () =>
      libraryRowControls(
        () => extent,
        onZoom,
        onRemove,
        colorByLegend(entry.display),
      ),
    /** QA/test view of the current load. */
    getDiagnostics() {
      const states = { moving: 0, still: 0, new: 0, lost: 0 };
      let sampledSegments = 0;
      for (const track of tracker.tracks.values()) {
        states[track.state] = (states[track.state] ?? 0) + 1;
        if (track.seg.toH !== undefined) sampledSegments++;
      }
      return {
        count,
        loading,
        ticking: timer !== null,
        glides,
        models: modelsShown,
        ground: modelSetKind,
        sampledSegments,
        states,
        last: tracker.last,
        routed,
        roads: roads.ready(),
        snapshotAt: lastSnapshotAt,
        gapMs,
        skewMs,
        repeats,
        dueInMs: dueAt - now(),
      };
    },
  };
}
