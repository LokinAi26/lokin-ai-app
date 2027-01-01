import { useEffect, useState } from "react";
import { base44 } from "@/api/base44Client";
import { toast } from "@/components/ui/use-toast";

const PAGE_SIZE = 20;

// Admin-only list of driver item reports waiting for confirmation.
export default function ItemReportReview() {
  const [reports, setReports] = useState([]);
  const [busyId, setBusyId] = useState(null);

  async function load() {
    const page = await base44.entities.ItemLocationCorrection.filter(
      { status: "pending" },
      { sort: "-created_date", limit: PAGE_SIZE }
    );
    setReports(page.items);
  }

  useEffect(() => { load(); }, []);

  async function review(report, decision) {
    setBusyId(report.id);
    try {
      await base44.functions.invoke("reviewItemReport", { report_id: report.id, decision });
      window.base44NativeBridge?.haptics?.notification("success");
      toast({ title: decision === "accepted" ? "Location confirmed" : "Report rejected" });
      await load();
    } catch (error) {
      window.base44NativeBridge?.haptics?.notification("error");
      toast({ title: "Couldn't review report", description: error?.response?.data?.error || error?.message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  }

  if (!reports.length) return null;

  return (
    <section className="lokin-card p-4 space-y-3">
      <h2 className="text-xl font-bold text-foreground">Reports to confirm</h2>
      {reports.map((report) => (
        <div key={report.id} className="rounded-lg border border-border bg-muted p-3">
          <div className="font-semibold text-foreground">{report.item_name || "Store item"}</div>
          <div className="mt-1 text-sm text-muted-foreground">
            {report.store_id} · Aisle {report.reported_aisle || "not given"} · Shelf {report.reported_shelf || "not given"} · Confidence {report.confidence}/5
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className="lk-btn-primary-compact disabled:opacity-50" disabled={busyId !== null} onClick={() => review(report, "accepted")}>Confirm</button>
            <button type="button" className="lk-btn-outline-neutral disabled:opacity-50" disabled={busyId !== null} onClick={() => review(report, "rejected")}>Reject</button>
          </div>
        </div>
      ))}
    </section>
  );
}