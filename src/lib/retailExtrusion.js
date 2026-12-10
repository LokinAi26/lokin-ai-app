// Retail building extrusions — real store buildings in 3D.
//
// Data: OpenStreetMap building footprints with retail/commercial tags
// (plus medical/finance/fuel amenities since 2026-12-09 — see
// buildOverpassQuery and categoryOf for the label color-coding data).
// Primary source is a STATIC local cache (public/data/retail-cache.geojson),
// built from real OSM data by scripts/build-retail-cache.py — the layer draws
// instantly from it and never depends on a live map-data service at view time.
// A live Overpass fetch still runs silently in the background as the freshness
// source; when it succeeds it replaces the cached view, when it fails the
// cached buildings stay on the map with no error noise. Rendered as a Mapbox
// fill-extrusion layer so strip malls and storefronts that Mapbox's own 3D
// buildings leave flat get real mass, plus a symbol layer that labels the
// buildings carrying real OSM name/brand tags — the layer never invents a
// building or a store name.
//
// Honest-data rules: footprints and heights come from OSM tags only. A missing
// height tag falls back to a documented 7 m retail estimate — the layer never
// invents a building that is not in the OSM response.
//
// Performance guards: zoom-gated (>= 13.5), debounced on moveend, in-memory
// cell cache (geometry is too large for localStorage), hard cap on building
// count, 30 s Overpass deadline, and fully disabled in "performance" quality.

const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const OVERPASS_TIMEOUT_MS = 30000;
// Retry schedule across endpoints: primary -> fallback -> primary, then stop.
// The layer never invents data; when every attempt fails it reports an honest
// error status instead of failing silently.
const RETRY_DELAYS_MS = [2000, 5000];
const AUTO_RETRY_MS = 45000;
const MAX_BUILDINGS = 350;
const STATIC_VIEWPORT_CAP = 1200; // static-cache features drawn per viewport (named first)
const MIN_ZOOM = 13.5;
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CELLS = 12;
const DEBOUNCE_MS = 900;
const REFETCH_MOVE_M = 300;
const DEFAULT_RETAIL_HEIGHT_M = 7;
const LEVEL_HEIGHT_M = 3.4;

const SOURCE_ID = "lokin-retail-buildings";
const LAYER_ID = "lokin-retail-extrusions";
const LABEL_LAYER_ID = "lokin-retail-labels";
// Labels appear a touch closer than the extrusions so they never clutter
// the mid-zoom view — the buildings arrive first, names follow.
const LABEL_MIN_ZOOM = 14.5;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function haversineMeters(a, b) {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLon / 2);
  const h = s1 * s1 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * s2 * s2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function cellKey(lat, lon) {
  // ~500 m grid cells keep nearby pans on the same cache entry.
  return `${Math.round(lat * 200)}:${Math.round(lon * 200)}`;
}

function parseHeight(tags) {
  const raw = tags?.height;
  if (typeof raw === "string") {
    const m = parseFloat(raw.replace(/[^0-9.]/g, ""));
    if (Number.isFinite(m) && m > 0) {
      // OSM height is meters by convention, but US mappers sometimes tag
      // feet (37' or 37 ft) — convert so a KFC never renders 37 m tall.
      const meters = /'|ft|feet/i.test(raw) ? m * 0.3048 : m;
      return Math.min(meters, 60);
    }
  }
  const levels = parseFloat(tags?.["building:levels"]);
  if (Number.isFinite(levels) && levels > 0) return Math.min(levels * LEVEL_HEIGHT_M, 60);
  return DEFAULT_RETAIL_HEIGHT_M;
}

function ringAreaDeg2(ring) {
  // Shoelace in degree space — only used to drop slivers, not for display.
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(sum / 2);
}

// Business category for the POI label color-coding (Kendall 2026-12-09:
// hospital blue, restaurant orange, bank gold, grocery purple). Derived
// ONLY from real OSM tags, with the precedence amenity → shop → building
// use. Returns "" when the tags carry no classifiable use — the label
// then keeps the neutral LOKIN-green treatment. Never guessed from a name.
const MEDICAL_AMENITIES = ["hospital", "clinic", "doctors", "pharmacy", "dentist"];
const FOOD_AMENITIES = ["restaurant", "fast_food", "cafe", "bar", "pub", "food_court", "ice_cream"];
const FINANCE_AMENITIES = ["bank", "atm", "bureau_de_change"];
const GROCERY_SHOPS = ["supermarket", "convenience", "grocery"];

export function categoryOf(tags) {
  const t = tags || {};
  const amenity = String(t.amenity || "");
  if (MEDICAL_AMENITIES.includes(amenity)) return "medical";
  if (FOOD_AMENITIES.includes(amenity)) return "food";
  if (FINANCE_AMENITIES.includes(amenity)) return "finance";
  if (amenity === "fuel") return "fuel";
  const shop = String(t.shop || "");
  if (GROCERY_SHOPS.includes(shop)) return "grocery";
  if (shop === "department_store" || shop) return "shop";
  const building = String(t.building || "");
  if (building === "hospital") return "medical";
  if (building === "supermarket") return "grocery";
  if (building === "retail" || building === "commercial") return "shop";
  return "";
}

function waysToGeoJSON(elements) {
  const features = [];
  for (const el of elements || []) {
    if (el.type !== "way" || !Array.isArray(el.geometry) || el.geometry.length < 4) continue;
    const ring = el.geometry.map((p) => [p.lon, p.lat]);
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
    // Drop slivers and sheds: roughly < 150 m^2 at mid latitudes.
    if (ringAreaDeg2(ring) < 1.1e-8) continue;
    const tags = el.tags || {};
    features.push({
      type: "Feature",
      properties: {
        id: `w${el.id}`,
        name: tags.name || tags.brand || "",
        brand: tags.brand || "",
        category: categoryOf(tags),
        height_m: parseHeight(tags),
        estimated: !tags.height && !tags["building:levels"],
      },
      geometry: { type: "Polygon", coordinates: [ring] },
    });
    if (features.length >= MAX_BUILDINGS) break;
  }
  return { type: "FeatureCollection", features };
}

class RetailExtrusion {
  constructor() {
    this.map = null;
    this.enabled = false; // quality/style gate, set by the view
    this.cache = new Map();
    this.inFlight = null;
    this.lastCenter = null;
    this.debounceTimer = null;
    this.disposed = false;
    this.visible = false;
    // Static OSM cache: real building footprints bundled with the app, so the
    // layer never depends on a live map-data service at view time. Loaded once,
    // then filtered per viewport. A failed load degrades to live-only mode.
    this.staticCache = null; // null = not loaded yet, [] = load failed/empty
    this.staticLoad = null;
    // Honest data-service status for the view: idle | loading | ready | error.
    // "error" means every fetch attempt failed and nothing is on the map.
    // When cached data is still visible, a failed refresh stays silent.
    this.status = "idle";
    this.statusListeners = new Set();
    this.autoRetryTimer = null;
  }

  setStatus(next) {
    if (this.status === next || this.disposed) return;
    this.status = next;
    for (const cb of this.statusListeners) {
      try {
        cb(next);
      } catch {
        /* listener bug must not break the layer */
      }
    }
  }

  // Subscribe to data-service status. Returns an unsubscribe function.
  onStatus(cb) {
    this.statusListeners.add(cb);
    try {
      cb(this.status);
    } catch {
      /* ignore */
    }
    return () => this.statusListeners.delete(cb);
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!this.map || this.disposed) return;
    if (!this.enabled) {
      this.hide();
    } else if (this.map.isStyleLoaded() && this.map.getZoom() >= MIN_ZOOM) {
      this.refresh(this.map.getBounds());
    }
  }

  async refresh(bounds) {
    if (!this.map || this.disposed || !this.enabled) return;
    if (!bounds || this.map.getZoom() < MIN_ZOOM) {
      this.hide();
      return;
    }
    window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => this.loadForBounds(bounds), DEBOUNCE_MS);
  }

  // Load the bundled static OSM cache once. Resolves to the feature array
  // (empty when the file is missing or unreadable — the layer then runs in
  // live-only mode exactly as before).
  ensureStaticCache() {
    if (this.staticLoad) return this.staticLoad;
    this.staticLoad = (async () => {
      try {
        const url = new URL("data/retail-cache.geojson", document.baseURI).toString();
        const res = await fetch(url, { cache: "force-cache" });
        if (!res.ok) throw new Error(`static retail cache unavailable (${res.status})`);
        const json = await res.json();
        const feats = [];
        for (const f of json.features || []) {
          const ring = f.geometry && f.geometry.coordinates && f.geometry.coordinates[0];
          if (!ring || ring.length < 4) continue;
          let x0 = Infinity,
            y0 = Infinity,
            x1 = -Infinity,
            y1 = -Infinity;
          for (const p of ring) {
            if (p[0] < x0) x0 = p[0];
            if (p[1] < y0) y0 = p[1];
            if (p[0] > x1) x1 = p[0];
            if (p[1] > y1) y1 = p[1];
          }
          f._bbox = [x0, y0, x1, y1];
          feats.push(f);
        }
        this.staticCache = feats;
      } catch {
        this.staticCache = [];
      }
      return this.staticCache;
    })();
    return this.staticLoad;
  }

  // Static-cache features intersecting the viewport, named buildings first so
  // a dense district never drops its labels under the viewport cap.
  async staticFeaturesForBounds(bounds) {
    const feats = await this.ensureStaticCache();
    if (!feats.length) return [];
    const s = bounds.getSouth();
    const w = bounds.getWest();
    const n = bounds.getNorth();
    const e = bounds.getEast();
    const out = [];
    for (const f of feats) {
      const b = f._bbox;
      if (b[2] < w || b[0] > e || b[3] < s || b[1] > n) continue;
      out.push(f);
    }
    out.sort((a, b) => (b.properties.name ? 1 : 0) - (a.properties.name ? 1 : 0));
    return out.slice(0, STATIC_VIEWPORT_CAP);
  }

  async loadForBounds(bounds) {
    if (!this.map || this.disposed || !this.enabled) return;
    const center = bounds.getCenter();
    const at = { lat: center.lat, lon: center.lng };
    if (this.lastCenter && haversineMeters(this.lastCenter, at) < REFETCH_MOVE_M && this.visible) return;

    // 1. Static cache first: instant real data, zero network dependency.
    //    A failed cache load simply yields no features — the live path below
    //    runs exactly as it always has.
    try {
      const staticFeats = await this.staticFeaturesForBounds(bounds);
      if (staticFeats.length > 0 && !this.disposed && this.enabled) {
        this.lastCenter = at;
        this.applyGeoJSON({ type: "FeatureCollection", features: staticFeats });
        this.setStatus("ready");
        window.clearTimeout(this.autoRetryTimer);
        this.autoRetryTimer = null;
      }
    } catch {
      /* fall through to the live path */
    }

    // 2. Live data stays the freshness source: cell cache, then Overpass.
    //    When the static cache already has buildings on screen, a failed live
    //    refresh stays silent — the error pill is only for a truly empty map.
    const key = cellKey(at.lat, at.lon);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
      this.lastCenter = at;
      this.applyGeoJSON(hit.geojson);
      this.setStatus("ready");
      window.clearTimeout(this.autoRetryTimer);
      this.autoRetryTimer = null;
      return;
    }

    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        /* fall through to cache-or-empty */
      }
      return;
    }

    this.inFlight = this.fetchBuildings(bounds);
    if (!this.visible) this.setStatus("loading");
    try {
      const geojson = await this.inFlight;
      this.cache.set(key, { at: Date.now(), geojson });
      while (this.cache.size > MAX_CELLS) {
        const oldest = this.cache.keys().next().value;
        this.cache.delete(oldest);
      }
      this.lastCenter = at;
      this.applyGeoJSON(geojson);
      this.setStatus("ready");
      window.clearTimeout(this.autoRetryTimer);
      this.autoRetryTimer = null;
    } catch {
      // Overpass busy or offline: keep whatever is on the map, never blank it.
      // Only report an honest error when there is nothing to show.
      if (!this.visible) {
        this.setStatus("error");
        this.scheduleAutoRetry();
      }
    } finally {
      this.inFlight = null;
    }
  }

  scheduleAutoRetry() {
    window.clearTimeout(this.autoRetryTimer);
    this.autoRetryTimer = window.setTimeout(() => {
      this.autoRetryTimer = null;
      if (this.disposed || !this.enabled || !this.map) return;
      if (this.status !== "error") return;
      // refresh() re-checks the zoom gate and hides cleanly when zoomed out.
      this.refresh(this.map.getBounds());
    }, AUTO_RETRY_MS);
  }

  buildOverpassQuery(bounds) {
    // Clamp the query box to ~1.6 km so Overpass stays fast on mobile data.
    const c = bounds.getCenter();
    const dLat = 0.0072;
    const dLon = 0.0072 / Math.max(0.2, Math.cos((c.lat * Math.PI) / 180));
    const s = Math.max(-90, c.lat - dLat);
    const n = Math.min(90, c.lat + dLat);
    const w = c.lng - dLon;
    const e = c.lng + dLon;
    const bbox = `${s.toFixed(5)},${w.toFixed(5)},${n.toFixed(5)},${e.toFixed(5)}`;
    // Widened 2026-12-09 (Kendall): hospitals/clinics/pharmacy/banks/fuel
    // are fetched too, so their labels can carry the category colors —
    // before this they were not in the dataset at all.
    return `[out:json][timeout:20];(way["building"~"retail|commercial|supermarket|warehouse|hospital"](${bbox});way["shop"](${bbox});way["amenity"~"restaurant|fast_food|cafe|hospital|clinic|doctors|pharmacy|bank|atm|fuel"](${bbox}););out geom tags ${MAX_BUILDINGS};`;
  }

  async fetchOnce(endpoint, q) {
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), OVERPASS_TIMEOUT_MS);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body: "data=" + encodeURIComponent(q),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`retail building lookup failed (${res.status})`);
      const json = await res.json();
      return waysToGeoJSON(json.elements);
    } finally {
      clearTimeout(abortTimer);
    }
  }

  async fetchBuildings(bounds) {
    const q = this.buildOverpassQuery(bounds);
    let lastError = null;
    const attempts = OVERPASS_ENDPOINTS.length + 1; // primary -> fallback -> primary
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        await sleep(RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]);
      }
      if (this.disposed || !this.enabled) throw lastError || new Error("retail layer stopped");
      const endpoint = OVERPASS_ENDPOINTS[attempt % OVERPASS_ENDPOINTS.length];
      try {
        return await this.fetchOnce(endpoint, q);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }

  applyGeoJSON(geojson) {
    const map = this.map;
    if (!map || this.disposed || !map.isStyleLoaded()) return;
    try {
      if (!map.getSource(SOURCE_ID)) {
        map.addSource(SOURCE_ID, { type: "geojson", data: geojson });
      } else {
        map.getSource(SOURCE_ID).setData(geojson);
      }
      // Insert below the first symbol layer so extrusions never cover
      // map labels. The name labels go in the same slot, right above the
      // extrusions, so they sit under street/POI labels too.
      let beforeId = null;
      for (const layer of map.getStyle().layers || []) {
        if (layer.type === "symbol") {
          beforeId = layer.id;
          break;
        }
      }
      if (!map.getLayer(LAYER_ID)) {
        map.addLayer(
          {
            id: LAYER_ID,
            type: "fill-extrusion",
            source: SOURCE_ID,
            paint: {
              "fill-extrusion-color": "#31402a",
              "fill-extrusion-height": ["get", "height_m"],
              "fill-extrusion-base": 0,
              "fill-extrusion-opacity": 0.88,
            },
          },
          beforeId
        );
      }
      if (!map.getLayer(LABEL_LAYER_ID)) {
        map.addLayer(
          {
            id: LABEL_LAYER_ID,
            type: "symbol",
            source: SOURCE_ID,
            minzoom: LABEL_MIN_ZOOM,
            // Only buildings that carry a real OSM name/brand get a label —
            // the layer never invents a store name.
            filter: ["!=", ["get", "name"], ""],
            layout: {
              "text-field": ["get", "name"],
              // Explicit font stack (2026-12-09 names audit): without a
              // text-font the layer inherits the GL default, which may not
              // resolve against the Mapbox Standard style's glyph endpoint
              // — geometry renders, text silently doesn't. Same stack the
              // delivery-stop labels already render with on this style.
              "text-font": ["Noto Sans Regular"],
              "text-size": ["interpolate", ["linear"], ["zoom"], 14.5, 10, 17, 13],
              "text-anchor": "center",
              "text-justify": "center",
              "text-max-width": 8,
              "text-allow-overlap": false,
              "symbol-placement": "point",
            },
            paint: {
              "text-color": "#dff5cf",
              "text-halo-color": "rgba(6,10,6,0.9)",
              "text-halo-width": 1.5,
              "text-opacity": 0.95,
            },
          },
          beforeId
        );
      }
      map.setLayoutProperty(LAYER_ID, "visibility", "visible");
      map.setLayoutProperty(LABEL_LAYER_ID, "visibility", "visible");
      this.visible = true;
    } catch {
      // Style mid-reload: the next style.load re-applies from cache.
    }
  }

  hide() {
    this.visible = false;
    window.clearTimeout(this.autoRetryTimer);
    this.autoRetryTimer = null;
    this.setStatus("idle");
    try {
      if (this.map?.getLayer(LAYER_ID)) this.map.setLayoutProperty(LAYER_ID, "visibility", "none");
      if (this.map?.getLayer(LABEL_LAYER_ID))
        this.map.setLayoutProperty(LABEL_LAYER_ID, "visibility", "none");
    } catch {
      /* map tearing down */
    }
  }

  reapplyAfterStyleLoad() {
    // A style reload wipes custom sources/layers — rebuild from the cache.
    if (!this.map || this.disposed || !this.enabled) return;
    this.visible = false;
    this.lastCenter = null;
    if (this.map.getZoom() >= MIN_ZOOM) this.loadForBounds(this.map.getBounds());
  }

  destroy() {
    this.disposed = true;
    window.clearTimeout(this.debounceTimer);
    window.clearTimeout(this.autoRetryTimer);
    this.autoRetryTimer = null;
    this.statusListeners.clear();
    this.cache.clear();
    this.inFlight = null;
    try {
      if (this.map?.getLayer(LABEL_LAYER_ID)) this.map.removeLayer(LABEL_LAYER_ID);
      if (this.map?.getLayer(LAYER_ID)) this.map.removeLayer(LAYER_ID);
      if (this.map?.getSource(SOURCE_ID)) this.map.removeSource(SOURCE_ID);
    } catch {
      /* map already removed */
    }
    this.map = null;
  }
}

export const retailExtrusion = new RetailExtrusion();
