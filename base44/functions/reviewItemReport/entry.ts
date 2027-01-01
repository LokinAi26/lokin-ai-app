import { createClientFromRequest } from "npm:@base44/sdk@0.8.40";

// Admin decision on a driver's item-location report. Accepting applies it to
// the shared LocatorItem; rejecting only closes the report.
function weightedAverage(previous: unknown, previousWeight: number, observed: number, weight: number) {
  const prior = Number(previous);
  if (previous == null || !Number.isFinite(prior)) return observed;
  return (prior * previousWeight + observed * weight) / (previousWeight + weight);
}

export default async function reviewItemReport(req: Request) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e: any) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    if (user.role !== "admin") return Response.json({ error: "Admin only" }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const reportId = String(body.report_id || "").trim();
    const decision = String(body.decision || "");
    if (!reportId) return Response.json({ error: "report_id is required" }, { status: 400 });
    if (!["accepted", "rejected"].includes(decision)) {
      return Response.json({ error: "decision must be accepted or rejected" }, { status: 400 });
    }

    const notFoundToNull = (e: any) => (e.status === 404 ? null : Promise.reject(e));
    const db = base44.asServiceRole.entities;
    const report = await db.ItemLocationCorrection.get(reportId).catch(notFoundToNull);
    if (!report) return Response.json({ error: "Report not found" }, { status: 404 });
    if (report.status !== "pending") return Response.json({ error: "Report already reviewed" }, { status: 409 });

    if (decision === "accepted") {
      const item = await db.LocatorItem.get(report.item_key).catch(notFoundToNull);
      if (!item) return Response.json({ error: "Item no longer exists" }, { status: 404 });
      const weight = Number(report.confidence || 1) / 5;
      const previousWeight = Math.max(Number(item.confidence_weight_total || 0), 0);
      await db.LocatorItem.update(item.id, {
        aisle: report.reported_aisle || item.aisle,
        shelf: report.reported_shelf || item.shelf,
        map_x: weightedAverage(item.map_x, previousWeight, Number(report.map_x), weight),
        map_y: weightedAverage(item.map_y, previousWeight, Number(report.map_y), weight),
        map_verified: true,
        driver_reports_count: Number(item.driver_reports_count || 0) + 1,
        confidence_weight_total: previousWeight + weight,
        report_count: Number(item.report_count || 0) + 1,
        last_driver_report: new Date().toISOString(),
        reported_by: report.user_id,
        verification: "driver_report",
      });
    }

    await db.ItemLocationCorrection.update(report.id, { status: decision });
    return Response.json({ ok: true, status: decision });
  } catch (error) {
    console.error("[reviewItemReport] failed", error);
    return Response.json({ error: "Failed to review report" }, { status: 500 });
  }
}