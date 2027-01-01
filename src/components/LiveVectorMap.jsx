import { useEffect, useRef, useState } from "react";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import { Layers3, Volume2, VolumeX } from "lucide-react";
import { base44LiveFunctions } from "@/api/base44Client";
import {
  rendererInterpolationBudgetMs,
  shouldAcceptNavigationSample,
} from "@/lib/navigationPerformance";
import { mapArchitect, baggz247Master, meshBuilder } from "@/lib/mapArchitect";
import { retailExtrusion } from "@/lib/retailExtrusion";
import {
  POI_LAYER_ID,
  POI_MIN_ZOOM,
  createPoiAnchorLayer,
  getPoiAnchors,
} from "@/lib/poiAnchors";
import { hotspotFeatureCollection } from "@/lib/trafficHotspots";

import GpsVoiceAnnotation from "@/components/gps/GpsVoiceAnnotation";
import GpsApproachAlert from "@/components/gps/GpsApproachAlert";

const ROUTE_SOURCE = "lokin-live-route";
const ROUTE_CASING = "lokin-live-route-casing";
const ROUTE_LINE = "lokin-live-route-line";
// Paint order for the ground route stack (last = top): glow -> casing -> core.
const ROUTE_LAYER_IDS = ["lokin-live-route-glow", ROUTE_CASING, ROUTE_LINE];
const LOKIN_NEON_ROUTE = "#8FE44E";
// Route-line override (Kendall 2026-09-27): Lokin Lime neon for the route
// line only — beam, driver pulse, stop pins/clusters, and POI rings stay
// LOKIN Green #8FE44E. (The 2026-09-25 cinematic lock's "#8FE44E route core"
// note is superseded for the route line by this pick.)
const LOKIN_LIME_ROUTE = "#A2EB1B";
// Stop pins keep the same green so they read as markers, not route.
const STOPS_SOURCE = "lokin-delivery-stops";
const STOPS_INK = "#06100A";
const STOPS_FONT = ["Noto Sans Regular"];

// Traffic-delay hotspots (2026-10-08): red pins for areas that frequently
// cause delays (2+ logged reports), amber for occasional single reports.
const HOTSPOTS_SOURCE = "lokin-traffic-hotspots";
const HOTSPOT_RED = "#FF2D2D";
const HOTSPOT_AMBER = "#FFB020";
const HOTSPOT_INK = "#1A0505";

// AERIAL mode is daytime satellite photography. The dusk treatment below is
// what makes it read as night: a dark fill above the raster (but below the
// basemap's labels) plus a touch of desaturation. NIGHT vector mode is
// untouched by all of this.
const DUSK_SOURCE = "lokin-dusk-overlay";
const DUSK_LAYER = "lokin-dusk-overlay";
const DUSK_FILL_COLOR = "#050914";
const DUSK_FILL_OPACITY = 0.45;
const WORLD_POLYGON = {
  type: "Feature",
  properties: {},
  geometry: {
    type: "Polygon",
    coordinates: [[[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]]],
  },
};

function isAerialStyle(style) {
  return style === "satellite-streets-v12";
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, Number(value)));
}

function normalizeCoordinate(value) {
  if (!Array.isArray(value) || value.length < 2) return null;
  const longitude = Number(value[0]);
  const latitude = Number(value[1]);
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null;
  return [longitude, latitude];
}

function shortestBearing(from, to) {
  const start = Number.isFinite(Number(from)) ? Number(from) : 0;
  const end = Number.isFinite(Number(to)) ? Number(to) : start;
  return start + ((((end - start) % 360) + 540) % 360) - 180;
}

function lerp(from, to, progress) {
  return Number(from) + (Number(to) - Number(from)) * progress;
}

function interpolateCoordinate(from, to, progress) {
  return [lerp(from[0], to[0], progress), lerp(from[1], to[1], progress)];
}

function driverLockOffset(map, perspective) {
  if (!perspective) return [0, 0];
  const viewportHeight = Number(map?.getContainer?.()?.clientHeight || 0);
  return [0, Math.round(clamp(viewportHeight * 0.17, 72, 140))];
}

function styleUrl(style) {
  return style === "satellite-streets-v12"
    ? "mapbox://styles/mapbox/standard-satellite"
    : "mapbox://styles/mapbox/standard";
}

function configureImmersiveStyle(map, style) {
  // Keep the basemap quiet while driving: buildings stay for spatial context,
  // but landmark models, trees, and POI labels are muted so the glowing route
  // is the dominant feature of the view.
  const settings = {
    lightPreset: style === "satellite-streets-v12" ? "dusk" : "night",
    show3dObjects: true,
    show3dBuildings: true,
    show3dTrees: false,
    show3dLandmarks: false,
    show3dFacades: false,
    showPointOfInterestLabels: false,
  };
  Object.entries(settings).forEach(([property, value]) => {
    try {
      map.setConfigProperty("basemap", property, value);
    } catch {
      // Older cached style fragments may not expose every Standard setting.
    }
  });
  // Kendall 2026-09-27: address/house numbers off the map (declutter).
  try {
    (map.getStyle()?.layers || [])
      .filter((layer) => /housenum/i.test(layer.id))
      .forEach((layer) => map.setLayoutProperty(layer.id, "visibility", "none"));
  } catch {
    // Decorative only; the map keeps working with numbers on.
  }
}

function routeFeature(routeGeometry) {
  const coordinates = (routeGeometry?.coordinates || routeGeometry || [])
    .map(normalizeCoordinate)
    .filter(Boolean);
  return {
    type: "Feature",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates,
    },
  };
}

// Active delivery stops: each point carries its position in the optimized
// (fastest, fuel-saving) sequence. Nearby stops visually merge into a lime
// cluster bubble while the map is zoomed out; zooming in splits them back
// into individually numbered pins so the efficient order always reads.
function stopsFeatureCollection(stops) {
  const features = (Array.isArray(stops) ? stops : [])
    .map((stop) => {
      const coordinate = normalizeCoordinate(stop?.coordinate);
      if (!coordinate) return null;
      return {
        type: "Feature",
        properties: {
          sequence: Number(stop?.sequence) || 0,
        },
        geometry: { type: "Point", coordinates: coordinate },
      };
    })
    .filter(Boolean);
  return { type: "FeatureCollection", features };
}

function addDeliveryStopLayers(map, stops) {
  const data = stopsFeatureCollection(stops);
  if (map.getSource(STOPS_SOURCE)) {
    map.getSource(STOPS_SOURCE).setData(data);
    return;
  }
  map.addSource(STOPS_SOURCE, {
    type: "geojson",
    data,
    cluster: true,
    clusterRadius: 46,
    clusterMaxZoom: 15,
  });
  map.addLayer({
    id: "lokin-stop-cluster-halo",
    type: "circle",
    source: STOPS_SOURCE,
    slot: "top",
    filter: ["has", "point_count"],
    paint: {
      "circle-color": LOKIN_NEON_ROUTE,
      "circle-opacity": 0.24,
      "circle-blur": 0.85,
      "circle-radius": ["step", ["get", "point_count"], 15, 3, 20, 6, 24],
    },
  });
  map.addLayer({
    id: "lokin-stop-cluster",
    type: "circle",
    source: STOPS_SOURCE,
    slot: "top",
    filter: ["has", "point_count"],
    paint: {
      "circle-color": LOKIN_NEON_ROUTE,
      "circle-radius": ["step", ["get", "point_count"], 10, 3, 12, 6, 14],
      "circle-stroke-color": STOPS_INK,
      "circle-stroke-width": 2.5,
    },
  });
  map.addLayer({
    id: "lokin-stop-cluster-count",
    type: "symbol",
    source: STOPS_SOURCE,
    slot: "top",
    filter: ["has", "point_count"],
    layout: {
      "text-field": ["get", "point_count"],
      "text-font": STOPS_FONT,
      "text-size": 11,
      "text-allow-overlap": true,
    },
    paint: { "text-color": STOPS_INK },
  });
  map.addLayer({
    id: "lokin-stop-pin",
    type: "circle",
    source: STOPS_SOURCE,
    slot: "top",
    filter: ["!", ["has", "point_count"]],
    paint: {
      "circle-color": LOKIN_NEON_ROUTE,
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 5.5, 17, 8.5],
      "circle-stroke-color": STOPS_INK,
      "circle-stroke-width": 2.5,
      "circle-opacity": 0.98,
    },
  });
  map.addLayer({
    id: "lokin-stop-number",
    type: "symbol",
    source: STOPS_SOURCE,
    slot: "top",
    filter: ["!", ["has", "point_count"]],
    layout: {
      "text-field": ["get", "sequence"],
      "text-font": STOPS_FONT,
      "text-size": 11,
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: { "text-color": STOPS_INK },
  });
}

function addTrafficHotspotLayers(map, hotspots) {
  const data = hotspotFeatureCollection(hotspots);
  if (map.getSource(HOTSPOTS_SOURCE)) {
    map.getSource(HOTSPOTS_SOURCE).setData(data);
    return;
  }
  map.addSource(HOTSPOTS_SOURCE, { type: "geojson", data });
  map.addLayer({
    id: "lokin-hotspot-halo",
    type: "circle",
    source: HOTSPOTS_SOURCE,
    slot: "top",
    paint: {
      "circle-color": ["case", ["get", "frequent"], HOTSPOT_RED, HOTSPOT_AMBER],
      "circle-opacity": 0.22,
      "circle-blur": 0.9,
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 16, 17, 30],
    },
  });
  map.addLayer({
    id: "lokin-hotspot-pin",
    type: "circle",
    source: HOTSPOTS_SOURCE,
    slot: "top",
    paint: {
      "circle-color": ["case", ["get", "frequent"], HOTSPOT_RED, HOTSPOT_AMBER],
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 5.5, 17, 8.5],
      "circle-stroke-color": HOTSPOT_INK,
      "circle-stroke-width": 2.5,
      "circle-opacity": 0.96,
    },
  });
  map.addLayer({
    id: "lokin-hotspot-label",
    type: "symbol",
    source: HOTSPOTS_SOURCE,
    slot: "top",
    minzoom: 12,
    layout: {
      "text-field": ["get", "label"],
      "text-font": STOPS_FONT,
      "text-size": 10,
      "text-offset": [0, -1.9],
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: {
      "text-color": ["case", ["get", "frequent"], HOTSPOT_RED, HOTSPOT_AMBER],
      "text-halo-color": "#050505",
      "text-halo-width": 1.2,
    },
  });
}

function addNavigationLayers(map, routeGeometry) {
  const data = routeFeature(routeGeometry);
  if (map.getSource(ROUTE_SOURCE)) {
    map.getSource(ROUTE_SOURCE).setData(data);
  } else {
    map.addSource(ROUTE_SOURCE, {
      type: "geojson",
      data,
      lineMetrics: true,
    });
  }
  // Rebuild the route stack from scratch: guarantees the bright lime core is
  // never buried under a stale layer and never depends on style slots.
  // No `slot` — explicit ordering only (see hoisted ROUTE_LAYER_IDS).
  for (const id of ROUTE_LAYER_IDS) {
    if (map.getLayer(id)) map.removeLayer(id);
  }
  const lineLayout = { "line-cap": "round", "line-join": "round" };
  map.addLayer({
    id: "lokin-live-route-glow",
    type: "line",
    source: ROUTE_SOURCE,
    layout: lineLayout,
    paint: {
      "line-color": LOKIN_LIME_ROUTE,
      "line-opacity": 0.65,
      "line-width": ["interpolate", ["linear"], ["zoom"], 11, 22, 17, 34],
      "line-blur": 6,
    },
  });
  map.addLayer({
    id: ROUTE_CASING,
    type: "line",
    source: ROUTE_SOURCE,
    layout: lineLayout,
    paint: {
      // Thin dark edge for definition — narrow so the neon dominates.
      "line-color": "#060B04",
      "line-opacity": 0.95,
      "line-width": ["interpolate", ["linear"], ["zoom"], 11, 11, 17, 17],
    },
  });
  map.addLayer({
    id: ROUTE_LINE,
    type: "line",
    source: ROUTE_SOURCE,
    layout: lineLayout,
    paint: {
      "line-color": LOKIN_LIME_ROUTE,
      "line-width": ["interpolate", ["linear"], ["zoom"], 11, 9, 17, 15],
      "line-opacity": 1,
      "line-blur": 0,
    },
  });
  // Keep stop pins/clusters above the route line.
  const firstStopLayer = "lokin-stop-cluster-halo";
  if (map.getLayer(firstStopLayer)) {
    for (const id of ROUTE_LAYER_IDS) {
      try {
        map.moveLayer(id, firstStopLayer);
      } catch {
        // Stop layers may be mid-rebuild; route order is already correct.
      }
    }
  }
}

// ---------- Cinematic art direction (locked 2026-09-25) ----------
// Real-data cinematic grade for the GPS map: golden-hour dusk light, real
// terrain elevation, warm atmospheric haze. All real Mapbox sources — no
// invented geometry. Applied only in cinematic mode so the everyday driving
// view is untouched.
const TERRAIN_SOURCE = "lokin-cinematic-terrain";
const CINEMATIC_FOG = {
  color: "#e8c9a0",
  "high-color": "#f6ddb4",
  "horizon-blend": 0.1,
  "space-color": "#0a0f24",
  "star-intensity": 0.12,
  range: [0.6, 12],
};

function applyCinematicGrade(map, enabled, style) {
  if (!map || typeof map.setConfigProperty !== "function") return;
  try {
    if (enabled) {
      map.setConfigProperty("basemap", "lightPreset", "dusk");
      if (!map.getSource(TERRAIN_SOURCE)) {
        map.addSource(TERRAIN_SOURCE, {
          type: "raster-dem",
          url: "mapbox://mapbox.mapbox-terrain-dem-v1",
          tileSize: 512,
          maxzoom: 14,
        });
      }
      map.setTerrain({ source: TERRAIN_SOURCE, exaggeration: 1.15 });
      if (typeof map.setFog === "function") map.setFog(CINEMATIC_FOG);
    } else {
      // Restore the standard immersive treatment for this style.
      configureImmersiveStyle(map, style);
      try {
        map.setTerrain(null);
      } catch {
        // Terrain may never have applied (token scope); nothing to clear.
      }
      try {
        if (typeof map.setFog === "function") map.setFog(null);
      } catch {
        // No fog was set; nothing to clear.
      }
    }
  } catch {
    // Grade is decorative: a token without terrain scope or an older style
    // fragment must never break navigation. The map keeps working ungraded.
  }
}

function applyDuskTreatment(map, aerial) {
  if (!map || typeof map.getStyle !== "function") return;
  try {
    if (!map.getSource(DUSK_SOURCE)) {
      map.addSource(DUSK_SOURCE, { type: "geojson", data: WORLD_POLYGON });
    }
    if (!map.getLayer(DUSK_LAYER)) {
      const layers = map.getStyle()?.layers || [];
      const firstSymbol = layers.find((layer) => layer.type === "symbol");
      const duskLayer = {
        id: DUSK_LAYER,
        type: "fill",
        source: DUSK_SOURCE,
        paint: {
          "fill-color": DUSK_FILL_COLOR,
          "fill-opacity": DUSK_FILL_OPACITY,
        },
      };
      // Insert just under the first label layer: the satellite raster gets
      // darkened while road labels, the glow route (slot top), and DOM
      // markers stay crisp on top.
      if (firstSymbol) map.addLayer(duskLayer, firstSymbol.id);
      else map.addLayer(duskLayer);
    }
    map.setLayoutProperty(DUSK_LAYER, "visibility", aerial ? "visible" : "none");
    (map.getStyle()?.layers || [])
      .filter((layer) => layer.type === "raster")
      .forEach((layer) => {
        try {
          map.setPaintProperty(layer.id, "raster-saturation", aerial ? -0.25 : 0);
        } catch {
          // Standard-style basemap layers may reject paint overrides.
        }
      });
  } catch {
    // Style not ready yet; the next style load re-applies.
  }
}

function createDriverMarker() {
  if (typeof document !== "undefined" && !document.getElementById("lokin-marker-pulse-keyframes")) {
    const styleTag = document.createElement("style");
    styleTag.id = "lokin-marker-pulse-keyframes";
    styleTag.textContent = "@keyframes lokin-marker-pulse{0%{transform:scale(.55);opacity:.9}70%{transform:scale(1.3);opacity:0}100%{transform:scale(1.3);opacity:0}}";
    document.head.appendChild(styleTag);
  }

  const root = document.createElement("div");
  root.setAttribute("aria-label", "Current road-matched location");
  root.style.width = "48px";
  root.style.height = "48px";
  root.style.borderRadius = "999px";
  root.style.border = "3px solid rgba(143,228,78,.8)";
  root.style.background = "rgba(143,228,78,.15)";
  root.style.boxShadow = "0 0 0 5px rgba(143,228,78,.08), 0 0 18px rgba(143,228,78,.45)";
  root.style.display = "grid";
  root.style.placeItems = "center";
  root.style.position = "relative";
  root.style.willChange = "transform";

  const pulse = document.createElement("div");
  pulse.style.position = "absolute";
  pulse.style.inset = "-9px";
  pulse.style.borderRadius = "999px";
  pulse.style.border = "2px solid rgba(143,228,78,.55)";
  pulse.style.animation = "lokin-marker-pulse 2.2s ease-out infinite";
  pulse.style.pointerEvents = "none";
  root.appendChild(pulse);

  const arrow = document.createElement("div");
  arrow.style.width = "0";
  arrow.style.height = "0";
  arrow.style.borderLeft = "10px solid transparent";
  arrow.style.borderRight = "10px solid transparent";
  arrow.style.borderBottom = "29px solid #B7FF42";
  arrow.style.filter = "drop-shadow(0 0 5px rgba(143,228,78,.95)) drop-shadow(0 1px 0 #071009)";
  arrow.style.transform = "translateY(-2px)";
  root.appendChild(arrow);
  return root;
}

// Destination beam: a LOKIN-green light pillar grown out of the destination
// rooftop, rendered as a custom WebGL layer. A custom layer is used (instead
// of fill-extrusion) because the cinematic dusk light preset recolors lit
// geometry slate-blue — the beam must stay unlit neon #8FE44E. The base pad
// sits flat on the roof at the building's own height (sampled from the
// rendered extrusion), so it never floats above or sinks into the rooftop.
const BEAM_LAYER_ID = "lokin-beam-gl";
const BEAM_PILLAR_HEIGHT_M = 90;
const BEAM_HALF_WIDTH_M = 3;
const BEAM_BASE_HALF_M = 7;
const BEAM_GREEN = [0x8f / 255, 0xe4 / 255, 0x4e / 255];
const WORLD_M = 40075016.68;

const BEAM_VERT = `
attribute vec3 a_pos;
attribute vec2 a_uv;
attribute float a_mode;
uniform mat4 u_matrix;
varying vec2 v_uv;
varying float v_mode;
void main() {
  v_uv = a_uv;
  v_mode = a_mode;
  gl_Position = u_matrix * vec4(a_pos, 1.0);
}
`;

const BEAM_FRAG = `
precision mediump float;
uniform vec3 u_color;
uniform float u_time;
varying vec2 v_uv;
varying float v_mode;
void main() {
  float flicker = 0.88 + 0.12 * sin(u_time * 1.9);
  float alpha;
  if (v_mode < 0.5) {
    // Pillar: bright at the base, fading upward.
    alpha = mix(0.9, 0.04, pow(v_uv.y, 1.4)) * flicker;
  } else {
    // Base pad: soft circular falloff so it reads as a flat disc on the roof.
    float d = length(v_uv - vec2(0.5)) * 2.0;
    alpha = (1.0 - smoothstep(0.55, 1.0, d)) * 0.85 * flicker;
  }
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(u_color, alpha);
}
`;

function compileBeamShader(gl, type, src) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  return shader;
}

function createBeamLayer() {
  let program = null;
  let buffer = null;
  let layerMap = null;
  const uniforms = {};
  const attribs = {};
  const state = { destination: null, roofH: 0 };

  // Corner as a mercator vec3: [lng + eastM, lat + northM] at altM meters.
  const corner = (lng, lat, mPerDegLng, mPerDegLat, eastM, northM, altM) => {
    const mc = mapboxgl.MercatorCoordinate.fromLngLat(
      { lng: lng + eastM / mPerDegLng, lat: lat + northM / mPerDegLat },
      altM,
    );
    return [mc.x, mc.y, mc.z];
  };

  const buildVertices = (map) => {
    const [lng, lat] = state.destination;
    const roofH = state.roofH;
    // Camera-facing right vector (horizontal, meters) so the pillar is a
    // billboard that always faces the viewer.
    let rx = 1;
    let ry = 0;
    try {
      const cam = map.getFreeCameraOptions().position;
      const g = mapboxgl.MercatorCoordinate.fromLngLat({ lng, lat });
      let dx = g.x - cam.x;
      let dy = g.y - cam.y;
      const len = Math.hypot(dx, dy) || 1;
      dx /= len;
      dy /= len;
      rx = -dy;
      ry = dx;
    } catch {
      // North-facing fallback; the beam still draws.
    }
    const mPerDegLat = 111320;
    const mPerDegLng = 111320 * Math.cos((lat * Math.PI) / 180);
    const at = (eastM, northM, altM) =>
      corner(lng, lat, mPerDegLng, mPerDegLat, eastM, northM, altM);
    const verts = [];
    const quad = (a, b, c, d, mode) => {
      const points = [a, b, c, a, c, d];
      const uvs = [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]];
      points.forEach((p, i) => verts.push(p[0], p[1], p[2], uvs[i][0], uvs[i][1], mode));
    };
    // Pillar billboard: bottom edge on the roof, top 90 m above it.
    const hw = BEAM_HALF_WIDTH_M;
    quad(
      at(-rx * hw, -ry * hw, roofH),
      at(rx * hw, ry * hw, roofH),
      at(rx * hw, ry * hw, roofH + BEAM_PILLAR_HEIGHT_M),
      at(-rx * hw, -ry * hw, roofH + BEAM_PILLAR_HEIGHT_M),
      0,
    );
    // Base pad: flat square 0.4 m above the roof plane (no z-fighting).
    const hb = BEAM_BASE_HALF_M;
    const z = roofH + 0.4;
    quad(at(-hb, -hb, z), at(hb, -hb, z), at(hb, hb, z), at(-hb, hb, z), 1);
    return new Float32Array(verts);
  };

  return {
    id: BEAM_LAYER_ID,
    type: "custom",
    renderingMode: "3d",
    setTarget(destination, roofH) {
      state.destination = destination;
      state.roofH = roofH;
    },
    onAdd(map, gl) {
      layerMap = map;
      const vs = compileBeamShader(gl, gl.VERTEX_SHADER, BEAM_VERT);
      const fs = compileBeamShader(gl, gl.FRAGMENT_SHADER, BEAM_FRAG);
      program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      buffer = gl.createBuffer();
      uniforms.u_matrix = gl.getUniformLocation(program, "u_matrix");
      uniforms.u_color = gl.getUniformLocation(program, "u_color");
      uniforms.u_time = gl.getUniformLocation(program, "u_time");
      attribs.a_pos = gl.getAttribLocation(program, "a_pos");
      attribs.a_uv = gl.getAttribLocation(program, "a_uv");
      attribs.a_mode = gl.getAttribLocation(program, "a_mode");
    },
    render(gl, matrix) {
      if (!state.destination || !program || !buffer) return;
      const data = buildVertices(layerMap);
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      const stride = 24; // 6 floats: xyz + uv + mode
      gl.enableVertexAttribArray(attribs.a_pos);
      gl.vertexAttribPointer(attribs.a_pos, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(attribs.a_uv);
      gl.vertexAttribPointer(attribs.a_uv, 2, gl.FLOAT, false, stride, 12);
      gl.enableVertexAttribArray(attribs.a_mode);
      gl.vertexAttribPointer(attribs.a_mode, 1, gl.FLOAT, false, stride, 20);
      gl.uniformMatrix4fv(uniforms.u_matrix, false, matrix);
      gl.uniform3f(uniforms.u_color, BEAM_GREEN[0], BEAM_GREEN[1], BEAM_GREEN[2]);
      gl.uniform1f(uniforms.u_time, performance.now() / 1000);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.drawArrays(gl.TRIANGLES, 0, 12);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    },
    onRemove(map, gl) {
      if (buffer) gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
      program = null;
      buffer = null;
      layerMap = null;
    },
  };
}

function removeDestinationBeamLayers(map) {
  if (!map) return;
  try {
    if (map.getLayer(BEAM_LAYER_ID)) map.removeLayer(BEAM_LAYER_ID);
  } catch {
    // Layer already gone (style swap); nothing to remove.
  }
}

// Roof height (meters) of the building under a lngLat, sampled from the
// rendered 3D extrusion. Falls back to 0 (ground) when nothing is rendered
// yet or the point misses every building.
function roofHeightAt(map, lngLat) {
  try {
    const features = map.queryRenderedFeatures(map.project(lngLat));
    for (const feature of features) {
      const props = feature.properties || {};
      const h = Number(props.height ?? props["building:height"]);
      if (Number.isFinite(h) && h > 0) return h;
    }
  } catch {
    // Render not ready — the caller re-pins on idle.
  }
  return 0;
}

// Keep the destination beam pinned to the route's end (the real destination).
// The beamRef holds the custom-layer instance; this helper is called on style
// load, on idle (once buildings have rendered and the roof height can be
// sampled), and whenever the route geometry changes.
function updateDestinationBeam(map, beamRef, routeGeometry, deliveryStops = []) {
  if (!map) return;
  // Lock the beam to the final destination ADDRESS: the last stop in delivery
  // sequence carries the geocoded address point. The route's end is only a
  // road-snapped fallback — it can sit off the true address.
  const sequenced = (Array.isArray(deliveryStops) ? deliveryStops : [])
    .map((stop) => ({
      sequence: Number(stop?.sequence) || 0,
      // Prefer the rooftop/parcel point for the visual beam so it sits on the
      // address itself; the routable entrance coordinate is for driving.
      coordinate: normalizeCoordinate(stop?.rooftop_coordinate) || normalizeCoordinate(stop?.coordinate),
    }))
    .filter((stop) => stop.coordinate)
    .sort((a, b) => a.sequence - b.sequence);
  const routeCoordinates = routeFeature(routeGeometry).geometry.coordinates;
  const destination = sequenced.length
    ? sequenced[sequenced.length - 1].coordinate
    : (routeCoordinates.length >= 2 ? routeCoordinates[routeCoordinates.length - 1] : null);
  if (!destination) {
    removeDestinationBeamLayers(map);
    beamRef.current = null;
    return;
  }

  const roofH = roofHeightAt(map, destination);
  let layer = beamRef.current;
  if (!map.getLayer(BEAM_LAYER_ID) || !layer || typeof layer.setTarget !== "function") {
    removeDestinationBeamLayers(map);
    layer = createBeamLayer();
    map.addLayer(layer, undefined);
    try {
      map.moveLayer(BEAM_LAYER_ID);
    } catch {
      // Already on top; nothing to do.
    }
    beamRef.current = layer;
  }
  layer.setTarget(destination, roofH);
}

// ---------- Neon route ribbon (3D/cinematic visibility fix, 2026-09-29) ----------
// Debug finding (Kendall: "/Debug the neon green route line"): the ground-level
// route layers above are built correctly (#A2EB1B, rebuilt on style load), but
// in pitched 3D views the extruded buildings depth-occlude them — the neon
// route effectively vanishes in cinematic/4D mode, leaving only the beam.
// A fill-extrusion ribbon would be re-lit slate-blue by the dusk preset (the
// same reason the destination beam is a custom layer), and fading building
// opacity cannot help because translucent extrusions still write depth. So the
// route gets its own unlit custom WebGL layer: a flat miter-joined ribbon
// floating 10 m above the road, drawn with depth testing OFF so it reads over
// the 3D city the way Google/Apple 3D nav draws the route over buildings.
// It is active only when the camera is pitched past 30°; in flat 2D the ground
// line layers take over again (and the ribbon hides) to save fill rate.
const RIBBON_LAYER_ID = "lokin-route-ribbon";
const RIBBON_HALF_WIDTH_M = 3.6;
const RIBBON_ALT_M = 10;
const RIBBON_PITCH_THRESHOLD = 30;
const RIBBON_LIME = [0xa2 / 255, 0xeb / 255, 0x1b / 255];

const RIBBON_VERT = `
attribute vec3 a_pos;
attribute float a_side;
uniform mat4 u_matrix;
varying float v_side;
void main() {
  v_side = a_side;
  gl_Position = u_matrix * vec4(a_pos, 1.0);
}`;

const RIBBON_FRAG = `
precision mediump float;
uniform vec3 u_color;
uniform float u_time;
varying float v_side;
void main() {
  float core = 1.0 - abs(v_side);
  float alpha = smoothstep(0.05, 0.5, core);
  if (alpha < 0.02) discard;
  float pulse = 0.9 + 0.1 * sin(u_time * 2.4);
  vec3 col = u_color * (0.9 + 0.3 * core) * pulse;
  gl_FragColor = vec4(col, alpha * 0.96);
}`;

// Triangulate a lng/lat polyline into a flat miter-joined ribbon.
// Returns a Float32Array of [x, y, z, side] per vertex (mercator + side),
// or null when there is nothing to draw.
function buildRibbonPositions(coords) {
  const pts = (coords || []).filter(
    (p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]),
  );
  if (pts.length < 2) return null;
  const refLat = pts[0][1];
  const kx = 111320 * Math.cos((refLat * Math.PI) / 180);
  const ky = 110540;
  const m = pts.map(([lng, lat]) => [lng * kx, lat * ky]);
  const n = m.length;
  const left = new Array(n);
  const right = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = m[i];
    const a = m[Math.max(0, i - 1)];
    const b = m[Math.min(n - 1, i + 1)];
    // Tangent from neighbors; miter scale from the incoming/outgoing angle.
    let tx = b[0] - a[0];
    let ty = b[1] - a[1];
    const tl = Math.hypot(tx, ty) || 1;
    tx /= tl;
    ty /= tl;
    let sx = p[0] - a[0];
    let sy = p[1] - a[1];
    const sl = Math.hypot(sx, sy);
    let ndx = tx;
    let ndy = ty;
    const bl = Math.hypot(b[0] - p[0], b[1] - p[1]);
    if (bl > 1e-9) {
      ndx = (b[0] - p[0]) / bl;
      ndy = (b[1] - p[1]) / bl;
    }
    let miter = 1;
    if (sl > 1e-9) {
      sx /= sl;
      sy /= sl;
      const cosT = sx * ndx + sy * ndy;
      miter = 1 / Math.sqrt(Math.max(0.25, (1 + cosT) / 2));
    }
    const ox = -ty * RIBBON_HALF_WIDTH_M * miter;
    const oy = tx * RIBBON_HALF_WIDTH_M * miter;
    const lat = pts[i][1];
    const lng = pts[i][0];
    const mPerDegLng = 111320 * Math.cos((lat * Math.PI) / 180) || 1;
    left[i] = [lng + ox / mPerDegLng, lat + oy / ky];
    right[i] = [lng - ox / mPerDegLng, lat - oy / ky];
  }
  const verts = [];
  const push = (lngLat, side) => {
    const mc = mapboxgl.MercatorCoordinate.fromLngLat(
      { lng: lngLat[0], lat: lngLat[1] },
      RIBBON_ALT_M,
    );
    verts.push(mc.x, mc.y, mc.z, side);
  };
  for (let i = 0; i < n - 1; i++) {
    push(left[i], -1);
    push(right[i], 1);
    push(left[i + 1], -1);
    push(right[i], 1);
    push(right[i + 1], 1);
    push(left[i + 1], -1);
  }
  return new Float32Array(verts);
}

function compileRibbonShader(gl, type, src) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  return shader;
}

function createRouteRibbonLayer() {
  let program = null;
  let buffer = null;
  let layerMap = null;
  let positions = null;
  let dirty = false;
  const uniforms = {};
  const attribs = {};
  const state = { visible: false };
  return {
    id: RIBBON_LAYER_ID,
    type: "custom",
    renderingMode: "3d",
    setRoute(coords) {
      positions = buildRibbonPositions(coords);
      dirty = true;
      if (layerMap) layerMap.triggerRepaint();
    },
    setVisible(v) {
      v = !!v;
      if (state.visible === v) return;
      state.visible = v;
      if (layerMap) layerMap.triggerRepaint();
    },
    onAdd(map, gl) {
      layerMap = map;
      const vs = compileRibbonShader(gl, gl.VERTEX_SHADER, RIBBON_VERT);
      const fs = compileRibbonShader(gl, gl.FRAGMENT_SHADER, RIBBON_FRAG);
      program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      buffer = gl.createBuffer();
      uniforms.u_matrix = gl.getUniformLocation(program, "u_matrix");
      uniforms.u_color = gl.getUniformLocation(program, "u_color");
      uniforms.u_time = gl.getUniformLocation(program, "u_time");
      attribs.a_pos = gl.getAttribLocation(program, "a_pos");
      attribs.a_side = gl.getAttribLocation(program, "a_side");
    },
    render(gl, matrix) {
      if (!state.visible || !program || !buffer) return;
      if (dirty) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, positions || new Float32Array(0), gl.STATIC_DRAW);
        dirty = false;
      }
      if (!positions || positions.length === 0) return;
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      const stride = 16; // 4 floats: xyz + side
      gl.enableVertexAttribArray(attribs.a_pos);
      gl.vertexAttribPointer(attribs.a_pos, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(attribs.a_side);
      gl.vertexAttribPointer(attribs.a_side, 1, gl.FLOAT, false, stride, 12);
      gl.uniformMatrix4fv(uniforms.u_matrix, false, matrix);
      gl.uniform3f(uniforms.u_color, RIBBON_LIME[0], RIBBON_LIME[1], RIBBON_LIME[2]);
      gl.uniform1f(uniforms.u_time, performance.now() / 1000);
      // Draw over the 3D city: no depth test, no depth write, restore after.
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, positions.length / 4);
      gl.enable(gl.CULL_FACE);
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
    },
    onRemove(map, gl) {
      if (buffer) gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
      program = null;
      buffer = null;
      layerMap = null;
      positions = null;
    },
  };
}

// Ensure the ribbon layer exists, feed it the current route, and sync which
// route representation is live for the current camera pitch.
function updateRouteRibbon(map, ribbonRef, routeGeometry) {
  if (!map || typeof map.addLayer !== "function") return;
  let ribbon = ribbonRef.current;
  const alive =
    ribbon && typeof ribbon.setRoute === "function" && map.getLayer(RIBBON_LAYER_ID);
  if (!alive) {
    try {
      if (map.getLayer(RIBBON_LAYER_ID)) map.removeLayer(RIBBON_LAYER_ID);
    } catch {
      // Already gone (style swap); nothing to remove.
    }
    ribbon = createRouteRibbonLayer();
    ribbonRef.current = ribbon;
    try {
      // Sit just under the stop pins so numbered pins stay crisp on top.
      const before = map.getLayer("lokin-stop-cluster-halo")
        ? "lokin-stop-cluster-halo"
        : undefined;
      if (before) map.addLayer(ribbon, before);
      else map.addLayer(ribbon);
    } catch {
      ribbonRef.current = null;
      return;
    }
  }
  const coords = routeFeature(routeGeometry).geometry.coordinates;
  try {
    ribbon.setRoute(coords);
  } catch {
    // GL context not ready yet; the next update feeds it.
  }
  syncRouteRibbonVisibility(map, ribbonRef, map.getPitch());
}

// Pitched (3D) => ribbon on, ground line layers off. Flat => the reverse.
function syncRouteRibbonVisibility(map, ribbonRef, pitch) {
  if (!map || typeof map.getPitch !== "function") return;
  const threeD = Number(pitch) > RIBBON_PITCH_THRESHOLD;
  try {
    const ribbon = ribbonRef ? ribbonRef.current : null;
    if (ribbon && typeof ribbon.setVisible === "function") ribbon.setVisible(threeD);
  } catch {
    // Layer mid-rebuild; the next sync applies it.
  }
  for (const id of ROUTE_LAYER_IDS) {
    try {
      if (map.getLayer(id))
        map.setLayoutProperty(id, "visibility", threeD ? "none" : "visible");
    } catch {
      // Style mid-swap; the next sync applies it.
    }
  }
}

// FPS meter for the cinematic mode — the 30 FPS shipping gate, measured live.
function CinematicFpsMeter({ fullscreen = false, mapRef, showcaseRef }) {
  const [fps, setFps] = useState(0);
  useEffect(() => {
    let frames = 0;
    let raf = 0;
    let last = performance.now();
    // Gate sampling on the map actually rendering (gmp-steadychange
    // pattern): while the scene is idle the last reading holds instead of
    // counting vsync, so the number reflects render load.
    const mapActive = () => {
      if (document.hidden) return false;
      const map = mapRef?.current;
      if (!map) return true;
      try {
        return (
          map.isMoving() ||
          map.isZooming() ||
          map.isRotating() ||
          showcaseRef?.current === true
        );
      } catch {
        return true;
      }
    };
    const loop = (now) => {
      if (mapActive()) {
        frames += 1;
        if (now - last >= 500) {
          setFps(Math.round((frames * 1000) / (now - last)));
          frames = 0;
          last = now;
        }
      } else {
        // Idle or hidden tab: hold the last reading and restart the window
        // so a stale burst can't inflate the next sample.
        frames = 0;
        last = now;
      }
      raf = window.requestAnimationFrame(loop);
    };
    raf = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(raf);
  }, []);
  return (
    <div className={`absolute left-3 z-20 rounded-md border border-accent/30 bg-black/75 px-2 py-1 font-mono text-[10px] font-bold tracking-widest text-accent backdrop-blur ${fullscreen ? "top-[calc(env(safe-area-inset-top)+6.75rem)]" : "top-3"}`}>
      {fps} FPS
    </div>
  );
}

export default function LiveVectorMap({
  routeGeometry,
  deliveryStops = [],
  trafficHotspots = [],
  snappedPosition,
  perspective = false,
  followDriver = true,
  style = "dark-v11",
  style3d = true,
  quality = "balanced",
  heading = 0,
  speedMps = 0,
  resetRevision = 0,
  fullscreen = false,
  onReady,
  onUnavailable,
  cinematic: cinematicProp = null,
  onCinematicChange = null,
}) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);
  const beamRef = useRef(null);
  const ribbonRef = useRef(null);
  const poiLayerRef = useRef(null);
  const poiRefreshTimer = useRef(null);
  const poiIdleArmedRef = useRef(false);
  // Showcase orbit — native animation chain (Map3DElement flyCameraAround
  // pattern). One easeTo per orbit segment, chained on completion, supervised
  // at 500 ms cadence. Replaces the old per-frame setBearing/setPitch rAF loop
  // (3 camera writes + a full re-render every frame from JS). orbitTokenRef
  // invalidates a superseded chain; orbitActiveRef tells moveend handlers to
  // skip POI/extrusion churn for orbit segment ends.
  // Orbit-ownership state (Kendall's call 2026-09-27 — "orbit only when
  // stationary"): showcaseRef = the slow orbit currently owns the frame.
  const showcaseRef = useRef(false);
  // Path A perf (2026-09-27, Kendall: "Let's do path A"): terrain renders
  // ONLY for the parked showcase. This ref tracks whether terrain is
  // currently applied so the supervisor toggles it on state changes,
  // never every frame.
  const terrainForShowcaseRef = useRef(null);
  const stationarySinceRef = useRef(null);
  const orbitTokenRef = useRef(0);
  const orbitActiveRef = useRef(false);
  // Parked-flicker gate: the follow camera has been eased onto the driver at
  // least once. Until then every fix positions the camera, even a ~0 m one.
  const followCamInitRef = useRef(false);
  const animationRef = useRef(null);
  const routeRef = useRef(routeGeometry);
  const stopsRef = useRef(deliveryStops);
  const callbacksRef = useRef({ onReady, onUnavailable });
  const loadedRef = useRef(false);
  const interactingRef = useRef(false);
  const resumeTimerRef = useRef(null);
  const horizonGestureRef = useRef({ active: false, pointerId: null, startY: 0, startPitch: 78, startZoom: 16.6 });
  const preferredPitchRef = useRef(perspective ? 78 : 0);
  const styleRef = useRef(style);
  const style3dRef = useRef(style3d);
  const qualityRef = useRef(quality);
  const displayedRef = useRef({
    coordinate: normalizeCoordinate(snappedPosition?.coordinate),
    bearing: Number(heading || 0),
  });
  const motionRef = useRef(null);
  const lastAppliedRenderSampleRef = useRef(null);
  const [status, setStatus] = useState("loading");
  const [message, setMessage] = useState("");
  const [cameraPitch, setCameraPitch] = useState(perspective ? 78 : 0);
  // Cinematic art direction mode (locked 2026-09-25): dusk grade, real
  // terrain, warm haze, orbit camera, destination beam, FPS meter.
  // Defaults on in perspective view so the staged look is immediately visible.
  // Lifted 2026-09-29 (Kendall: 4D view and cinematic mode are separate): the
  // parent can own the state via cinematic/onCinematicChange props; otherwise
  // the internal state is used as before.
  const [cinematicInner, setCinematicInner] = useState(perspective);
  const cinematic = cinematicProp ?? cinematicInner;
  const setCinematic = onCinematicChange ?? setCinematicInner;
  const cinematicRef = useRef(perspective);
  cinematicRef.current = cinematic;
  // Honest retail data-service status: idle | loading | ready | error.
  const [retailStatus, setRetailStatus] = useState("idle");
  // Approach-alert mute (2026-11-17): silences the spoken hazard/zone warnings
  // that fire near voice-annotated records. Persists across map sessions via
  // localStorage so the driver's choice survives a route reload or app restart.
  const [approachMuted, setApproachMuted] = useState(
    () => { try { return localStorage.getItem("lokin:approachMuted") === "1"; } catch { return false; } }
  );
  useEffect(() => {
    try { localStorage.setItem("lokin:approachMuted", approachMuted ? "1" : "0"); } catch { /* private mode */ }
  }, [approachMuted]);

  routeRef.current = routeGeometry;
  stopsRef.current = deliveryStops;
  styleRef.current = style;
  style3dRef.current = style3d;
  qualityRef.current = quality;
  callbacksRef.current = { onReady, onUnavailable };

  // POI brand-mark anchors (Kendall's call 2026-09-27 — ship brand marks).
  // Anchors derive from the retail-extrusion OSM dataset (no second fetch):
  // named/brand-tagged buildings within 500 m of the route, ranked, max 12.
  function refreshPoiAnchors() {
    const map = mapRef.current;
    if (!map || !loadedRef.current || !map.isStyleLoaded()) return;
    const allowed =
      style3dRef.current && qualityRef.current !== "performance" && map.getZoom() >= POI_MIN_ZOOM;
    if (!allowed) {
      try {
        if (map.getLayer(POI_LAYER_ID)) map.removeLayer(POI_LAYER_ID);
      } catch {
        // Style mid-reload; nothing to remove.
      }
      poiLayerRef.current = null;
      return;
    }
    const routeCoords = routeFeature(routeRef.current)?.geometry?.coordinates || [];
    const driver =
      displayedRef.current.coordinate || normalizeCoordinate(snappedPosition?.coordinate);
    const anchors = getPoiAnchors(map, routeCoords, driver);
    let layer = poiLayerRef.current;
    if (!layer) {
      layer = createPoiAnchorLayer();
      poiLayerRef.current = layer;
    }
    layer.setAnchors(anchors);
    try {
      if (!map.getLayer(POI_LAYER_ID)) map.addLayer(layer);
    } catch {
      // Style mid-reload; the next style.load re-adds.
      poiLayerRef.current = null;
    }
  }

  function schedulePoiRefresh() {
    window.clearTimeout(poiRefreshTimer.current);
    const map = mapRef.current;
    // gmp-steadychange pattern: when the scene is mid-animation, refresh
    // once it settles instead of on a wall-clock guess. The flag keeps a
    // long animation from stacking idle listeners; the timed path below
    // still runs as a backstop.
    if (map && !poiIdleArmedRef.current) {
      try {
        if (map.isMoving() || map.isZooming() || map.isRotating()) {
          poiIdleArmedRef.current = true;
          map.once("idle", () => {
            poiIdleArmedRef.current = false;
            schedulePoiRefresh();
          });
          return;
        }
      } catch {
        // Fall through to the timed refresh.
      }
    }
    poiRefreshTimer.current = window.setTimeout(() => {
      refreshPoiAnchors();
    }, 900);
  }

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return undefined;
    let disposed = false;
    let startupTimer = null;
    let map = null;
    let forceFullHeightFn = null;
    let fullHeightTimer = null;
    // Proximity-gated landmark loading + deferred Overpass extrusion cleanup.
    let landmarkMoveEndHandler = null;
    let idleEnhanceId = null;
    let idleEnhanceTimer = null;
    // ResizeObserver for the map container (assigned in start(), torn down in
    // the cleanup below — so it must live in this effect's scope).
    let containerObserver = null;
    let containerResizeFrame = 0;
    // Honest retail data-service status (error pill, auto-retrying).
    const offRetailStatus = retailExtrusion.onStatus(setRetailStatus);

    async function start() {
      // Startup watchdog FIRST: the map_config fetch below can hang
      // indefinitely (the invoke has no client-side timeout), so the timer
      // must be armed before any await — never after it.
      let timedOut = false;
      startupTimer = window.setTimeout(() => {
        if (disposed || loadedRef.current) return;
        timedOut = true;
        map?.remove();
        mapRef.current = null;
        setStatus("fallback");
        callbacksRef.current.onUnavailable?.("Live map startup exceeded 10 seconds");
      }, 10000);
      try {
        const response = await base44LiveFunctions.functions.invoke("navigation-engine", { action: "map_config" });
        const config = response?.data?.map_config;
        const accessToken = String(config?.access_token || "").trim();
        if (!accessToken.startsWith("pk.")) {
          throw new Error("A restricted Mapbox public token is required for live vector navigation");
        }
        // A late-resolving config after the watchdog fired must not build a
        // map behind the fallback UI.
        if (disposed || timedOut || !containerRef.current) return;

        mapboxgl.accessToken = accessToken;
        const initial = normalizeCoordinate(snappedPosition?.coordinate)
          || normalizeCoordinate(routeRef.current?.coordinates?.[0])
          || [-76.0528, 36.8529];

        map = new mapboxgl.Map({
          container: containerRef.current,
          style: styleUrl(style),
          center: initial,
          zoom: snappedPosition?.coordinate ? (perspective ? 16.6 : 16.8) : 13,
          bearing: Number(heading || 0),
          pitch: perspective ? 78 : 0,
          antialias: false, // Path A perf (2026-09-27): MSAA off — invisible at 2x+ density
          // Path A perf (2026-09-27): cap render resolution at 2x (was uncapped 3x on his iPhone)
          pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
          attributionControl: false,
          renderWorldCopies: false,
          fadeDuration: 0,
          maxPitch: 80,
          minPitch: 0,
          minZoom: 2,
          maxZoom: 19,
          cooperativeGestures: false,
        });
        mapRef.current = map;
        map.addControl(new mapboxgl.AttributionControl({ compact: true }), "bottom-right");

        // Keep the GL canvas matched to its container. The native shell's
        // WKWebView does not reliably fire window resize when the container
        // size changes (launch layout, rotation, safe-area shifts), which can
        // leave the map rendered as a small strip. A ResizeObserver on the
        // container is the authoritative signal (assigned to the effect-scope
        // containerObserver declared above, torn down in the cleanup).
        //
        // Belt-and-suspenders for the native shell: CSS inset-0 has failed to
        // size the container in TestFlight (Builds 24-26 rendered a ~120px
        // strip). Force the container to the visual viewport height via JS
        // and re-assert on window resize/orientationchange. This bypasses any
        // CSS containing-block issue in the WKWebView shell.
        const forceFullHeight = () => {
          try {
            const el = containerRef.current;
            if (!el) return;
            const h = window.innerHeight || document.documentElement.clientHeight || 0;
            const w = window.innerWidth || document.documentElement.clientWidth || 0;
            if (h > 0) el.style.height = `${h}px`;
            if (w > 0) el.style.width = `${w}px`;
            if (mapRef.current) mapRef.current.resize();
          } catch {
            // Non-fatal; Mapbox window-resize tracking remains.
          }
        };
        forceFullHeightFn = forceFullHeight;
        forceFullHeight();
        window.addEventListener("resize", forceFullHeight);
        window.addEventListener("orientationchange", forceFullHeight);
        // Re-assert shortly after init in case layout settles late.
        fullHeightTimer = window.setTimeout(forceFullHeight, 500);
        try {
          const containerEl = containerRef.current;
          if (containerEl && typeof ResizeObserver !== "undefined") {
            // Resize on the next frame: resizing inside the callback changes layout
            // mid-delivery and raises "ResizeObserver loop" errors.
            containerObserver = new ResizeObserver(() => {
              cancelAnimationFrame(containerResizeFrame);
              containerResizeFrame = requestAnimationFrame(() => {
                try {
                  if (mapRef.current) mapRef.current.resize();
                } catch {
                  // Map may be mid-teardown; the next observation retries.
                }
              });
            });
            containerObserver.observe(containerEl);
          }
        } catch {
          // ResizeObserver unavailable; Mapbox's window-resize tracking remains.
        }

        const markerElement = createDriverMarker();
        markerRef.current = new mapboxgl.Marker({
          element: markerElement,
          anchor: "center",
          rotationAlignment: "map",
          pitchAlignment: "map",
        }).setLngLat(initial).setRotation(Number(heading || 0)).addTo(map);

        const markInteraction = () => {
          interactingRef.current = true;
          window.clearTimeout(resumeTimerRef.current);
        };
        const scheduleResume = () => {
          window.clearTimeout(resumeTimerRef.current);
          resumeTimerRef.current = window.setTimeout(() => {
            interactingRef.current = false;
          }, 4500);
        };
        map.on("dragstart", markInteraction);
        map.on("rotatestart", (event) => {
          if (event?.originalEvent) markInteraction();
        });
        map.on("pitchstart", (event) => {
          if (event?.originalEvent) markInteraction();
        });
        map.on("zoomstart", (event) => {
          if (event?.originalEvent) markInteraction();
        });
        map.on("moveend", scheduleResume);
        map.on("moveend", () => {
          if (disposed) return;
          // Showcase orbit segments end with a moveend too — skip the
          // POI/extrusion churn for those; the frame is decorative.
          if (orbitActiveRef.current) return;
          retailExtrusion.refresh(map.getBounds());
          schedulePoiRefresh();
        });
        map.on("pitch", (event) => {
          const nextPitch = clamp(map.getPitch(), 0, 80);
          // Pitched 3D => neon ribbon over the buildings; flat => ground lines.
          syncRouteRibbonVisibility(map, ribbonRef, nextPitch);
          if (!event?.originalEvent) return; // programmatic pitch (showcase orbit) must not move the PULL HORIZON pill
          setCameraPitch(nextPitch);
          preferredPitchRef.current = nextPitch;
        });

        map.on("style.load", () => {
          if (disposed) return;
          configureImmersiveStyle(map, styleRef.current);
          addNavigationLayers(map, routeRef.current);
          updateRouteRibbon(map, ribbonRef, routeRef.current);
          addDeliveryStopLayers(map, stopsRef.current);
          retailExtrusion.reapplyAfterStyleLoad();
          if (style3dRef.current && qualityRef.current !== "performance") {
            meshBuilder.alignWithRoute(routeRef.current);
          }
          applyDuskTreatment(map, isAerialStyle(styleRef.current));
          applyCinematicGrade(map, cinematicRef.current, styleRef.current);
          terrainForShowcaseRef.current = cinematicRef.current ? true : null; // Path A perf sync
          updateDestinationBeam(map, beamRef, routeRef.current, stopsRef.current);
          refreshPoiAnchors();
          // Re-pin once the first frame is idle: at style.load the 3D
          // buildings may not be rendered yet, so the roof-height sample can
          // miss. Idle guarantees the extrusion is on screen.
          map.once("idle", () => {
            if (disposed) return;
            updateDestinationBeam(map, beamRef, routeRef.current, stopsRef.current);
            // Same reason: the extrusion source is fully populated at idle,
            // so the anchor query sees every named building.
            refreshPoiAnchors();
          });
          if (!loadedRef.current) {
            loadedRef.current = true;
            window.clearTimeout(startupTimer);
            setStatus("ready");
            callbacksRef.current.onReady?.();
          }
        });

        map.on("load", () => {
          if (disposed) return;
          mapArchitect.map = map;
          baggz247Master.map = map;
          baggz247Master.registerSignatureLandmarks();
          baggz247Master.registerBatch2Landmarks();
          baggz247Master.registerBatch3Landmarks();
          baggz247Master.registerCityModels();
          baggz247Master.startAnimatedTraffic();
          // Proximity-gated landmark loading (global-readiness fix): the
          // register* calls above only queue definitions now. Fetch the GLBs
          // near the camera (plus the last session's viewport) immediately;
          // more load as the camera moves. The signature + city models no
          // longer all fetch at map init.
          const placeNearbyLandmarks = () => {
            if (disposed) return;
            const c = map.getCenter();
            baggz247Master.placeLandmarksNear(c.lng, c.lat);
            baggz247Master.persistLandmarkView(c.lng, c.lat);
          };
          placeNearbyLandmarks();
          // Returning session: the last viewport's landmarks place immediately
          // (GLB bytes come from the browser HTTP cache).
          baggz247Master.placeLandmarksNearLastView();
          map.on("moveend", placeNearbyLandmarks);
          landmarkMoveEndHandler = placeNearbyLandmarks;
          meshBuilder.map = map;
          if (style3dRef.current && qualityRef.current !== "performance") {
            mapArchitect.enable3DBuildings();
            mapArchitect.enable3DLandmarks();
            mapArchitect.setQuality(qualityRef.current);
            // Deferred off the init path (global-readiness fix): the Overpass
            // volunteer API is queried on idle with silent fallback if it is
            // unreachable — map init never waits on it.
            const enhanceArea = () => {
              if (disposed) return;
              try {
                baggz247Master.enhanceVisibleArea(map.getBounds());
              } catch {
                /* silent fallback: the base 3D map stands on its own */
              }
            };
            if (typeof window.requestIdleCallback === "function") {
              idleEnhanceId = window.requestIdleCallback(enhanceArea, { timeout: 12000 });
            } else {
              idleEnhanceTimer = window.setTimeout(enhanceArea, 2000);
            }
            meshBuilder.startAnimations();
          }
          retailExtrusion.map = map;
          retailExtrusion.setEnabled(style3dRef.current && qualityRef.current !== "performance");
        });

        map.on("error", (event) => {
          if (disposed || loadedRef.current) return;
          const reason = event?.error?.message || "Live vector map failed to initialize";
          setMessage(reason);
        });
      } catch (error) {
        if (disposed || timedOut) return;
        const reason = error?.response?.data?.error || error?.message || "Live vector map is unavailable";
        setMessage(reason);
        setStatus("fallback");
        callbacksRef.current.onUnavailable?.(reason);
      }
    }

    start();
    return () => {
      disposed = true;
      offRetailStatus?.();
      window.clearTimeout(startupTimer);
      window.clearTimeout(resumeTimerRef.current);
      if (landmarkMoveEndHandler && map) {
        try { map.off("moveend", landmarkMoveEndHandler); } catch { /* map may be gone */ }
      }
      if (idleEnhanceId != null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleEnhanceId);
      }
      window.clearTimeout(idleEnhanceTimer);
      if (animationRef.current != null) window.cancelAnimationFrame(animationRef.current);
      orbitTokenRef.current += 1; // kill any showcase orbit chain
      orbitActiveRef.current = false;
      markerRef.current?.remove();
      markerRef.current = null;
      beamRef.current?.remove?.();
      beamRef.current = null;
      removeDestinationBeamLayers(map);
      try {
        if (map?.getLayer(POI_LAYER_ID)) map.removeLayer(POI_LAYER_ID);
      } catch {
        // Map already torn down.
      }
      poiLayerRef.current = null;
      window.clearTimeout(poiRefreshTimer.current);
      mapArchitect.destroy();
      baggz247Master.destroy();
      meshBuilder.destroy();
      retailExtrusion.destroy();
      try {
        if (containerObserver) containerObserver.disconnect();
      } catch {
        // Observer already gone.
      }
      cancelAnimationFrame(containerResizeFrame);
      if (forceFullHeightFn) {
        window.removeEventListener("resize", forceFullHeightFn);
        window.removeEventListener("orientationchange", forceFullHeightFn);
      }
      window.clearTimeout(fullHeightTimer);
      map?.remove();
      mapRef.current = null;
      loadedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    const apply = () => {
      addNavigationLayers(map, routeGeometry);
      updateRouteRibbon(map, ribbonRef, routeGeometry);
      updateDestinationBeam(map, beamRef, routeGeometry, deliveryStops);
      refreshPoiAnchors();
      if (style3dRef.current && qualityRef.current !== "performance") {
        meshBuilder.alignWithRoute(routeGeometry);
      }
    };
    if (map.isStyleLoaded()) apply();
    else map.once("style.load", apply);
  }, [routeGeometry, deliveryStops]);

  // Living route glow (2026-09-27): the halo breathes on a slow sine so the
  // lime line feels alive and easier to follow while driving. Only the glow
  // layer's opacity eases (0.5–0.8); the solid core and casing never change.
  // Paint ticks are throttled to ~11 Hz so the pulse costs no meaningful FPS
  // against the Path A perf budget, and it self-heals across route rebuilds
  // because it re-checks the layer every tick.
  useEffect(() => {
    if (status !== "ready") return undefined;
    let raf = 0;
    let lastPaint = 0;
    const pulse = (now) => {
      raf = window.requestAnimationFrame(pulse);
      const map = mapRef.current;
      if (!map) return;
      if (now - lastPaint < 90) return;
      lastPaint = now;
      if (!map.getLayer("lokin-live-route-glow")) return;
      const opacity = 0.65 + 0.15 * Math.sin((now / 1000) * 2.4);
      try {
        map.setPaintProperty("lokin-live-route-glow", "line-opacity", opacity);
      } catch {
        // Style mid-swap; the next tick re-applies.
      }
    };
    raf = window.requestAnimationFrame(pulse);
    return () => window.cancelAnimationFrame(raf);
  }, [status]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    const apply = () => addDeliveryStopLayers(map, deliveryStops);
    if (map.isStyleLoaded()) apply();
    else map.once("style.load", apply);
  }, [deliveryStops]);

  // Traffic-delay hotspot pins (2026-10-08): red for frequent delay areas
  // (2+ reports), amber for occasional ones. Data comes from the driver's
  // own TrafficLog via useTrafficHotspots in RoadMatchedMap.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    const apply = () => addTrafficHotspotLayers(map, trafficHotspots);
    if (map.isStyleLoaded()) apply();
    else map.once("style.load", apply);
  }, [trafficHotspots]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    mapArchitect.setQuality(!style3d ? "performance" : quality);
    retailExtrusion.setEnabled(style3d && quality !== "performance");
    refreshPoiAnchors();
  }, [style3d, quality]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    const nextUrl = styleUrl(style);
    map.setStyle(nextUrl, { diff: true });
    // Diff updates keep custom layers, but the dusk treatment must follow the
    // new style's layer stack, so re-apply once the style settles.
    map.once("styledata", () => {
      const live = mapRef.current;
      if (!live) return;
      applyDuskTreatment(live, isAerialStyle(style));
      applyCinematicGrade(live, cinematicRef.current, style);
      terrainForShowcaseRef.current = cinematicRef.current ? true : null; // Path A perf sync
    });
  }, [style]);

  // Cinematic mode: the slow orbit owns the frame ONLY while the driver is
  // stationary (Kendall's call 2026-09-27 — "orbit only when stationary").
  // Driving (>2 m/s): the heading-locked follow camera owns the frame, no
  // bearing drift. Stationary for 6 s: the orbit eases in. Arrival freezes
  // the drive framing. Dead-reckoned fixes never advance the stationary
  // timer. The orbit still pauses while the user is interacting, and yields
  // to the normal follow camera the moment cinematic mode is switched off.
  const DRIVE_SPEED_MPS = 2;
  const SHOWCASE_STATIONARY_MS = 6000;
  const ORBIT_STEP_DEG = 30;
  const ORBIT_STEP_MS = 12500; // 30° @ 2.4°/s — the old orbit's rate
  const ORBIT_PITCH = 70;
  const ORBIT_PITCH_WOBBLE = 5;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    applyCinematicGrade(map, cinematic, styleRef.current);
    syncRouteRibbonVisibility(map, ribbonRef, map.getPitch());
    // Path A perf: the grade turns terrain on; the supervisor below clears
    // it on the first driving frame and restores it for the parked showcase.
    terrainForShowcaseRef.current = cinematic ? true : null;
    // Stop any running orbit chain.
    orbitTokenRef.current += 1;
    orbitActiveRef.current = false;
    showcaseRef.current = false;
    stationarySinceRef.current = null;
    if (!cinematic) return undefined;

    const killOrbitChain = () => {
      if (!orbitActiveRef.current) return;
      orbitTokenRef.current += 1; // invalidate; the moveend handler stays dead
      orbitActiveRef.current = false;
      showcaseRef.current = false;
      try {
        map.stop(); // also fires moveend, but the token is already bumped
      } catch {
        // Map mid-teardown; the token bump already killed the chain.
      }
    };

    const driverStationary = () => {
      if (status === "arrived") return false;
      const raw = lastAppliedRenderSampleRef.current?.speed_mps;
      const speed = Number(raw);
      // Kendall 2026-09-27: unknown speed (null/NaN — iOS often withholds
      // coords.speed) must NEVER read as parked. Hold the follow camera
      // instead of easing into the orbit on a guess.
      if (raw == null || !Number.isFinite(speed)) return false;
      return speed <= DRIVE_SPEED_MPS;
    };

    // One native easeTo per orbit segment, chained on completion
    // (Map3DElement flyCameraAround pattern). The old design ran a 60 fps
    // rAF issuing setCenter + setBearing + setPitch every frame.
    const chainOrbitSegment = (token, blendIn) => {
      const live = mapRef.current;
      if (!live || orbitTokenRef.current !== token) return;
      if (interactingRef.current || !driverStationary()) {
        // Yield: user gesture, driver moving, or arrived. The supervisor
        // restarts the chain when conditions hold again.
        orbitActiveRef.current = false;
        showcaseRef.current = false;
        return;
      }
      // Flag BEFORE setCenter: setCenter is a jumpTo and fires moveend
      // synchronously, and the moveend handlers must see the orbit as active.
      orbitActiveRef.current = true;
      showcaseRef.current = true;
      const driver = displayedRef.current.coordinate;
      if (driver) live.setCenter(driver); // re-pin before the segment
      const pitch = ORBIT_PITCH + Math.sin(performance.now() / 3200) * ORBIT_PITCH_WOBBLE;
      live.easeTo({
        bearing: live.getBearing() + ORBIT_STEP_DEG,
        pitch,
        duration: blendIn ? Math.round(ORBIT_STEP_MS * 1.4) : ORBIT_STEP_MS,
        easing: blendIn ? (t) => t * t * (3 - 2 * t) : (t) => t,
        essential: true,
      });
      live.once("moveend", () => {
        if (orbitTokenRef.current !== token) return; // superseded
        orbitActiveRef.current = false;
        if (interactingRef.current || !driverStationary()) {
          showcaseRef.current = false;
          return;
        }
        chainOrbitSegment(token, false);
      });
    };

    // A user grab mid-segment must kill the chain immediately — the
    // supervisor only polls at 500 ms. dragstart is user-only (our easeTo
    // never fires it); the zoomstart guard keeps programmatic zooms safe.
    const onUserTakeover = (event) => {
      if (event && "originalEvent" in event && !event.originalEvent) return;
      killOrbitChain();
    };
    map.on("dragstart", onUserTakeover);
    map.on("zoomstart", onUserTakeover);

    // Supervisor at 500 ms — not 60 fps. Starts the chain after the 6 s
    // stationary grace; yields the moment the driver moves, arrives, or the
    // user grabs the map.
    const supervisor = window.setInterval(() => {
      const live = mapRef.current;
      if (!live || !cinematicRef.current) return;
      if (!driverStationary()) {
        stationarySinceRef.current = null;
        // Path A perf: terrain is parked-showcase only — drop it while driving.
        if (terrainForShowcaseRef.current !== false) {
          try { live.setTerrain(null); } catch { /* nothing to clear */ }
          terrainForShowcaseRef.current = false;
        }
        killOrbitChain();
        return;
      }
      if (interactingRef.current) {
        killOrbitChain(); // user gesture: pause the chain, leave terrain as-is
        return;
      }
      if (lastAppliedRenderSampleRef.current?.dead_reckoned === true) return;
      if (stationarySinceRef.current == null) stationarySinceRef.current = performance.now();
      if (performance.now() - stationarySinceRef.current < SHOWCASE_STATIONARY_MS) return;
      // Parked 6 s+ — restore terrain for the showcase orbit (Path A perf).
      if (terrainForShowcaseRef.current !== true) {
        try { live.setTerrain({ source: TERRAIN_SOURCE, exaggeration: 1.15 }); } catch { /* DEM unavailable */ }
        terrainForShowcaseRef.current = true;
      }
      if (!orbitActiveRef.current) chainOrbitSegment(orbitTokenRef.current, true);
    }, 500);

    return () => {
      window.clearInterval(supervisor);
      map.off("dragstart", onUserTakeover);
      map.off("zoomstart", onUserTakeover);
      orbitTokenRef.current += 1;
      orbitActiveRef.current = false;
      showcaseRef.current = false;
      stationarySinceRef.current = null;
      try {
        map.stop();
      } catch {
        // Map mid-teardown; nothing to stop.
      }
    };
  }, [cinematic, status]);

  useEffect(() => {
    const target = normalizeCoordinate(snappedPosition?.coordinate);
    const marker = markerRef.current;
    if (!target || !marker) return undefined;
    if (!shouldAcceptNavigationSample(snappedPosition, lastAppliedRenderSampleRef.current)) return undefined;
    lastAppliedRenderSampleRef.current = snappedPosition;

    const now = performance.now();
    const fromCoordinate = displayedRef.current.coordinate || target;
    const fromBearing = Number(displayedRef.current.bearing || heading || 0);
    const targetBearing = shortestBearing(fromBearing, heading);
    const duration = rendererInterpolationBudgetMs(snappedPosition);

    motionRef.current = {
      fromCoordinate,
      targetCoordinate: target,
      fromBearing,
      targetBearing,
      startedAt: now,
      duration,
    };

    if (animationRef.current != null) window.cancelAnimationFrame(animationRef.current);
    const tick = (time) => {
      const motion = motionRef.current;
      if (!motion || !markerRef.current) return;
      const linear = clamp((time - motion.startedAt) / motion.duration, 0, 1);
      const eased = linear * linear * (3 - 2 * linear);
      const coordinate = interpolateCoordinate(motion.fromCoordinate, motion.targetCoordinate, eased);
      const bearing = lerp(motion.fromBearing, motion.targetBearing, eased);
      displayedRef.current = { coordinate, bearing };
      markerRef.current.setLngLat(coordinate).setRotation(bearing);

      if (linear < 1) {
        animationRef.current = window.requestAnimationFrame(tick);
      } else {
        animationRef.current = null;
      }
    };
    animationRef.current = window.requestAnimationFrame(tick);

    const map = mapRef.current;
    if (map && loadedRef.current && followDriver && !interactingRef.current && (!cinematicRef.current || !showcaseRef.current)) {
      // 4D cinematic follow: default zoom ~16.5 with a slight speed-based pull-back.
      // Suppressed while the showcase orbit owns the frame — in cinematic mode the
      // follow cam drives while moving (orbit only when stationary), the orbit
      // takes over after 6 s stopped.
      const targetZoom = perspective
        ? clamp(16.8 - Math.max(0, Number(speedMps || 0)) * 0.012, 16.0, 16.8)
        : clamp(17.1 - Math.max(0, Number(speedMps || 0)) * 0.015, 16.1, 17.1);
      // Parked-flicker gate (2026-09-27): GPS fixes keep arriving ~1 Hz while
      // stationary, and every one re-eased the camera a few centimeters. The
      // camera never settled, and with fadeDuration 0 the basemap house-number
      // labels popped in/out instead of cross-fading — "numbers flickering".
      // Skip the camera update unless the driver actually moved or the frame
      // changed. The driver marker above still interpolates every fix.
      let camMoved = true;
      if (followCamInitRef.current) {
        const cur = map.getCenter();
        const kx = 111320 * Math.cos((target[1] * Math.PI) / 180);
        const movedM = Math.hypot((target[0] - cur.lng) * kx, (target[1] - cur.lat) * 111320);
        let dBear = Math.abs(Number(heading || 0) - map.getBearing()) % 360;
        if (dBear > 180) dBear = 360 - dBear;
        const dZoom = Math.abs(map.getZoom() - targetZoom);
        camMoved = movedM >= 2 || dBear >= 2 || dZoom >= 0.05;
      }
      if (camMoved) {
        followCamInitRef.current = true;
        map.easeTo({
          center: target,
          offset: driverLockOffset(map, perspective),
          zoom: targetZoom,
          bearing: Number(heading || 0),
          pitch: perspective ? preferredPitchRef.current : 0,
          duration,
          easing: (value) => value * value * (3 - 2 * value),
          essential: true,
        });
      }
    }

    return () => {
      if (animationRef.current != null) {
        window.cancelAnimationFrame(animationRef.current);
        animationRef.current = null;
      }
    };
  }, [
    snappedPosition?.coordinate?.[0],
    snappedPosition?.coordinate?.[1],
    snappedPosition?.timestamp,
    snappedPosition?.seq,
    heading,
    perspective,
    followDriver,
    speedMps,
  ]);

  useEffect(() => {
    const map = mapRef.current;
    const coordinate = normalizeCoordinate(displayedRef.current.coordinate || snappedPosition?.coordinate);
    if (!map || !coordinate || !loadedRef.current) return;
    interactingRef.current = false;
    preferredPitchRef.current = perspective ? 78 : 0;
    setCameraPitch(preferredPitchRef.current);
    window.clearTimeout(resumeTimerRef.current);
    // Parabolic fly-to (Map3DElement flyCameraTo pattern): the swoop reads as
    // cinematic; the old linear easeTo snapped the frame.
    map.flyTo({
      center: coordinate,
      offset: driverLockOffset(map, perspective),
      zoom: perspective ? 16.6 : 17,
      bearing: perspective ? Number(heading || 0) : 0,
      pitch: perspective ? 78 : 0,
      duration: 1400,
      curve: 1.42,
      essential: true,
    });
  }, [resetRevision]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current || followDriver) return;
    const coordinates = routeFeature(routeGeometry).geometry.coordinates;
    if (coordinates.length < 2) return;
    const bounds = coordinates.reduce(
      (result, coordinate) => result.extend(coordinate),
      new mapboxgl.LngLatBounds(coordinates[0], coordinates[0]),
    );
    map.fitBounds(bounds, { padding: 64, duration: 650, maxZoom: 16.5 });
  }, [followDriver, routeGeometry]);

  function beginHorizonGesture(event) {
    const map = mapRef.current;
    if (!perspective || !map || !loadedRef.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    window.clearTimeout(resumeTimerRef.current);
    interactingRef.current = true;
    horizonGestureRef.current = {
      active: true,
      pointerId: event.pointerId,
      startY: event.clientY,
      startPitch: map.getPitch(),
      startZoom: map.getZoom(),
    };
  }

  function moveHorizonGesture(event) {
    const map = mapRef.current;
    const gesture = horizonGestureRef.current;
    if (!map || !gesture.active || gesture.pointerId !== event.pointerId) return;
    event.preventDefault();
    const deltaY = event.clientY - gesture.startY;
    const nextPitch = clamp(gesture.startPitch + deltaY * 0.32, 20, 80);
    const nextZoom = clamp(gesture.startZoom - (nextPitch - gesture.startPitch) * 0.012, 15.8, 19);
    preferredPitchRef.current = nextPitch;
    setCameraPitch(nextPitch);
    map.jumpTo({ pitch: nextPitch, zoom: nextZoom });
  }

  function endHorizonGesture(event) {
    const gesture = horizonGestureRef.current;
    if (!gesture.active || gesture.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    horizonGestureRef.current = { ...gesture, active: false, pointerId: null };
    window.clearTimeout(resumeTimerRef.current);
    resumeTimerRef.current = window.setTimeout(() => {
      interactingRef.current = false;
    }, 900);
  }

  return (
    <div className="absolute inset-0">
      <div ref={containerRef} className="absolute inset-0" aria-label="LOKIN live vector navigation map" />
      {perspective && status === "ready" && (
        <button
          type="button"
          aria-label="Pull down or push up to adjust the horizon"
          // Fullscreen (TestFlight) has the app header overlaid at the top —
          // drop below it there; the embedded card keeps the tighter offset.
          className={`absolute left-1/2 z-20 -translate-x-1/2 touch-none select-none rounded-full border border-accent/30 bg-black/75 px-3 py-2 text-[9px] font-extrabold tracking-[0.12em] text-accent shadow-lg backdrop-blur active:border-primary/60 active:text-primary ${fullscreen ? "top-[calc(env(safe-area-inset-top)+4rem)]" : "top-24"}`}
          onPointerDown={beginHorizonGesture}
          onPointerMove={moveHorizonGesture}
          onPointerUp={endHorizonGesture}
          onPointerCancel={endHorizonGesture}
        >
          <span className="mr-1.5 inline-block h-1 w-6 rounded-full bg-primary/80 align-middle" />
          PULL HORIZON · {Math.round(cameraPitch)}°
        </button>
      )}
      {status === "ready" && (
        <button
          type="button"
          aria-label={cinematic ? "Turn off cinematic camera" : "Turn on cinematic camera"}
          onClick={() => setCinematic((value) => !value)}
          // Sits below the GPS header on the LEFT — the right edge is crowded
          // (4D toggle, night/aerial control) and kept swallowing it.
          // In fullscreen (TestFlight) the app header is overlaid at the top
          // (back + LOKIN buttons, z-50), so the toggle drops below it using
          // the device safe area; the embedded card keeps the fixed offset.
          className={`absolute left-3 z-20 rounded-full border px-3 py-2 text-[9px] font-extrabold tracking-[0.12em] shadow-lg backdrop-blur transition-colors ${fullscreen ? "top-[calc(env(safe-area-inset-top)+4rem)]" : "top-[76px]"} ${
            cinematic
              ? "border-accent/60 bg-accent/20 text-accent"
              : "border-white/20 bg-black/75 text-white/70"
          }`}
        >
          CINEMATIC {cinematic ? "ON" : "OFF"}
        </button>
      )}
      {cinematic && status === "ready" && <CinematicFpsMeter fullscreen={fullscreen} mapRef={mapRef} showcaseRef={showcaseRef} />}
      {/* GPS voice annotation (SPEC-002 section 6): mic button + provisional
          DRIVER_REPORTED annotations. Only new chrome on the map surface. */}
      {status === "ready" && (
        <button
          type="button"
          aria-label={approachMuted ? "Unmute approach alerts" : "Mute approach alerts"}
          aria-pressed={approachMuted}
          onClick={() => setApproachMuted((m) => !m)}
          className="absolute right-3 bottom-[calc(8.6rem+env(safe-area-inset-bottom))] z-30 flex h-12 w-12 items-center justify-center rounded-full border border-white/20 bg-black/85 text-white/80 shadow-lg backdrop-blur active:scale-95"
        >
          {approachMuted ? <VolumeX className="h-5 w-5 text-white/55" /> : <Volume2 className="h-5 w-5 text-accent" />}
        </button>
      )}
      {status === "ready" && (
        <>
          <GpsVoiceAnnotation
            mapRef={mapRef}
            coordinate={normalizeCoordinate(snappedPosition?.coordinate)}
          />
          {/* Approach alerts (2026-11-17): one spoken warning when closing on a
              voice-annotated Hazard/DeliveryZone. Lives on the live vector map
              so it fires in both navigation and free-roam. */}
          <GpsApproachAlert
            latitude={normalizeCoordinate(snappedPosition?.coordinate)?.[1]}
            longitude={normalizeCoordinate(snappedPosition?.coordinate)?.[0]}
            muted={approachMuted}
          />
        </>
      )}
      {status === "loading" && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#111820]">
          <div className="flex items-center gap-2 text-xs font-semibold text-accent">
            <Layers3 className="h-4 w-4 animate-pulse" />
            STARTING LIVE VECTOR MAP
          </div>
        </div>
      )}
      {status === "fallback" && message && (
        <div className="absolute inset-x-4 top-4 z-10 rounded-xl border border-amber-300/25 bg-black/85 px-3 py-2 text-center text-[10px] text-amber-200">
          {message}
        </div>
      )}
      {retailStatus === "error" && (
        <div className="absolute inset-x-4 top-16 z-10 rounded-xl border border-amber-300/25 bg-black/85 px-3 py-2 text-center text-[10px] text-amber-200">
          Store map data unavailable · retrying
        </div>
      )}
    </div>
  );
}