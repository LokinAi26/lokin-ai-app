// Kroger Locator — official Kroger Public API v1 (Products + Locations) for
// the LOKIN Item Locator. This is the ONLY approved aisle-data source
// (Kendall's decision, Dec 23, 2026: Kroger-official only; the unofficial
// Wegmans pilot was rejected).
//
// Credentials: KROGER_CLIENT_ID + KROGER_CLIENT_SECRET app secrets, read via
// base44:runtime secrets — never sent to the client, never logged. Kroger
// uses OAuth2 client_credentials: the pair is exchanged server-side for a
// short-lived bearer token (scope product.compact), cached in memory until
// shortly before expiry.
//
// Request body (JSON):
//   action: "locations" — find stores
//     zipCode            5-digit ZIP (filter.zipCode.near)
//     lat + lon          coordinates (filter.latLong.near) — takes priority
//     radiusInMiles      optional, default 10, max 50
//     limit              optional, default 10, max 50
//   action: "products" — search products at one store, WITH aisle data
//     locationId         (required) Kroger locationId from "locations"
//     term               (required) search term, e.g. "eggs"
//     limit              optional, default 20, max 50
//
// Response: { ok: true, source: "kroger_api", ... }
//   locations -> { locations: [{ locationId, name, chain, address, geolocation, hours }] }
//   products  -> { locationId, items: [LocatorItem-shaped rows] }
//
// Honesty rules (ported from the verified prototype mapper,
// your_files/lokin-hands-free-loop/kroger-locator-mapper.js, 15/15 tests):
//   - No aisleLocations in the response -> aisle is null and
//     location_verified is false. A pin is NEVER invented.
//   - Kroger returns aisle text, not store-map coordinates: map_x/map_y null.
//   - Freshness field is the canonical inventory_updated_at.
//   - Stock/aisle verify independently; unknown stock stays "unknown".
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';
import { secrets } from 'base44:runtime';

const TOKEN_URL = 'https://api.kroger.com/v1/connect/oauth2/token';
const API_BASE = 'https://api.kroger.com/v1';
const FETCH_TIMEOUT_MS = 30000;

function text(value, max = 500) {
  return String(value ?? '').slice(0, max);
}

function clampInt(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

// --- Token cache (per warm instance) ---
let tokenCache = { token: null, expiresAt: 0 };

async function getKrogerToken(clientId, clientSecret) {
  const now = Date.now();
  if (tokenCache.token && now < tokenCache.expiresAt) return tokenCache.token;
  const basic = btoa(`${clientId}:${clientSecret}`);
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=product.compact',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Kroger token exchange ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = await res.json();
  if (!data?.access_token) throw new Error('Kroger token exchange returned no access_token');
  const ttlMs = (Number(data.expires_in) || 1800) * 1000;
  tokenCache = { token: data.access_token, expiresAt: now + Math.max(ttlMs - 60000, 30000) };
  return tokenCache.token;
}

async function krogerGet(path, token) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    let message = detail.slice(0, 400);
    try {
      const parsed = JSON.parse(detail);
      message = parsed?.errors?.[0]?.detail || parsed?.error?.message || message;
    } catch { /* keep the raw slice */ }
    const err = new Error(`Kroger API ${res.status}: ${message}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// --- Mapper (prototype parity — do not drift the field names) ---
function firstAisle(product) {
  const list = product && Array.isArray(product.aisleLocations) ? product.aisleLocations : [];
  return list.length ? list[0] : null;
}

function mapStockLevel(raw) {
  switch (raw) {
    case 'HIGH': return { inventory_status: 'in_stock', inventory_count_band: 'high' };
    case 'LOW': return { inventory_status: 'low_stock', inventory_count_band: 'low' };
    case 'TEMPORARILY_OUT_OF_STOCK': return { inventory_status: 'out_of_stock', inventory_count_band: 'out' };
    default: return { inventory_status: 'unknown', inventory_count_band: null };
  }
}

function mapKrogerProduct(product, ctx) {
  if (!product || typeof product !== 'object') return null;
  const item = Array.isArray(product.items) ? product.items[0] : null;
  const aisleLoc = firstAisle(product);
  const stockRaw = item && item.inventory ? item.inventory.stockLevel : null;
  const stock = mapStockLevel(stockRaw);
  const price = item && item.price
    ? (item.price.promo != null && item.price.promo > 0 ? item.price.promo : item.price.regular)
    : null;
  return {
    name: product.description || null,
    barcode: product.productId || null,
    item_code: product.productId || null,
    store: (ctx && ctx.storeName) || null,
    store_location_id: (ctx && ctx.locationId) || null,
    aisle: aisleLoc ? (aisleLoc.description || (aisleLoc.number ? `Aisle ${aisleLoc.number}` : null)) : null,
    aisle_number: aisleLoc && aisleLoc.number != null ? String(aisleLoc.number) : null,
    aisle_side: aisleLoc ? (aisleLoc.side || null) : null,
    shelf: aisleLoc && aisleLoc.shelfNumber != null ? String(aisleLoc.shelfNumber) : null,
    bay: aisleLoc && aisleLoc.bayNumber != null ? String(aisleLoc.bayNumber) : null,
    multiple_aisle_locations: Array.isArray(product.aisleLocations) && product.aisleLocations.length > 1,
    location_verified: !!aisleLoc,
    price: typeof price === 'number' ? price : null,
    inventory_status: stock.inventory_status,
    inventory_count_band: stock.inventory_count_band,
    inventory_source: 'kroger_api',
    inventory_verified: stockRaw != null,
    inventory_updated_at: (ctx && ctx.syncedAt) || null,
    map_x: null,
    map_y: null,
  };
}

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
function mapLocationHours(location) {
  const hours = location && location.hours;
  if (!hours || typeof hours !== 'object') return null;
  const periods = [];
  for (const day of DAYS) {
    const d = hours[day];
    if (!d) continue;
    if (d.open24) { periods.push({ day, open: '00:00', close: '24:00', open24: true }); continue; }
    if (d.open && d.close) periods.push({ day, open: d.open, close: d.close, open24: false });
  }
  return periods.length ? { source: 'kroger_locations_api', periods } : null;
}

function mapLocation(location) {
  if (!location || typeof location !== 'object') return null;
  const addr = location.address || {};
  return {
    locationId: location.locationId || null,
    name: location.name || null,
    chain: location.chain || null,
    address: {
      line1: addr.addressLine1 || null,
      city: addr.city || null,
      state: addr.state || null,
      zipCode: addr.zipCode || null,
      county: addr.county || null,
    },
    geolocation: location.geolocation || null,
    hours: mapLocationHours(location),
    source: 'kroger_api',
  };
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);

    // Signed-in users only — this spends the app's Kroger quota per call.
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const clientId = text(secrets.get('KROGER_CLIENT_ID'), 200).trim();
    const clientSecret = text(secrets.get('KROGER_CLIENT_SECRET'), 400).trim();
    if (!clientId || !clientSecret) {
      return Response.json(
        { error: 'KROGER_CLIENT_ID / KROGER_CLIENT_SECRET secrets are not configured for this app' },
        { status: 500 },
      );
    }

    const body = await req.json().catch(() => ({}));
    const action = text(body.action, 40);

    let token;
    try {
      token = await getKrogerToken(clientId, clientSecret);
    } catch (err) {
      const status = err?.name === 'TimeoutError' ? 504 : 502;
      return Response.json({ error: String(err?.message || err) }, { status });
    }

    if (action === 'locations') {
      const limit = clampInt(body.limit, 10, 50);
      const radius = clampInt(body.radiusInMiles, 10, 50);
      const params = new URLSearchParams();
      const lat = Number(body.lat);
      const lon = Number(body.lon);
      const zip = text(body.zipCode, 10).trim();
      if (Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)) {
        params.set('filter.latLong.near', `${lat},${lon}`);
      } else if (/^\d{5}$/.test(zip)) {
        params.set('filter.zipCode.near', zip);
      } else {
        return Response.json({ error: 'locations needs lat+lon or a 5-digit zipCode' }, { status: 400 });
      }
      params.set('filter.radiusInMiles', String(radius));
      params.set('filter.limit', String(limit));
      if (body.chain) params.set('filter.chain', text(body.chain, 40));
      const data = await krogerGet(`/locations?${params.toString()}`, token).catch((err) => { throw err; });
      const locations = (Array.isArray(data?.data) ? data.data : []).map(mapLocation).filter(Boolean);
      return Response.json({ ok: true, source: 'kroger_api', locations });
    }

    if (action === 'products') {
      const locationId = text(body.locationId, 60).trim();
      const term = text(body.term, 120).trim();
      if (!locationId) return Response.json({ error: 'locationId is required' }, { status: 400 });
      if (!term) return Response.json({ error: 'term is required' }, { status: 400 });
      const limit = clampInt(body.limit, 20, 50);
      const params = new URLSearchParams();
      params.set('filter.term', term);
      params.set('filter.locationId', locationId);
      params.set('filter.limit', String(limit));
      const data = await krogerGet(`/products?${params.toString()}`, token);
      const ctx = { locationId, storeName: text(body.storeName, 120) || null, syncedAt: new Date().toISOString() };
      const items = (Array.isArray(data?.data) ? data.data : []).map((p) => mapKrogerProduct(p, ctx)).filter(Boolean);
      return Response.json({ ok: true, source: 'kroger_api', locationId, items });
    }

    return Response.json({ error: 'action must be "locations" or "products"' }, { status: 400 });
  } catch (err) {
    if (err?.name === 'TimeoutError') {
      return Response.json({ error: 'Kroger API timed out — try again' }, { status: 504 });
    }
    const status = Number.isFinite(err?.status) ? err.status : 500;
    return Response.json({ error: String(err?.message || err) }, { status });
  }
}
