/**
 * @module render/cesium/osmBuildings
 * @description Cesium OSM Buildings (Cesium ion asset 96188) for the Cesium
 * renderer: every OpenStreetMap building as a plain 3D model, drawn over a
 * map stack's globe rather than replacing it, as the photoreal base does.
 * Styled as untextured clay, a shade lighter as buildings rise, so a city
 * reads as shapes on a clean street map.
 */
import * as Cesium from 'cesium';

/** Cesium OSM Buildings on Cesium ion. */
export const OSM_BUILDINGS_ASSET_ID = 96188;

const HEIGHT = "${feature['cesium#estimatedHeight']}";
/** Share of a face's colour that glows back regardless of the sun. */
const CLAY_GLOW = 0.55;

/** Off-white models, lighter with height; the scene's lighting shades them. */
export const OSM_BUILDINGS_STYLE = Object.freeze({
  color: Object.freeze({
    conditions: Object.freeze([
      Object.freeze([`${HEIGHT} >= 150`, "color('#f4f6f9')"]),
      Object.freeze([`${HEIGHT} >= 60`, "color('#e6eaf0')"]),
      Object.freeze(['true', "color('#d7dde6')"]),
    ]),
  }),
});

/**
 * Load the buildings with an explicit token (never Cesium's SDK-wide
 * default); the tileset is not yet drawn.
 * @param {string} accessToken Cesium ion token.
 * @returns {Promise<object>} The Cesium3DTileset.
 */
export async function createOsmBuildingsTileset(accessToken) {
  const token = String(accessToken || '').trim();
  if (!token) throw new Error('3D buildings need a Cesium ion token');
  const resource = await Cesium.IonResource.fromAssetId(
    OSM_BUILDINGS_ASSET_ID,
    { accessToken: token },
  );
  const tileset = await Cesium.Cesium3DTileset.fromUrl(resource);
  tileset.style = new Cesium.Cesium3DTileStyle(
    JSON.parse(JSON.stringify(OSM_BUILDINGS_STYLE)),
  );
  // Clay, whatever the hour: the sun still shades the faces, but a share of
  // each face's own colour glows back, so an evening city reads as white
  // models rather than black blocks.
  tileset.customShader = new Cesium.CustomShader({
    lightingModel: Cesium.LightingModel.PBR,
    fragmentShaderText: `
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        material.emissive += material.diffuse * ${CLAY_GLOW.toFixed(2)};
      }
    `,
  });
  return tileset;
}
