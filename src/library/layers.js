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
/** Past `cacheSeconds`, so each tick finds the cached copy expired. */
const LIVE_DOT_TICK_SLACK_MS = 2000;
/**
 * Live dots carry no ids, so each load is matched to the last: a dot takes
 * the nearest unclaimed dot of the last load within this many metres as
 * where it was (a taxi covers about this in a minute), and glides from there.
 */
const LIVE_DOT_MATCH_M = 800;
/** Closer than this, a matched dot holds rather than glides. */
const LIVE_DOT_STILL_M = 12;
/** Candidates kept per dot when matching (nearest first). */
const LIVE_DOT_CANDIDATES = 4;
const METRES_PER_DEG = 111_320;

/**
 * Match this load's positions to the last load's: for each new position,
 * the index of the last-load position it most likely moved from, or -1.
 * Pairs within `maxM` are claimed nearest first, each old position once.
 * A grid keeps it near-linear for thousands of points.
 * @param {Array<{lat: number, lon: number}>} previous
 * @param {Array<{lat: number, lon: number}>} next
 * @param {number} [maxM]
 * @returns {Int32Array}
 */
export function matchLiveDots(previous, next, maxM = LIVE_DOT_MATCH_M) {
  const result = new Int32Array(next.length).fill(-1);
  if (!previous.length || !next.length) return result;
  const cell = maxM / METRES_PER_DEG;
  const key = (lat, lon) => `${Math.floor(lat / cell)},${Math.floor(lon / cell)}`;
  const grid = new Map();
  previous.forEach((point, index) => {
    const k = key(point.lat, point.lon);
    let bucket = grid.get(k);
    if (!bucket) grid.set(k, (bucket = []));
    bucket.push(index);
  });
  const pairs = [];
  next.forEach((point, index) => {
    const row = Math.floor(point.lat / cell);
    const col = Math.floor(point.lon / cell);
    const cos = Math.cos((point.lat * Math.PI) / 180);
    const best = [];
    for (let dr = -1; dr <= 1; dr++)
      for (let dc = -1; dc <= 1; dc++) {
        const bucket = grid.get(`${row + dr},${col + dc}`);
        if (!bucket) continue;
        for (const j of bucket) {
          const other = previous[j];
          const dy = (other.lat - point.lat) * METRES_PER_DEG;
          const dx = (other.lon - point.lon) * METRES_PER_DEG * cos;
          const d = Math.hypot(dx, dy);
          if (d > maxM) continue;
          if (best.length < LIVE_DOT_CANDIDATES) best.push([d, j]);
          else if (d < best[best.length - 1][0]) best[best.length - 1] = [d, j];
          else continue;
          best.sort((a, b) => a[0] - b[0]);
        }
      }
    for (const [d, j] of best) pairs.push([d, index, j]);
  });
  pairs.sort((a, b) => a[0] - b[0]);
  const taken = new Uint8Array(previous.length);
  for (const [, i, j] of pairs) {
    if (result[i] !== -1 || taken[j]) continue;
    result[i] = j;
    taken[j] = 1;
  }
  return result;
}

/**
 * With a vehicle model (`display.model`), a dot nearer the eye than this is
 * drawn as the model instead (the dot hides past the same distance).
 */
const LIVE_MODEL_RANGE_M = 900;
/** Smallest a vehicle model is drawn on screen, CSS px. */
const LIVE_MODEL_MIN_PX = 36;
/** A car this near a road is put on it, facing along it. */
const ROAD_SNAP_M = 35;
/** Roads are loaded this far round the eye, again once it moves this far. */
const ROAD_AREA_M = 1500;
const ROAD_REFETCH_M = 600;
/** Road index cell, degrees (~55 m). */
const ROAD_CELL_DEG = 0.0005;
/** Off a two-way road's centre line into its left lane (Singapore keeps left). */
const ROAD_LANE_OFFSET_M = 1.8;
/** Models drawn at most, nearest first. */
const LIVE_MODEL_MAX = 200;
/** How often near models move along their glide, ms (models have no clock). */
const LIVE_MODEL_TICK_MS = 100;
const DEG = Math.PI / 180;

/** A round dot as an icon, for dots that glide (icons move on the renderer's clock). */
function liveDotImage(css) {
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6" fill="${css}" stroke="rgba(0,0,0,0.65)" stroke-width="2"/></svg>`,
  };
}

/**
 * A dense live dataset drawn as dots (`display.dots`): every point a small
 * dot at street height, drawn over the scene, in one draw-port set, loaded whole on enable and again
 * every `cacheSeconds` while on. No pins, stems or labels: a city's taxis are
 * thousands of unnamed positions, and the GeoJSON layer's per-record pins and
 * stems draw a few hundred of them at a time and walk them on every camera
 * move. Points only; other geometry is not drawn.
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
     * drivable roads in a box, to put vehicle models on and turn along.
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
  const image = liveDotImage(cssFill);
  const tickMs = entry.source.cacheSeconds * 1000 + LIVE_DOT_TICK_SLACK_MS;
  /** Whether dots glide: icons on the renderer's clock, else still points. */
  let glides = false;
  /** Where each drawn dot ends up, with its icon id, for the next match. */
  let drawnDots = [];
  let nextDotId = 0;
  const holdId = `library-dots:${entry.id}`;
  /** Each gliding dot's segment, by icon id: where near models are drawn from. */
  const segments = new Map();
  /** The vehicle model: undefined until asked for, null when there is none. */
  let vehicle;
  let modelSet = null;
  let modelSetKind = null;
  /** Road segments by index cell; where they were loaded round, and a load. */
  let roadCells = null;
  let roadsAround = null;
  let roadsLoading = null;
  let modelTimer = null;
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

  const render = () => requestRender(`library-dots:${entry.id}`);

  function dispose() {
    try {
      set?.dispose();
    } catch {
      /* its scene is already gone */
    }
    set = null;
    drawnDots = [];
    segments.clear();
    try {
      modelSet?.dispose();
    } catch {
      /* its scene is already gone */
    }
    modelSet = null;
    modelSetKind = null;
    modelsShown = false;
    roadCells = null;
    roadsAround = null;
    releaseRender(holdId);
  }

  function stop() {
    if (timer !== null) stopEvery(timer);
    timer = null;
    if (modelTimer !== null) stopEvery(modelTimer);
    modelTimer = null;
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
   * Icons that glide from where the last load had them to where this load
   * has them, over one refresh interval: matched by nearest position, since
   * the feed has no ids. New ones appear where they are; gone ones go.
   */
  function glidingDots(positions) {
    const match = matchLiveDots(drawnDots, positions);
    const t0 = now();
    const t1 = t0 + tickMs;
    const next = [];
    const items = positions.map((position, index) => {
      const from = match[index] === -1 ? null : drawnDots[match[index]];
      const dotId = from ? from.id : `d${nextDotId++}`;
      next.push({ id: dotId, lat: position.lat, lon: position.lon });
      segments.set(dotId, {
        fromLat: from ? from.lat : position.lat,
        fromLon: from ? from.lon : position.lon,
        toLat: position.lat,
        toLon: position.lon,
        t0,
        t1,
      });
      const to = at(position);
      const cos = Math.cos((position.lat * Math.PI) / 180);
      const moved = from
        ? Math.hypot(
            (from.lat - position.lat) * METRES_PER_DEG,
            (from.lon - position.lon) * METRES_PER_DEG * cos,
          )
        : 0;
      return {
        id: dotId,
        pos: to,
        height: 'absolute',
        disableDepthTest: Infinity,
        image,
        size: [LIVE_DOT_PX + 2, LIVE_DOT_PX + 2],
        // Nearer than this the dot is a vehicle model instead.
        ...(vehicle ? { displayRange: [LIVE_MODEL_RANGE_M, Infinity] } : {}),
        motion:
          from && moved >= LIVE_DOT_STILL_M
            ? { kind: 'lerp', from: at(from), to, t0, t1 }
            : { kind: 'hold' },
      };
    });
    drawnDots = next;
    const live = new Set(next.map((dot) => dot.id));
    for (const dotId of segments.keys()) if (!live.has(dotId)) segments.delete(dotId);
    return items;
  }

  /** Where a segment's vehicle is at `t`, with its course. */
  function along(segment, t) {
    const span = segment.t1 - segment.t0;
    const f = span > 0 ? Math.min(1, Math.max(0, (t - segment.t0) / span)) : 1;
    const lat = segment.fromLat + (segment.toLat - segment.fromLat) * f;
    const lon = segment.fromLon + (segment.toLon - segment.fromLon) * f;
    const cos = Math.cos(lat * DEG);
    const east = (segment.toLon - segment.fromLon) * cos;
    const north = segment.toLat - segment.fromLat;
    const moving = Math.abs(east) + Math.abs(north) > 1e-7;
    const courseDeg = moving ? (Math.atan2(east, north) / DEG + 360) % 360 : null;
    return { lat, lon, f, courseDeg };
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

  const cellKey = (lat, lon) =>
    `${Math.floor(lat / ROAD_CELL_DEG)},${Math.floor(lon / ROAD_CELL_DEG)}`;

  /** Index roads' segments by the cells their ends and middle fall in. */
  function indexRoads(roads) {
    const cells = new Map();
    const put = (key, segment) => {
      let list = cells.get(key);
      if (!list) cells.set(key, (list = []));
      if (list.at(-1) !== segment) list.push(segment);
    };
    for (const road of roads) {
      const points = road?.coordinates;
      if (!Array.isArray(points)) continue;
      for (let i = 1; i < points.length; i++) {
        const [lon0, lat0] = points[i - 1];
        const [lon1, lat1] = points[i];
        const segment = { lat0, lon0, lat1, lon1, oneway: road.oneway === 1 };
        const steps = Math.max(
          1,
          Math.ceil(
            Math.max(Math.abs(lat1 - lat0), Math.abs(lon1 - lon0)) /
              ROAD_CELL_DEG,
          ),
        );
        for (let k = 0; k <= steps; k++)
          put(
            cellKey(lat0 + ((lat1 - lat0) * k) / steps, lon0 + ((lon1 - lon0) * k) / steps),
            segment,
          );
      }
    }
    return cells;
  }

  /** Load roads round the eye when it has moved far from the last load. */
  function ensureRoads(eye) {
    if (!loadRoads || roadsLoading) return;
    if (roadsAround) {
      const dx = (eye.lon - roadsAround.lon) * METRES_PER_DEG * Math.cos(eye.lat * DEG);
      const dy = (eye.lat - roadsAround.lat) * METRES_PER_DEG;
      if (Math.hypot(dx, dy) < ROAD_REFETCH_M) return;
    }
    const half = ROAD_AREA_M / METRES_PER_DEG;
    const halfLon = half / Math.max(0.2, Math.cos(eye.lat * DEG));
    const around = { lat: eye.lat, lon: eye.lon };
    roadsLoading = Promise.resolve(
      loadRoads({
        west: eye.lon - halfLon,
        south: eye.lat - half,
        east: eye.lon + halfLon,
        north: eye.lat + half,
      }),
    )
      .then((roads) => {
        if (!enabled) return;
        roadCells = indexRoads(roads || []);
        roadsAround = around;
      })
      .catch(() => {
        // Tried again once the eye moves on.
        roadsAround = around;
      })
      .finally(() => {
        roadsLoading = null;
      });
  }

  const turn = (deg) => ((deg % 360) + 360) % 360;
  const apart = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

  /**
   * The nearest road point to a car, with the road's course: along the way
   * the car is going (`courseDeg`), or a one-way road's own way; in the
   * left lane of a two-way road. Null off the roads loaded.
   */
  function snapToRoad(lat, lon, courseDeg) {
    if (!roadCells) return null;
    const row = Math.floor(lat / ROAD_CELL_DEG);
    const col = Math.floor(lon / ROAD_CELL_DEG);
    const cos = Math.cos(lat * DEG);
    let best = null;
    for (let dr = -1; dr <= 1; dr++)
      for (let dc = -1; dc <= 1; dc++) {
        const list = roadCells.get(`${row + dr},${col + dc}`);
        if (!list) continue;
        for (const segment of list) {
          // Local metres, the car at the origin.
          const ax = (segment.lon0 - lon) * METRES_PER_DEG * cos;
          const ay = (segment.lat0 - lat) * METRES_PER_DEG;
          const bx = (segment.lon1 - lon) * METRES_PER_DEG * cos;
          const by = (segment.lat1 - lat) * METRES_PER_DEG;
          const vx = bx - ax;
          const vy = by - ay;
          const length2 = vx * vx + vy * vy;
          if (!(length2 > 0)) continue;
          const t = Math.min(1, Math.max(0, -(ax * vx + ay * vy) / length2));
          const px = ax + vx * t;
          const py = ay + vy * t;
          const d = Math.hypot(px, py);
          if (d <= ROAD_SNAP_M && (!best || d < best.d))
            best = { d, px, py, vx, vy, oneway: segment.oneway };
        }
      }
    if (!best) return null;
    let roadDeg = turn(Math.atan2(best.vx, best.vy) / DEG);
    if (!best.oneway && courseDeg !== null && courseDeg !== undefined && apart(roadDeg, courseDeg) > 90)
      roadDeg = turn(roadDeg + 180);
    let { px, py } = best;
    if (!best.oneway) {
      // The left of the way it faces: east -cos, north +sin of its course.
      const h = roadDeg * DEG;
      px += -Math.cos(h) * ROAD_LANE_OFFSET_M;
      py += Math.sin(h) * ROAD_LANE_OFFSET_M;
    }
    return {
      lat: lat + py / METRES_PER_DEG,
      lon: lon + px / (METRES_PER_DEG * cos),
      courseDeg: roadDeg,
    };
  }

  /** Draw the vehicles near the eye as models moving along their glides. */
  function tickModels() {
    if (!enabled || !viewer || !vehicle || !glides) return;
    const pose = findCamera(viewer)?.pose?.();
    if (!pose?.position) return;
    const eye = toLonLatH(pose.position);
    const clear = () => {
      if (!modelsShown) return;
      modelSet?.set([]);
      modelsShown = false;
      render();
    };
    if (!(eye.height < LIVE_MODEL_RANGE_M * 1.5)) return clear();
    const t = now();
    const cos = Math.cos(eye.lat * DEG);
    const range2 = LIVE_MODEL_RANGE_M * LIVE_MODEL_RANGE_M;
    const near = [];
    for (const [dotId, segment] of segments) {
      const place = along(segment, t);
      const dx = (place.lon - eye.lon) * METRES_PER_DEG * cos;
      const dy = (place.lat - eye.lat) * METRES_PER_DEG;
      const d2 = dx * dx + dy * dy + eye.height * eye.height;
      if (d2 < range2) near.push({ dotId, segment, place, d2 });
    }
    if (!near.length) return clear();
    ensureRoads(eye);
    near.sort((a, b) => a.d2 - b.d2);
    if (near.length > LIVE_MODEL_MAX) near.length = LIVE_MODEL_MAX;
    // Models stand at absolute heights (the renderer clamps none): the
    // ground at each segment's two fixes, sampled once, blended along it;
    // the terrain under a map, so a car never lands on a building's roof.
    const kind = groundKind();
    if (modelSetKind !== kind) {
      for (const segment of segments.values()) {
        segment.toH = undefined;
        segment.fromH = undefined;
      }
      modelSetKind = kind;
    }
    sampleGround(near);
    modelSet ??= drawOf(viewer).models({ id: `${id}:models`, pickable: false });
    modelSet.set(
      near.map(({ dotId, segment, place }) => {
        const ground =
          segment.toH === undefined
            ? groundNow(place)
            : segment.fromH + (segment.toH - segment.fromH) * place.f;
        // On the nearest road, facing along it the way the car goes.
        const onRoad = snapToRoad(
          place.lat,
          place.lon,
          place.courseDeg ?? segment.lastCourseDeg ?? null,
        );
        if (onRoad) {
          place.lat = onRoad.lat;
          place.lon = onRoad.lon;
        }
        segment.lastCourseDeg =
          onRoad?.courseDeg ?? place.courseDeg ?? segment.lastCourseDeg ?? 0;
        return {
          id: dotId,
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
            heading: (segment.lastCourseDeg + 180) * DEG,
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
      glides = rendererOf(viewer)?.capabilities?.has?.('motionSegments') === true;
      const dots = glides ? glidingDots(positions) : stillDots(positions);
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
      if (glides) holdRender(holdId);
      count = dots.length;
      truncated = result.truncated;
      extent = featureExtent(result.features) || extent;
      error = null;
      lastUpdate = Date.now();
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
      timer = every(() => void load(), tickMs);
      await ensureVehicle();
      await load();
      if (vehicle) modelTimer = every(tickModels, LIVE_MODEL_TICK_MS);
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
      const sampled = [...segments.values()].filter((s) => s.toH !== undefined);
      return {
        count,
        loading,
        ticking: timer !== null,
        glides,
        models: modelsShown,
        ground: modelSetKind,
        sampledSegments: sampled.length,
        heightSample: sampled.slice(0, 3).map((s) => [s.fromH, s.toH]),
      };
    },
  };
}
