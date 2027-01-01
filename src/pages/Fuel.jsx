import { useEffect, useState } from "react";
import { Fuel as FuelIcon, Tag, Percent, MapPin, Check, Radar } from "lucide-react";
import FillUpForm from "@/components/fuel/FillUpForm";
import { base44 } from "@/api/base44Client";
import { loadDriverPrefs } from "@/context/DriverPrefsContext";

export default function Fuel() {
  const [deals, setDeals] = useState([]);
  const [purchases, setPurchases] = useState([]);
  const [copied, setCopied] = useState("");
  const [scanning, setScanning] = useState("");

  // Google-Search-backed refresh of local gas discount updates: the scan
  // engine upserts FuelDeal records, which both this list and the navigation
  // map's FuelDealsOverlay (cheapest pumps along the active route) read.
  async function scanDeals() {
    setScanning("Scanning local gas discounts…");
    try {
      const prefs = await loadDriverPrefs();
      const res = await base44.functions.invoke("gas-deal-scan", {
        region: prefs?.region || "Hampton Roads, VA",
      });
      const d = res?.data || {};
      setScanning(d.ok ? `Updated ${d.created + d.updated} local deal${d.created + d.updated === 1 ? "" : "s"} from the web scan` : "Scan failed — try again");
      await load();
    } catch (e) {
      const status = e.response?.status;
      setScanning((status === 429 || status === 400) && e.response.data?.error ? e.response.data.error : "Scan failed — try again");
    }
    setTimeout(() => setScanning(""), 5000);
  }

  async function load() {
    const [d, p] = await Promise.all([
      base44.entities.FuelDeal.filter({}, "price_per_gallon", 100),
      base44.entities.FuelPurchase.filter({}, "-purchased_on", 100),
    ]);
    setDeals(d);
    setPurchases(p);
  }
  useEffect(() => { load(); }, []);

  function copy(code) {
    navigator.clipboard?.writeText(code);
    setCopied(code);
    setTimeout(() => setCopied(""), 1500);
  }

  const totalFuelSpend = purchases.reduce((s, p) => s + Number(p.total_paid || 0), 0);

  return (
    <div className="p-5 space-y-5">
      <div className="lokin-kicker lokin-kicker-lime">FUEL</div>
      <div className="flex items-center gap-2">
        <FuelIcon className="h-5 w-5 text-primary" />
        <h1 className="text-xl font-bold font-heading metal-text">Fuel Tracker & Deals</h1>
      </div>

      <div className="rounded-3xl border border-primary/40 bg-primary/[0.08] p-5 glow-border radial-fade">
        <div className="text-[11px] uppercase tracking-[0.18em] text-primary/80">Fuel spend tracked</div>
        <div className="text-4xl font-bold font-display text-primary text-glow mt-1">${totalFuelSpend.toFixed(2)}</div>
        <div className="text-xs text-white/55 mt-1.5">Based on fill-ups you log in LOKIN · no automatic cashback is issued</div>
      </div>

      <div>
        <div className="flex items-center justify-between gap-2 mb-2">
          <div className="text-sm font-semibold text-white/80">Saved Fuel Deals</div>
          <button
            onClick={scanDeals}
            disabled={Boolean(scanning)}
            className="flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary/10 px-3 py-1.5 text-[10px] font-bold tracking-[0.08em] text-primary disabled:opacity-50 active:scale-95 transition-transform"
          >
            <Radar className={`h-3.5 w-3.5 ${scanning ? "animate-pulse" : ""}`} />
            SCAN LOCAL DEALS
          </button>
        </div>
        {scanning && <div className="mb-2 text-xs text-white/60">{scanning}</div>}
        <div className="space-y-2">
          {deals.length === 0 && <div className="text-xs text-white/45 text-center py-3">No active deals — tap Scan Local Deals to pull the cheapest pumps near you.</div>}
          {deals.map((d) => {
            const net = (d.price_per_gallon - (d.discount_per_gallon || 0)).toFixed(2);
            return (
              <div key={d.id} className="rounded-2xl border border-white/10 lokin-panel lokin-card p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold text-sm text-white">{d.station}</div>
                    <div className="text-xs text-white/45 flex items-center gap-1"><MapPin className="h-3 w-3" />{d.address} · {d.distance_miles ?? "?"}mi</div>
                  </div>
                  <div className="text-right">
                    <div className="text-sm font-bold text-primary text-glow">${net}/gal</div>
                    <div className="text-xs line-through text-white/35">${d.price_per_gallon.toFixed(2)}</div>
                  </div>
                </div>
                <div className="flex items-center gap-2 mt-2">
                  {d.promo_code && (
                    <button
                      onClick={() => copy(d.promo_code)}
                      className="flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs font-mono font-semibold text-white"
                    >
                      {copied === d.promo_code ? <Check className="h-3 w-3 text-primary" /> : <Tag className="h-3 w-3 text-primary" />}
                      {d.promo_code}
                    </button>
                  )}
                  {(d.cashback_percent || 0) > 0 && (
                    <span className="flex items-center gap-1 text-xs text-primary font-medium">
                      <Percent className="h-3 w-3" />{d.cashback_percent}% cashback
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <FillUpForm onLogged={(p) => setPurchases((cur) => [p, ...cur])} />

      <div className="text-[10px] text-white/35 text-center">Fuel prices, promo codes, and cashback shown in saved deal records must be verified with the provider or station before purchase. LOKIN does not issue fuel rewards in this build.</div>

      {purchases.length > 0 && (
        <div>
          <div className="text-sm font-semibold text-white/80 mb-2">Recent Fill-ups</div>
          <div className="space-y-2">
            {purchases.map((p) => (
              <div key={p.id} className="flex items-center justify-between rounded-2xl border border-white/10 lokin-panel lokin-card p-3 text-sm">
                <div>
                  <div className="font-medium text-white">{p.station}</div>
                  <div className="text-xs text-white/45">{p.purchased_on} · {p.gallons} gal{p.location ? ` · ${p.location}` : ""}</div>
                  {(p.discount_amount > 0 || p.discount_code) && (
                    <div className="text-xs text-primary">${Number(p.discount_amount || 0).toFixed(2)} off{p.discount_code ? ` · ${p.discount_code}` : ""}</div>
                  )}
                </div>
                <div className="text-primary font-semibold text-sm">${Number(p.total_paid || 0).toFixed(2)}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}