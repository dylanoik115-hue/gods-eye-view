/**
 * The map stacks the maps panel offers, free of renderer code: an `ion` stack's
 * `style` is the Cesium ion imagery asset it shows (2, aerial; 3, aerial with
 * labels, the values of Cesium's `IonWorldImageryStyle`; 3830183 and 3830184,
 * Google's 2D satellite with labels and roadmap). A `buildings` stack also
 * draws Cesium OSM Buildings over its globe.
 */
export const MAP_STACKS = [
  {
    id: 'photoreal',
    label: 'Google 3D', // i18n-ignore: imagery product name
    shortLabel: '3D',
    kind: 'photoreal',
    requiresIon: false,
  },
  {
    id: 'bing-aerial',
    label: 'Bing Aerial', // i18n-ignore: imagery product name
    shortLabel: 'Aerial',
    kind: 'ion',
    style: 2,
    requiresIon: true,
  },
  {
    id: 'bing-labels',
    label: 'Bing Labels', // i18n-ignore: imagery product name
    shortLabel: 'Labels',
    kind: 'ion',
    style: 3,
    requiresIon: true,
  },
  {
    id: 'esri-imagery',
    label: 'Esri Satellite', // i18n-ignore: imagery product name
    shortLabel: 'SAT',
    kind: 'esri-imagery',
    requiresIon: false,
  },
  {
    id: 'osm',
    label: 'OSM', // i18n-ignore: imagery product name
    shortLabel: 'OSM',
    kind: 'osm',
    requiresIon: false,
  },
  {
    // Plain 3D building models on a clean street map: Cesium OSM Buildings
    // over Google's 2D roadmap (both Cesium ion assets).
    id: 'osm-3d',
    label: 'OSM 3D Buildings', // i18n-ignore: imagery product name
    shortLabel: '3D OSM',
    kind: 'ion',
    style: 3830184,
    buildings: true,
    requiresIon: true,
  },
  {
    id: 'google-satellite',
    label: 'Google Satellite', // i18n-ignore: imagery product name
    shortLabel: 'G-SAT',
    kind: 'ion',
    style: 3830183,
    requiresIon: true,
  },
  {
    id: 'google-roadmap',
    label: 'Google Roadmap', // i18n-ignore: imagery product name
    shortLabel: 'Road',
    kind: 'ion',
    style: 3830184,
    requiresIon: true,
  },
];
