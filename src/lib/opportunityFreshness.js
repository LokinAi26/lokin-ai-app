export const LIVE_TTL_MS = 8 * 60 * 60 * 1000;
export const JOB_CATEGORIES = new Set(["gig_app","w2_driver","courier_1099","medical_courier","package_courier","cannabis_delivery","alcohol_delivery","warehouse","other"]);
export function isFreshLive(item, now = Date.now()) {
  if (item?.live_status !== "live" || !item?.apply_url || !item?.source_url || !item?.verified_at) return false;
  const verified = Date.parse(item.verified_at);
  const expires = item.expires_at ? Date.parse(item.expires_at) : verified + LIVE_TTL_MS;
  return Number.isFinite(verified) && Number.isFinite(expires) && verified <= now && now < expires && now - verified < LIVE_TTL_MS;
}
export function dedupeFresh(items, categories, now = Date.now()) {
  const seen = new Set();
  return items.filter(x => isFreshLive(x, now) && (!categories || categories.has(x.category)))
    .sort((a,b) => String(b.verified_at).localeCompare(String(a.verified_at)))
    .filter(x => { const key = String(x.apply_url).toLowerCase(); if (seen.has(key)) return false; seen.add(key); return true; });
}
