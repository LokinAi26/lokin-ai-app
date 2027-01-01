import { createClientFromRequest } from "npm:@base44/sdk@0.8.40";

function finite(value: unknown, label: string) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${label} must be a finite number`);
  return parsed;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export default async function reportItemLocation(req: Request) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user?.id) return Response.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const itemId = String(body.item_id || "").trim();
    const latitude = finite(body.driver_latitude, "driver_latitude");
    const longitude = finite(body.driver_longitude, "driver_longitude");
    const confidence = clamp(Math.round(finite(body.confidence, "confidence")), 1, 5);

    if (!itemId) return Response.json({ error: "item_id is required" }, { status: 400 });

    const item = await base44.asServiceRole.entities.LocatorItem.get(itemId).catch(() => null);
    if (!item?.id) return Response.json({ error: "LocatorItem not found" }, { status: 404 });

    // Reports never touch the shared item directly: an admin confirms them
    // through reviewItemReport first.
    const reports = base44.asServiceRole.entities.ItemLocationCorrection;
    const report = {
      user_id: String(user.id),
      store_id: String(item.store || "unknown"),
      item_key: String(item.id),
      item_name: String(item.name || ""),
      reported_aisle: String(body.aisle ?? "").trim().slice(0, 50),
      reported_shelf: String(body.shelf ?? "").trim().slice(0, 50),
      map_x: longitude,
      map_y: latitude,
      confidence,
      status: "pending",
      created_at_client: new Date().toISOString(),
    };

    // One open report per driver per item: a newer report replaces the older one.
    const open = await reports.filter({ user_id: report.user_id, item_key: report.item_key, status: "pending" }, "-created_date", 1);
    const saved = open?.[0] ? await reports.update(open[0].id, report) : await reports.create(report);

    console.log("[reportItemLocation] pending", { driver_id: user.id, item_id: item.id, confidence });
    return Response.json({ ok: true, report_id: saved.id, status: "pending" });
  } catch (error) {
    console.error("[reportItemLocation] failed", error);
    return Response.json({ error: error instanceof Error ? error.message : "Failed to report item location" }, { status: 500 });
  }
}