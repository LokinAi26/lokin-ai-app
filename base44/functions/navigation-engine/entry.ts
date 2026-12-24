import { admitEcosystemOperation } from '../../shared/ecosystemAdmission.js';
import { withDeadline } from '../../shared/requestDeadline.js';
import { createClientFromRequest } from "npm:@base44/sdk@0.8.43";

const MAPBOX_GEOCODE = "https://api.mapbox.com/search/geocode/v6";
const MAPBOX_SEARCH = "https://api.mapbox.com/search/searchbox/v1";
const MAPBOX_DIRECTIONS = "https://api.mapbox.com/directions/v5/mapbox";
const MAX_COORDINATES = 25;
const DEFAULT_PROFILE = "driving-traffic";

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}

function token() {
  return (Deno.env.get("MAPBOX_ACCESS_TOKEN") || "").trim();
}

function publicMapToken() {
  const configured = token();
  return configured.startsWith("pk.") ? configured : "";
}

function validCoord(value: any) {
  const longitude = Number(value?.longitude ?? value?.lng ?? value?.lon ?? value?.[0]);
  const latitude = Number(value?.latitude ?? value?.lat ?? value?.[1]);
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null;
  if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) return null;
  return { longitude, latitude };
}

function milesBetween(a: { longitude: number; latitude: number }, b: { longitude: number; latitude: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLon = (b.longitude - a.longitude) * rad;
  const lat1 = a.latitude * rad;
  const lat2 = b.latitude * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 3958.7613 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * Which side of the travel direction the final destination sits on, so the
 * driver hears "the destination is on your right" at arrival. Computed from
 * the final approach bearing vs. the bearing to the destination coordinate.
 * Returns "left", "right", or "straight" (destination essentially on the road).
 */
function bearingBetween(a: { longitude: number; latitude: number }, b: { longitude: number; latitude: number }) {
  const rad = Math.PI / 180;
  const dLon = (b.longitude - a.longitude) * rad;
  const lat1 = a.latitude * rad;
  const lat2 = b.latitude * rad;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

function destinationSide(routeCoords: number[][], destination: { longitude: number; latitude: number }) {
  if (!Array.isArray(routeCoords) || routeCoords.length < 2) return "straight";
  const last = routeCoords[routeCoords.length - 1];
  const prev = routeCoords[routeCoords.length - 2];
  const approachBearing = bearingBetween({ longitude: prev[0], latitude: prev[1] }, { longitude: last[0], latitude: last[1] });
  const destBearing = bearingBetween({ longitude: last[0], latitude: last[1] }, destination);
  const toDestM = milesBetween({ longitude: last[0], latitude: last[1] }, destination) * 1609.344;
  // Destination essentially on the route line — no meaningful side.
  if (toDestM < 6) return "straight";
  const diff = ((destBearing - approachBearing + 540) % 360) - 180;
  if (Math.abs(diff) < 25) return "straight";
  return diff > 0 ? "right" : "left";
}

function addressHasGeographicContext(address: string) {
  const q = String(address || "").trim();
  // ZIP codes and comma-delimited locality/state context are reliable signals.
  // Do NOT treat a bare two-letter token as a state because street suffixes like
  // "Ct" (Court) can otherwise be mistaken for "CT" (Connecticut).
  return /\b\d{5}(?:-\d{4})?\b/.test(q) || /,\s*[A-Za-z .'-]{2,}(?:\s+[A-Z]{2})?(?:\s+\d{5}(?:-\d{4})?)?(?:,|$)/i.test(q);
}

function localSearchBBox(proximity: { longitude: number; latitude: number }, radiusMiles = 55) {
  const latDelta = radiusMiles / 69;
  const cosLat = Math.max(0.25, Math.cos((proximity.latitude * Math.PI) / 180));
  const lonDelta = radiusMiles / (69 * cosLat);
  return [
    Math.max(-180, proximity.longitude - lonDelta),
    Math.max(-90, proximity.latitude - latDelta),
    Math.min(180, proximity.longitude + lonDelta),
    Math.min(90, proximity.latitude + latDelta),
  ];
}

async function fetchJson(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) });
  const data = await response.json();
  if (!response.ok) {
    const message = data?.message || data?.error || `Provider request failed (${response.status})`;
    throw new Error(message);
  }
  return data;
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function pointLineDistance(point: number[], start: number[], end: number[]) {
  const x = point[0], y = point[1];
  const x1 = start[0], y1 = start[1];
  const x2 = end[0], y2 = end[1];
  const dx = x2 - x1, dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(x - x1, y - y1);
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

function douglasPeucker(points: number[][], tolerance: number): number[][] {
  if (points.length <= 2) return points;
  let maxDistance = 0;
  let index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const distance = pointLineDistance(points[i], points[0], points[points.length - 1]);
    if (distance > maxDistance) { maxDistance = distance; index = i; }
  }
  if (maxDistance <= tolerance) return [points[0], points[points.length - 1]];
  const left = douglasPeucker(points.slice(0, index + 1), tolerance);
  const right = douglasPeucker(points.slice(index), tolerance);
  return [...left.slice(0, -1), ...right];
}

function simplifyStaticRoute(coords: any[], maxPoints = 120) {
  const valid = (coords || [])
    .map((c: any) => Array.isArray(c) && c.length >= 2 ? [Number(c[0]), Number(c[1])] : null)
    .filter((c: any) => c && Number.isFinite(c[0]) && Number.isFinite(c[1]));
  if (valid.length <= maxPoints) return valid.map((c: any) => [Number(c[0].toFixed(6)), Number(c[1].toFixed(6))]);

  // Preserve road shape instead of uniformly skipping points. Uniform sampling can
  // cut across intersections and curves; Douglas-Peucker keeps the meaningful bends.
  let low = 0;
  let high = 0.02;
  let simplified = valid;
  for (let i = 0; i < 18; i++) {
    const tolerance = (low + high) / 2;
    const candidate = douglasPeucker(valid, tolerance);
    if (candidate.length > maxPoints) low = tolerance;
    else { high = tolerance; simplified = candidate; }
  }
  return simplified.map((c: any) => [Number(c[0].toFixed(6)), Number(c[1].toFixed(6))]);
}

function encodeSigned(value: number) {
  let v = value < 0 ? ~(value << 1) : value << 1;
  let out = "";
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>= 5;
  }
  return out + String.fromCharCode(v + 63);
}

function encodePolyline5(coords: number[][]) {
  let prevLat = 0;
  let prevLon = 0;
  let encoded = "";
  for (const [lon, lat] of coords) {
    const latE5 = Math.round(lat * 1e5);
    const lonE5 = Math.round(lon * 1e5);
    encoded += encodeSigned(latE5 - prevLat);
    encoded += encodeSigned(lonE5 - prevLon);
    prevLat = latE5;
    prevLon = lonE5;
  }
  return encoded;
}

function staticRouteOverlay(routeGeometry: any) {
  const coords = simplifyStaticRoute(routeGeometry?.coordinates || routeGeometry || [], 240);
  if (coords.length < 2) return "";
  const polyline = encodeURIComponent(encodePolyline5(coords));
  return `path-7+A2EB1B-1(${polyline})`;
}

function staticDriverOverlay(driverCoordinate: any) {
  const coord = Array.isArray(driverCoordinate)
    ? driverCoordinate
    : driverCoordinate && Number.isFinite(Number(driverCoordinate.longitude)) && Number.isFinite(Number(driverCoordinate.latitude))
      ? [Number(driverCoordinate.longitude), Number(driverCoordinate.latitude)]
      : null;
  if (!coord || coord.length < 2) return "";
  const longitude = Number(coord[0]);
  const latitude = Number(coord[1]);
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return "";
  // Map-native marker is projected by the same pitched/bearing camera as the
  // 4D route, preventing the current-position marker from drifting or vanishing.
  return `pin-l+00E5FF(${longitude.toFixed(6)},${latitude.toFixed(6)})`;
}

async function fetchStaticMap(accessToken: string, viewport: any = {}) {
  const longitude = Number(viewport?.longitude);
  const latitude = Number(viewport?.latitude);
  const zoom = Math.max(1, Math.min(18.5, Number(viewport?.zoom || 15.5)));
  const width = Math.max(320, Math.min(1024, Math.round(Number(viewport?.width || 640))));
  const height = Math.max(220, Math.min(1024, Math.round(Number(viewport?.height || 420))));
  const bearing = ((Number(viewport?.bearing || 0) % 360) + 360) % 360;
  const pitch = Math.max(0, Math.min(60, Number(viewport?.pitch || 0)));
  const retina = viewport?.retina === true;
  const style = ["dark-v11", "streets-v12", "satellite-streets-v12"].includes(String(viewport?.style))
    ? String(viewport.style)
    : "dark-v11";
  const routeOverlay = staticRouteOverlay(viewport?.route_geometry);
  const driverOverlay = staticDriverOverlay(viewport?.driver_coordinate);
  const overlays = [routeOverlay, driverOverlay].filter(Boolean).join(",");
  const overlayPrefix = overlays ? `${overlays}/` : "";

  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) throw new Error("Valid map viewport coordinates are required");
  const params = new URLSearchParams({ access_token: accessToken, attribution: "true", logo: "true" });
  const densitySuffix = retina ? "@2x" : "";
  const url = `https://api.mapbox.com/styles/v1/mapbox/${style}/static/${overlayPrefix}${longitude},${latitude},${zoom},${bearing.toFixed(1)},${pitch.toFixed(1)}/${width}x${height}${densitySuffix}?${params.toString()}`;
  if (url.length > 8100) throw new Error("Static map route overlay is too large; reduce route detail");
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(text || `Static map request failed (${response.status})`);
  }
  const contentType = response.headers.get("content-type") || "image/png";
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    data_url: `data:${contentType};base64,${bytesToBase64(bytes)}`,
    viewport: { longitude, latitude, zoom, width, height, style, bearing, pitch, retina },
    route_overlay: Boolean(routeOverlay),
    driver_overlay: Boolean(driverOverlay),
  };
}

function locationQueryVariants(input: string) {
  const original = String(input || "").trim().replace(/\s+/g, " ");
  if (!original) return [];

  // Speech recognition commonly omits punctuation and inserts “on/at” before
  // a street. Generate a cleaner provider query without changing what the user
  // sees or requiring them to dictate commas.
  const roadSuffix = "(?:rd|road|st|street|ave|avenue|blvd|boulevard|dr|drive|ln|lane|way|pkwy|parkway|hwy|highway)";
  const spoken = original.replace(
    new RegExp(`\\s+(?:on|at)\\s+(?=[^,]*\\b${roadSuffix}\\b)`, "i"),
    ", ",
  );
  const roadDelimited = spoken.replace(
    new RegExp(`\\b(${roadSuffix})\\s+(?=[A-Za-z .'-]+\\s+[A-Za-z]{2}$)`, "i"),
    "$1, ",
  );
  const localityDelimited = roadDelimited.replace(
    /,\s*([A-Za-z .'-]{2,})\s+([A-Za-z]{2})$/i,
    (_, city, state) => `, ${String(city).trim()}, ${String(state).toUpperCase()}`,
  );
  return [...new Set([original, spoken, roadDelimited, localityDelimited].filter(Boolean))];
}

// Door-pin resolution: the client may pass pre-resolved coordinates for an
// address the driver has already pinned (their own saved door location).
// A valid pin bypasses Mapbox geocoding entirely and is flagged so the UI
// can say the route ends at the driver's saved door pin.
async function resolveDestination(
  address: string,
  accessToken: string,
  origin: { longitude: number; latitude: number } | null,
  pinCoord?: { longitude: number; latitude: number } | null,
) {
  const pin = pinCoord && validCoord(pinCoord) ? { longitude: Number(pinCoord.longitude), latitude: Number(pinCoord.latitude) } : null;
  if (pin) {
    return {
      input: address,
      name: "Saved door pin",
      full_address: address,
      longitude: pin.longitude,
      latitude: pin.latitude,
      door_pin: true,
      geocode_skipped: true,
    };
  }
  const g: any = await geocodeAddress(address, accessToken, origin);
  return { ...g, door_pin: false };
}

async function geocodeAddress(address: string, accessToken: string, proximity?: { longitude: number; latitude: number } | null) {
  const q = String(address || "").trim();
  if (!q) throw new Error("A store, business, place, or address is required");

  const hasContext = addressHasGeographicContext(q);
  const params = new URLSearchParams({
    q,
    access_token: accessToken,
    limit: proximity ? "10" : "5",
    language: "en",
    country: "US",
    types: "poi,address",
    auto_complete: "true",
    show_closed_pois: "false",
  });
  if (proximity) {
    params.set("proximity", `${proximity.longitude},${proximity.latitude}`);
    params.set("origin", `${proximity.longitude},${proximity.latitude}`);
    params.set("rank_strategy", "distance");
  }
  if (proximity && !hasContext) {
    params.set("bbox", localSearchBBox(proximity).join(","));
  }

  let data: any = null;
  for (const query of locationQueryVariants(q)) {
    params.set("q", query);
    data = await fetchJson(`${MAPBOX_SEARCH}/forward?${params.toString()}`);
    if (Array.isArray(data?.features) && data.features.length) break;
  }
  const candidates = (data?.features || [])
    .map((feature: any) => {
      const geometry = feature?.geometry?.coordinates;
      // Mapbox Search v6 returns named routable_points for many addresses.
      // Prefer an "entrance" point (the front door / main entry) over the
      // generic default so the driver is routed to the front of the building.
      const routablePoints = feature?.properties?.coordinates?.routable_points;
      const routable = Array.isArray(routablePoints) && routablePoints.length
        ? (routablePoints.find((p: any) => /entrance/i.test(String(p?.name || ""))) || routablePoints[0])
        : null;
      const coords = routable
        ? [Number(routable.longitude), Number(routable.latitude)]
        : geometry;
      if (!Array.isArray(coords) || coords.length < 2 || !Number.isFinite(Number(coords[0])) || !Number.isFinite(Number(coords[1]))) return null;
      const result = {
        feature,
        longitude: Number(coords[0]),
        latitude: Number(coords[1]),
        routable_point_name: routable?.name || null,
      };
      return {
        ...result,
        proximity_miles: proximity ? milesBetween(proximity, result) : null,
      };
    })
    .filter(Boolean)
    .sort((a: any, b: any) => Number(a?.proximity_miles ?? 0) - Number(b?.proximity_miles ?? 0));

  const selected: any = candidates[0];
  if (!selected) {
    if (proximity && !hasContext) {
      throw new Error(`Could not find “${q}” near your current location. Add a city, state, or ZIP and try again.`);
    }
    throw new Error(`Could not find a matching place or address for: ${q}`);
  }

  if (proximity && !hasContext && Number(selected.proximity_miles) > 55) {
    throw new Error(`The nearest match for “${q}” is ${Math.round(selected.proximity_miles)} miles away. Add a city, state, or ZIP to confirm the destination.`);
  }

  const feature = selected.feature;
  const properties = feature?.properties || {};
  return {
    input: q,
    longitude: selected.longitude,
    latitude: selected.latitude,
    name: properties?.name_preferred || properties?.name || feature?.text || "",
    full_address: properties?.full_address || properties?.place_formatted || feature?.place_name || q,
    feature_type: properties?.feature_type || feature?.type || "",
    categories: properties?.poi_category || [],
    brand: properties?.brand || [],
    operational_status: properties?.operational_status || null,
    accuracy: properties?.coordinates?.accuracy || null,
    // Which routable point was chosen: "entrance" means Mapbox had real
    // front-door data; anything else is the generic curb/street point.
    routable_point_name: selected.routable_point_name || null,
    proximity_miles: selected.proximity_miles,
  };
}

async function reverseGeocode(coord: { longitude: number; latitude: number }, accessToken: string) {
  const params = new URLSearchParams({
    longitude: String(coord.longitude),
    latitude: String(coord.latitude),
    access_token: accessToken,
    limit: "1",
    permanent: "false",
  });
  const data = await fetchJson(`${MAPBOX_GEOCODE}/reverse?${params.toString()}`);
  const feature = data?.features?.[0];
  return feature ? {
    longitude: coord.longitude,
    latitude: coord.latitude,
    name: feature?.properties?.name || feature?.text || "",
    full_address: feature?.properties?.full_address || feature?.place_name || "",
  } : null;
}

// Lane guidance for one step (Kendall 2026-12-09). Mapbox already sends
// lane data on full routes; the normalizer used to strip it, so the app
// could never show which lane to be in. Two real sources, in order:
//   1. Banner lane components — tied directly to this maneuver. Each
//      lane component describes ONE lane in road order; `active` marks
//      the lane(s) the maneuver should use.
//   2. The lanes of the step's first intersection — the maneuver point
//      itself (the step's last intersection already belongs to the NEXT
//      maneuver): `valid` marks the lane(s) that legally serve it.
// Returns [] when Mapbox sent no lane data — the client renders no lane
// strip in that case. Lanes are never synthesized.
function normalizeLanes(step: any) {
  const banners = Array.isArray(step?.bannerInstructions) ? step.bannerInstructions : [];
  for (const b of banners) {
    const comps = [
      ...(Array.isArray(b?.primary?.components) ? b.primary.components : []),
      ...(Array.isArray(b?.secondary?.components) ? b.secondary.components : []),
    ];
    const laneComps = comps.filter((c: any) => c?.type === "lane");
    if (laneComps.length) {
      return laneComps.map((c: any) => ({
        indications: Array.isArray(c?.directions) ? c.directions.map((d: any) => String(d)) : [],
        valid: c?.active === true,
        valid_indication: null,
      }));
    }
  }
  const intersections = Array.isArray(step?.intersections) ? step.intersections : [];
  const atManeuver = intersections[0];
  const lanes = Array.isArray(atManeuver?.lanes) ? atManeuver.lanes : [];
  if (!lanes.length) return [];
  return lanes.map((l: any) => ({
    indications: Array.isArray(l?.indications) ? l.indications.map((d: any) => String(d)) : [],
    valid: l?.valid === true,
    valid_indication: typeof l?.valid_indication === "string" ? l.valid_indication : null,
  }));
}

function normalizeStep(step: any, legIndex: number, stepIndex: number) {
  const maneuver = step?.maneuver || {};
  const voice = Array.isArray(step?.voiceInstructions) ? step.voiceInstructions : [];
  const banners = Array.isArray(step?.bannerInstructions) ? step.bannerInstructions : [];
  return {
    leg_index: legIndex,
    step_index: stepIndex,
    distance_m: Number(step?.distance || 0),
    duration_s: Number(step?.duration || 0),
    road_name: step?.name || "",
    destinations: step?.destinations || "",
    exits: step?.exits || "",
    driving_side: step?.driving_side || null,
    maneuver: {
      instruction: maneuver?.instruction || "Continue",
      type: maneuver?.type || "turn",
      modifier: maneuver?.modifier || null,
      bearing_before: Number.isFinite(maneuver?.bearing_before) ? maneuver.bearing_before : null,
      bearing_after: Number.isFinite(maneuver?.bearing_after) ? maneuver.bearing_after : null,
      location: Array.isArray(maneuver?.location) ? maneuver.location.slice(0, 2).map(Number) : null,
    },
    voice_instructions: voice.map((v: any) => ({
      distance_along_geometry_m: Number(v?.distanceAlongGeometry || 0),
      announcement: v?.announcement || "",
      ssml_announcement: v?.ssmlAnnouncement || "",
    })),
    banner_instructions: banners.map((b: any) => ({
      distance_along_geometry_m: Number(b?.distanceAlongGeometry || 0),
      primary_text: b?.primary?.text || "",
      secondary_text: b?.secondary?.text || "",
      sub_text: b?.sub?.text || "",
    })),
    // Real Mapbox lane data for this step's maneuver (see normalizeLanes);
    // empty array when the provider sent none.
    lanes: normalizeLanes(step),
  };
}

async function trafficEta(
  coordinates: Array<{ longitude: number; latitude: number }>,
  accessToken: string,
) {
  if (coordinates.length < 2) throw new Error("At least an origin and destination are required");
  if (coordinates.length > MAX_COORDINATES) throw new Error(`LOKIN navigation supports up to ${MAX_COORDINATES - 1} route destinations per request`);
  const coordPath = coordinates.map((c) => `${c.longitude},${c.latitude}`).join(";");
  const params = new URLSearchParams({
    access_token: accessToken,
    alternatives: "false",
    overview: "false",
    steps: "false",
    annotations: "duration,congestion_numeric",
  });
  const data = await fetchJson(`${MAPBOX_DIRECTIONS}/driving-traffic/${coordPath}?${params.toString()}`);
  if (data?.code && data.code !== "Ok") throw new Error(data?.message || data.code);
  const route = data?.routes?.[0];
  if (!route) throw new Error("No live traffic ETA was returned");
  return {
    provider: "mapbox",
    profile: "driving-traffic",
    live_traffic: true,
    generated_at: new Date().toISOString(),
    distance_m: Number(route.distance || 0),
    duration_s: Number(route.duration || 0),
  };
}

async function directions(
  coordinates: Array<{ longitude: number; latitude: number }>,
  accessToken: string,
  opts: any = {},
) {
  if (coordinates.length < 2) throw new Error("At least an origin and destination are required");
  if (coordinates.length > MAX_COORDINATES) throw new Error(`LOKIN navigation supports up to ${MAX_COORDINATES - 1} route destinations per request`);

  const profile = opts.profile === "driving" ? "driving" : DEFAULT_PROFILE;
  // "light" planning requests skip geometry/steps/voice payloads and only need
  // per-leg distance + duration for sequencing.
  const light = opts.light === true;
  const coordPath = coordinates.map((c) => `${c.longitude},${c.latitude}`).join(";");
  const params = new URLSearchParams({
    access_token: accessToken,
    alternatives: "false",
    geometries: "geojson",
    overview: light ? "false" : "full",
    steps: light ? "false" : "true",
    voice_instructions: light ? "false" : "true",
    banner_instructions: light ? "false" : "true",
    voice_units: "imperial",
    language: "en",
    roundabout_exits: "true",
    annotations: light
      ? (profile === "driving-traffic" ? "distance,duration,congestion_numeric" : "distance,duration")
      : (profile === "driving-traffic"
        ? "distance,duration,congestion_numeric,maxspeed"
        : "distance,duration,maxspeed"),
  });

  if (opts.curbApproach !== false) {
    params.set("approaches", coordinates.map((_, i) => (i === 0 ? "" : "curb")).join(";"));
  }

  // Start the route in the driver's direction of travel so a reroute while
  // moving doesn't begin with a U-turn on the opposite carriageway. The
  // origin radius keeps the heading filter from snapping to some distant
  // road that happens to match; if no nearby road matches, the request is
  // retried once without the constraint so the driver always gets a route.
  const originHeading = Number(opts.originHeading);
  const headed = opts.originHeading != null && Number.isFinite(originHeading) && originHeading >= 0 && originHeading < 360;
  let data: any = null;
  if (headed) {
    const headedParams = new URLSearchParams(params);
    headedParams.set("bearings", coordinates.map((_, i) => (i === 0 ? `${Math.round(originHeading) % 360},45` : "")).join(";"));
    headedParams.set("radiuses", coordinates.map((_, i) => (i === 0 ? "50" : "unlimited")).join(";"));
    try {
      data = await fetchJson(`${MAPBOX_DIRECTIONS}/${profile}/${coordPath}?${headedParams.toString()}`);
      if (data?.code && data.code !== "Ok") data = null;
    } catch {
      data = null;
    }
  }
  if (!data) data = await fetchJson(`${MAPBOX_DIRECTIONS}/${profile}/${coordPath}?${params.toString()}`);
  if (data?.code && data.code !== "Ok") throw new Error(data?.message || data.code);
  const route = data?.routes?.[0];
  if (!light && !route?.geometry?.coordinates?.length) throw new Error("No drivable road route was returned");
  if (!Array.isArray(route?.legs) || route.legs.length !== coordinates.length - 1) throw new Error("No drivable road route was returned");

  const maneuvers = light ? [] : (route.legs || []).flatMap((leg: any, legIndex: number) =>
    (leg.steps || []).map((step: any, stepIndex: number) => normalizeStep(step, legIndex, stepIndex))
  );

  const legs = (route.legs || []).map((leg: any, legIndex: number) => ({
    leg_index: legIndex,
    distance_m: Number(leg?.distance || 0),
    duration_s: Number(leg?.duration || 0),
    summary: leg?.summary || "",
    step_count: Array.isArray(leg?.steps) ? leg.steps.length : 0,
  }));

  // Light requests ask Mapbox for overview=false, which omits route.geometry
  // entirely — never read coordinates off a missing geometry, or every
  // plan_drops request crashes with NAV_ENGINE_ERROR.
  const geometryCoords = (!light && route?.geometry?.coordinates)
    ? route.geometry.coordinates.map((pair: any) => [Number(pair[0]), Number(pair[1])])
    : null;
  const lastDestination = coordinates[coordinates.length - 1];

  return {
    provider: "mapbox",
    profile,
    live_traffic: profile === "driving-traffic",
    generated_at: new Date().toISOString(),
    distance_m: Number(route.distance || 0),
    duration_s: Number(route.duration || 0),
    geometry: light ? null : {
      type: "LineString",
      coordinates: geometryCoords,
    },
    // Which side of the road the final destination is on at arrival —
    // the app speaks this so the driver finds the front at night.
    destination_side: !geometryCoords ? null : destinationSide(geometryCoords, lastDestination),
    waypoints: (data?.waypoints || []).map((w: any, index: number) => ({
      index,
      name: w?.name || "",
      distance_m: Number(w?.distance || 0),
      location: Array.isArray(w?.location) ? w.location.slice(0, 2).map(Number) : null,
    })),
    legs,
    maneuvers,
  };
}

const OVERPASS_ENDPOINT = "https://overpass-api.de/api/interpreter";

// Multi-candidate place search for the GPS quick-search sheet — same live
// Mapbox geocoder the route engine uses.
async function searchPlaces(query: string, accessToken: string, proximity: { longitude: number; latitude: number } | null) {
  const q = String(query || "").trim();
  if (!q) return [];
  const params = new URLSearchParams({
    q,
    access_token: accessToken,
    limit: "8",
    language: "en",
    country: "US",
    types: "poi,address",
    auto_complete: "true",
    show_closed_pois: "false",
  });
  if (proximity) {
    params.set("proximity", `${proximity.longitude},${proximity.latitude}`);
    params.set("origin", `${proximity.longitude},${proximity.latitude}`);
    params.set("rank_strategy", "distance");
    params.set("bbox", localSearchBBox(proximity).join(","));
  }
  const data = await fetchJson(`${MAPBOX_SEARCH}/forward?${params.toString()}`);
  return (data?.features || [])
    .map((feature: any) => {
      const geometry = feature?.geometry?.coordinates;
      if (!Array.isArray(geometry) || geometry.length < 2 || !Number.isFinite(Number(geometry[0])) || !Number.isFinite(Number(geometry[1]))) return null;
      const properties = feature?.properties || {};
      const coordinate = { longitude: Number(geometry[0]), latitude: Number(geometry[1]) };
      return {
        longitude: coordinate.longitude,
        latitude: coordinate.latitude,
        name: properties?.name_preferred || properties?.name || feature?.text || "",
        full_address: properties?.full_address || properties?.place_formatted || feature?.place_name || "",
        distance_miles: proximity ? milesBetween(proximity, coordinate) : null,
        category: Array.isArray(properties?.poi_category) ? String(properties.poi_category[0] || "") : String(properties?.poi_category || ""),
      };
    })
    .filter(Boolean)
    .slice(0, 6);
}

// Destination operating hours, looked up live from OpenStreetMap. Only an OSM
// feature whose name matches the destination carries its hours — a nearby
// unmatched business's hours are never shown (honest-data rule).
async function fetchOpeningHours(coord: { longitude: number; latitude: number }, destinationName: string) {
  const lat = Number(coord.latitude);
  const lon = Number(coord.longitude);
  const query = `[out:json][timeout:10];(node(around:120,${lat},${lon})["opening_hours"];way(around:120,${lat},${lon})["opening_hours"];);out center tags 30;`;
  // Overpass rejects requests without a User-Agent (406) and the primary
  // endpoint intermittently answers 521 when overloaded — send the verifier
  // UA and fall back to a public mirror.
  let data: any = null;
  for (const endpoint of [OVERPASS_ENDPOINT, "https://overpass.kumi.systems/api/interpreter"]) {
    try {
      // Overpass can hang under load — abort after 9s and move to the next mirror.
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 9000);
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          signal: controller.signal,
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "user-agent": "Mozilla/5.0 (compatible; LOKINOpportunityVerifier/1.0)",
            accept: "application/json",
          },
          body: `data=${encodeURIComponent(query)}`,
        });
      } finally {
        clearTimeout(abortTimer);
      }
      if (!response.ok) continue;
      const parsed = await response.json().catch(() => null);
      if (parsed?.elements?.length) { data = parsed; break; }
    } catch {
      // Try the next mirror.
    }
  }
  const wanted = String(destinationName || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!data) {
    // Overpass degraded/blocked — Nominatim reverse lookup returns the nearest
    // OSM feature's opening_hours through extratags. Still OSM, same honesty
    // rule: only accepted when the feature name matches the destination.
    try {
      const nomRes = await fetch(
        `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=jsonv2&extratags=1&zoom=18`,
        {
          headers: {
            "user-agent": "Mozilla/5.0 (compatible; LOKINOpportunityVerifier/1.0)",
            accept: "application/json",
          },
        },
      );
      const nom = await nomRes.json().catch(() => null);
      const hours = String(nom?.extratags?.opening_hours || "").trim();
      const name = String(nom?.name || "").trim();
      const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (hours && name && wanted && (key.includes(wanted) || wanted.includes(key))) {
        return { opening_hours: hours, osm_name: name };
      }
    } catch {
      // Fall through to the honest empty result.
    }
    return { opening_hours: null, osm_name: null };
  }
  const rows = (data?.elements || [])
    .map((el: any) => {
      const hours = String(el?.tags?.opening_hours || "").trim();
      const name = String(el?.tags?.name || el?.tags?.["name:en"] || "").trim();
      const center = el?.center || (Number.isFinite(Number(el?.lat)) && Number.isFinite(Number(el?.lon)) ? { lat: Number(el.lat), lon: Number(el.lon) } : null);
      if (!hours || !name || !center) return null;
      const osmCoord = { longitude: Number(center.lon), latitude: Number(center.lat) };
      const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
      const nameMatch = Boolean(wanted) && (key.includes(wanted) || wanted.includes(key));
      return { hours, name, nameMatch, distance_m: milesBetween(coord, osmCoord) * 1609.344 };
    })
    .filter(Boolean)
    .filter((r: any) => r.nameMatch);
  if (!rows.length) return { opening_hours: null, osm_name: null };
  rows.sort((a: any, b: any) => a.distance_m - b.distance_m);
  return { opening_hours: rows[0].hours, osm_name: rows[0].name };
}

export default async function navigationEngine(req: Request) {
  try {
    const base44 = createClientFromRequest(req);
    // Hang guard (2026-09-27): auth and admission had no timeout — a stalled
    // backend call hung the entire invocation in the activity monitor.
    const user = await withDeadline(() => base44.auth.me(), 5000, "authentication");
    if (!user) return json({ error: "Unauthorized" }, 401);
    await withDeadline(() => admitEcosystemOperation(base44, { sourceApp:'LOKIN AI', domain:'provider', type:'provider_request', operation:'navigation_provider', priority:95, estimatedMs:5000, realtime:true, background:false, tags:['provider','realtime'] }), 8000, "ecosystem admission");

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "status");
    const accessToken = token();

    if (action === "status") {
      return json({
        ok: true,
        provider: "mapbox",
        engine_version: "2026.09.03-live-vector-phase1",
        configured: Boolean(accessToken),
        live_vector_configured: Boolean(publicMapToken()),
        capabilities: ["business_and_place_search", "forward_geocoding", "reverse_geocoding", "driving_traffic_directions", "live_traffic_eta_refresh", "turn_by_turn", "road_geometry", "live_route_snapping", "live_vector_rendering", "satellite_aerial_imagery", "retina_static_imagery", "pitched_heading_up_visualization"],
        max_destinations: MAX_COORDINATES - 1,
        storage: "temporary_geocoding_only",
      });
    }

    if (action === "map_config") {
      const publicToken = publicMapToken();
      if (!publicToken) {
        return json({
          error: "Live vector navigation requires a restricted MAPBOX_PUBLIC_TOKEN",
          code: "MAPBOX_PUBLIC_TOKEN_REQUIRED",
          fallback: "static_map",
        }, 503);
      }
      return json({
        ok: true,
        map_config: {
          provider: "mapbox",
          access_token: publicToken,
          styles: {
            street: "mapbox://styles/mapbox/dark-v11",
            satellite: "mapbox://styles/mapbox/satellite-streets-v12",
          },
          engine_version: "2026.09.03-live-vector-phase1",
        },
      });
    }

    if (!accessToken) {
      return json({
        error: "Navigation provider is not configured",
        code: "NAV_PROVIDER_NOT_CONFIGURED",
        required_secret: "MAPBOX_ACCESS_TOKEN",
      }, 503);
    }

    if (action === "satellite_status") {
      return json({
        ok: true,
        provider: "mapbox",
        imagery_style: "satellite-streets-v12",
        imagery_type: "provider satellite/aerial mosaic",
        realtime: false,
        retina: true,
        max_pitch_degrees: 60,
        navigation_accuracy_source: "device GPS + Mapbox road geometry",
      });
    }

    if (action === "provider_probe") {
      const result = await geocodeAddress("1600 Pennsylvania Avenue NW, Washington, DC 20500", accessToken, null);
      return json({
        ok: true,
        provider: "mapbox",
        configured: true,
        verified: Boolean(result?.longitude && result?.latitude),
        live_vector_configured: Boolean(publicMapToken()),
        capabilities: ["geocoding", "driving_traffic", "road_geometry", "turn_by_turn", "live_vector_rendering"],
      });
    }

    if (action === "static_map") {
      return json({ ok: true, map: await fetchStaticMap(accessToken, body?.viewport || {}) });
    }

    if (action === "geocode") {
      const proximity = validCoord(body?.proximity);
      return json({ ok: true, result: await geocodeAddress(body?.address, accessToken, proximity) });
    }

    if (action === "search_places") {
      const proximity = validCoord(body?.proximity);
      return json({ ok: true, results: await searchPlaces(String(body?.query || ""), accessToken, proximity) });
    }

    if (action === "dest_hours") {
      const coord = validCoord(body?.coordinate);
      if (!coord) return json({ error: "Valid destination coordinate is required" }, 400);
      const result = await fetchOpeningHours(coord, String(body?.name || "")).catch(() => null);
      return json({ ok: true, ...(result || { opening_hours: null, osm_name: null }) });
    }

    if (action === "reverse_geocode") {
      const coord = validCoord(body?.coordinate);
      if (!coord) return json({ error: "Valid coordinate is required" }, 400);
      return json({ ok: true, result: await reverseGeocode(coord, accessToken) });
    }

    if (action === "route") {
      const coordinates = (body?.coordinates || []).map(validCoord).filter(Boolean) as Array<{ longitude: number; latitude: number }>;
      return json({ ok: true, route: await directions(coordinates, accessToken, body?.options || {}) });
    }

    if (action === "traffic_eta") {
      const coordinates = (body?.coordinates || []).map(validCoord).filter(Boolean) as Array<{ longitude: number; latitude: number }>;
      return json({ ok: true, eta: await trafficEta(coordinates, accessToken) });
    }

    if (action === "route_addresses") {
      let origin = validCoord(body?.origin);
      const destinationAddresses = (body?.destination_addresses || body?.destinations || [])
        .map((x: any) => String(x || "").trim())
        .filter(Boolean)
        .slice(0, MAX_COORDINATES - 1);

      if (!origin && body?.origin_address) {
        const g = await geocodeAddress(body.origin_address, accessToken, null);
        origin = { longitude: g.longitude, latitude: g.latitude };
      }
      if (!origin) return json({ error: "Current GPS origin or origin address is required" }, 400);
      if (!destinationAddresses.length) return json({ error: "At least one store, business, place, or address is required" }, 400);

      // Geocoding independent stops concurrently removes the previous
      // per-stop network waterfall before the directions request.
      const geocoded = await Promise.all(
        destinationAddresses.map((address, i) => {
        const pinCoord = validCoord((body?.destination_coordinates || [])[i]);
        return resolveDestination(address, accessToken, origin, pinCoord);
      }),
      );
      const coordinates = [origin, ...geocoded.map((g) => ({ longitude: g.longitude, latitude: g.latitude }))];
      const route = await directions(coordinates, accessToken, body?.options || {});
      return json({ ok: true, engine_version: "2026.09.03-live-vector-phase1", geocoded_destinations: geocoded, route });
    }

    if (action === "plan_drops") {
      // LOKIN AI multi-drop planner: sequence custom drop-off addresses into
      // the fastest driving order (nearest-neighbor + 2-opt on straight-line
      // distance), measure the winning order against live traffic, and compare
      // it with the order the driver entered.
      const drops = (body?.drops || [])
        .map((x: any) => String(x || "").trim())
        .filter(Boolean)
        .slice(0, 10);
      if (drops.length < 2) return json({ error: "Enter at least two drop-off addresses to plan a multi-stop route" }, 400);

      let origin = validCoord(body?.origin_coordinate);
      if (!origin && body?.origin_address) {
        const g = await geocodeAddress(body.origin_address, accessToken, null);
        origin = { longitude: g.longitude, latitude: g.latitude };
      }
      if (!origin) return json({ error: "A starting point is required — allow GPS or enter a starting address" }, 400);

      const geocoded = await Promise.all(drops.map((d: any, i: number) => {
        const pinCoord = validCoord((body?.drop_coordinates || [])[i]);
        return resolveDestination(d, accessToken, origin, pinCoord);
      }));
      const stops = geocoded.map((g: any, i: number) => ({
        input: drops[i],
        name: g.name || "",
        full_address: g.full_address || drops[i],
        longitude: g.longitude,
        latitude: g.latitude,
      }));
      const points = [origin, ...stops.map((s: any) => ({ longitude: s.longitude, latitude: s.latitude }))];

      // Nearest-neighbor construction, then 2-opt segment reversal until no
      // straight-line improvement remains.
      const remaining = stops.map((_: any, i: number) => i);
      const order: number[] = [];
      let current: any = origin;
      while (remaining.length) {
        let best = 0;
        for (let k = 1; k < remaining.length; k++) {
          if (milesBetween(current, points[remaining[k] + 1]) < milesBetween(current, points[remaining[best] + 1])) best = k;
        }
        order.push(remaining[best]);
        current = points[remaining[best] + 1];
        remaining.splice(best, 1);
      }
      let improved = true;
      while (improved) {
        improved = false;
        for (let i = 0; i < order.length - 1; i++) {
          for (let j = i + 1; j < order.length; j++) {
            const prev = i === 0 ? origin : points[order[i - 1] + 1];
            const a = points[order[i] + 1];
            const b = points[order[j] + 1];
            const next = j + 1 < order.length ? points[order[j + 1] + 1] : null;
            const before = milesBetween(prev, a) + (next ? milesBetween(b, next) : 0);
            const after = milesBetween(prev, b) + (next ? milesBetween(a, next) : 0);
            if (after < before - 1e-9) {
              const segment = order.slice(i, j + 1).reverse();
              order.splice(i, segment.length, ...segment);
              improved = true;
            }
          }
        }
      }

      const bestCoords = [origin, ...order.map((i: number) => points[i + 1])];
      const bestRoute = await directions(bestCoords, accessToken, { light: true });
      const enteredEta = await trafficEta([origin, ...points.slice(1)], accessToken).catch(() => null);

      let prefs: any = {};
      try { prefs = (await base44.entities.DriverPreference.filter({ created_by_id: String(user.id) }))[0] || {}; } catch { prefs = {}; }
      const mpg = Number(prefs?.vehicle_mpg) > 0 ? Number(prefs.vehicle_mpg) : 26;
      const gasPrice = Number(prefs?.gas_price) > 0 ? Number(prefs.gas_price) : 3.45;
      const toMiles = (m: number) => Number(m || 0) / 1609.344;
      const miles = toMiles(bestRoute.distance_m);
      const fuel = (miles / mpg) * gasPrice;

      let baseline: any = null;
      if (enteredEta) {
        const enteredMiles = toMiles(enteredEta.distance_m);
        baseline = {
          minutes: Math.round(enteredEta.duration_s / 60),
          miles: Math.round(enteredMiles * 10) / 10,
          fuel: Math.round(((enteredMiles / mpg) * gasPrice) * 100) / 100,
          saved_minutes: Math.max(0, Math.round((enteredEta.duration_s - bestRoute.duration_s) / 60)),
          saved_miles: Math.max(0, Math.round((enteredMiles - miles) * 10) / 10),
        };
      }

      return json({
        ok: true,
        plan: {
          origin,
          stops: order.map((stopIndex: number, position: number) => ({ ...stops[stopIndex], sequence: position + 1 })),
          legs: bestRoute.legs.map((leg: any) => ({ distance_m: leg.distance_m, duration_s: leg.duration_s })),
          totals: {
            stops: stops.length,
            minutes: Math.round(bestRoute.duration_s / 60),
            miles: Math.round(miles * 10) / 10,
            fuel: Math.round(fuel * 100) / 100,
          },
          baseline,
        },
      });
    }

    return json({ error: `Unsupported navigation action: ${action}` }, 400);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Navigation engine failed";
    return json({ error: message, code: "NAV_ENGINE_ERROR" }, 500);
  }
}