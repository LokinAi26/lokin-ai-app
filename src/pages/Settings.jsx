import { useEffect, useState } from "react";
import { Save, Check, Trash2 } from "lucide-react";
import { base44 } from "@/api/base44Client";
import { getCachedUserId } from "@/lib/driverPrefsCache";
import { useAuth } from "@/lib/AuthContext";
import { useDriverPrefs } from "@/context/DriverPrefsContext";
import { observeGoalSet } from "@/architecture/seams/index";
import { syncPendingEventsSoon } from "@/lib/eventSyncWiring";
import { OPTIMIZATION_MODES, DAILY_GOAL_PRESETS } from "@/lib/deliveryLabels";
import { USER_TYPES } from "@/lib/userTypes";
import {
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogFooter,
  AlertDialogTitle, AlertDialogDescription, AlertDialogAction, AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import CommerceCredentials from "@/components/CommerceCredentials";
import InventoryMonitor from "@/components/InventoryMonitor";
import StockAlertSetup from "@/components/StockAlertSetup";
import OpenAICreditUsageGuardian from "@/components/OpenAICreditUsageGuardian";
import { getAiConsent, setAiConsent } from "@/lib/aiConsent";

export default function Settings() {
  const { user, refreshUser } = useAuth();
  const [prefs, setPrefs] = useState(null);
  const [form, setForm] = useState(null);
  const [saved, setSaved] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const [deleting, setDeleting] = useState(false);
  // Approach-alert mute (2026-11-17): same localStorage key the live map reads,
  // so toggling it here updates the map instantly on the next session.
  const [approachMuted, setApproachMuted] = useState(
    () => { try { return localStorage.getItem("lokin:approachMuted") === "1"; } catch { return false; } }
  );
  function toggleApproachMuted() {
    setApproachMuted((m) => {
      const next = !m;
      try { localStorage.setItem("lokin:approachMuted", next ? "1" : "0"); } catch { /* private mode */ }
      return next;
    });
  }

  // Shared single-fetch source for the DriverPreference row.
  const { prefs: sharedPrefs, refreshPrefs } = useDriverPrefs();

  const [aiProcessingOn, setAiProcessingOn] = useState(() => getAiConsent() === "granted");

  function toggleAiProcessing() {
    const next = !aiProcessingOn;
    setAiConsent(next ? "granted" : "denied");
    setAiProcessingOn(next);
  }

  async function deleteAccount() {
    setDeleting(true);
    try {
      const me = await refreshUser();
      const uid = me?.id;
      if (!uid) throw new Error("no user session");
      const [prefsList, blocked, fuel, avoid, earnings, offers, locators, gigs, purchases] = await Promise.all([
        base44.entities.DriverPreference.filter({ created_by_id: uid }, "-created_date", 500),
        base44.entities.BlockedCustomer.filter({ created_by_id: uid }, "-created_date", 500),
        base44.entities.FuelPurchase.filter({ created_by_id: uid }, "-created_date", 500),
        base44.entities.AvoidPlace.filter({ created_by_id: uid }, "-created_date", 500),
        base44.entities.Earning.filter({ created_by_id: uid }, "-created_date", 500),
        base44.entities.Offer.filter({ created_by_id: uid }, "-created_date", 500),
        base44.entities.LocatorItem.filter({ created_by_id: uid }, "-created_date", 500),
        base44.entities.GigTask.filter({ assigned_to_id: uid }, "-created_date", 500),
        base44.entities.Base44Purchase.filter({ appUserId: uid }, "-created_date", 500),
      ]);
      await Promise.all([
        ...prefsList.map((p) => base44.entities.DriverPreference.delete(p.id)),
        ...blocked.map((b) => base44.entities.BlockedCustomer.delete(b.id)),
        ...fuel.map((f) => base44.entities.FuelPurchase.delete(f.id)),
        ...avoid.map((a) => base44.entities.AvoidPlace.delete(a.id)),
        ...earnings.map((e) => base44.entities.Earning.delete(e.id)),
        ...offers.map((o) => base44.entities.Offer.delete(o.id)),
        ...locators.map((l) => base44.entities.LocatorItem.delete(l.id)),
        ...gigs.map((g) => base44.entities.GigTask.delete(g.id)),
        ...purchases.map((p) => base44.entities.Base44Purchase.delete(p.id)),
      ]);
    } catch (e) {
      console.error("deleteAccount: purge failed", e);
    }
    try {
      await base44.functions.invoke("delete-account", {});
      await base44.auth.logout("/login");
    } catch (e) {
      console.error("deleteAccount: account record deletion failed", e);
      setDeleting(false);
    }
  }

  // Seed the form once from the shared preference row (one app-level fetch);
  // never clobber edits already in progress.
  useEffect(() => {
    if (!sharedPrefs || form) return;
    const def = sharedPrefs;
    setPrefs(def);
    setForm({
      user_type: "driver",
      vehicle_mpg: 26,
      gas_price: 3.45,
      min_per_hour: 22,
      target_per_mile: 1.5,
      max_wait_minutes: 15,
      earnings_intelligence_enabled: true,
      mileage_cost: 0.67,
      daily_goal: 150,
      weekly_goal: 850,
      daily_hours_goal: 8,
      optimization_mode: "most_profit",
      accepted_categories: ["food_pickup", "grocery_shop_deliver", "grocery_pickup", "retail", "package"],
      ...(def || {}),
      human_acceptance_required: true,
    });
  }, [sharedPrefs, form]);

  function set(k, v) { setForm({ ...form, [k]: v }); setSaved(false); }

  async function save() {
    const data = { ...form };
    delete data.id; delete data.created_date; delete data.updated_date; delete data.created_by_id;
    const prevGoal = prefs?.daily_goal;
    let res;
    if (prefs?.id) res = await base44.entities.DriverPreference.update(prefs.id, data);
    else res = await base44.entities.DriverPreference.create(data);
    setPrefs(res); setSaved(true);
    refreshPrefs(); // keep the shared row in sync for every consumer
    // M1 WP8 observational dual-write (I75): an explicit daily-goal change
    // appends GOAL_SET to the IndexedDB event log. The legacy
    // DriverPreference write above is already committed and unaffected —
    // this is fire-and-forget and never throws into the save flow.
    const nextGoal = data.daily_goal;
    if (
      typeof nextGoal === "number" && Number.isFinite(nextGoal) && nextGoal > 0 &&
      nextGoal !== prevGoal
    ) {
      getCachedUserId()
        .then((uid) => observeGoalSet(uid || "unknown-driver", nextGoal))
        .then(() => syncPendingEventsSoon())
        .catch(() => {});
    }
  }

  if (!form) return <div className="p-6 text-sm text-white/60">Loading…</div>;

  return (
    <div className="p-4 space-y-5">
      <div className="lokin-kicker lokin-kicker-lime">SETTINGS</div>
      <h1 className="text-2xl font-bold font-heading metal-text">Settings</h1>

      <Section title="I am a…">
        <div className="flex flex-wrap gap-2">
          {USER_TYPES.map((t) => (
            <button key={t.value} onClick={() => set("user_type", t.value)}
              className={`flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium border transition-colors ${form.user_type === t.value ? "border-primary bg-primary/15 text-primary" : "border-white/10 bg-white/[0.03] text-white/60"}`}>
              <span>{t.emoji}</span> {t.label}
            </button>
          ))}
        </div>
      </Section>

      <Section title="Vehicle & Fuel">
        <Field label="Vehicle MPG"><Num value={form.vehicle_mpg} onChange={(v) => set("vehicle_mpg", v)} /></Field>
        <Field label="Fuel price $/gal"><Num value={form.gas_price} onChange={(v) => set("gas_price", v)} step={0.01} /></Field>
        <Field label="Mileage cost $/mi"><Num value={form.mileage_cost} onChange={(v) => set("mileage_cost", v)} step={0.01} /></Field>
      </Section>

      <Section title="Earnings Goals">
        <Field label="Min hourly rate $/hr"><Num value={form.min_per_hour} onChange={(v) => set("min_per_hour", v)} /></Field>
        <Field label="Target net $/mile"><Num value={form.target_per_mile} onChange={(v) => set("target_per_mile", v)} step={0.05} /></Field>
        <Field label="Max wait tolerance (minutes)"><Num value={form.max_wait_minutes} onChange={(v) => set("max_wait_minutes", v)} /></Field>
        <Field label="Daily hours goal"><Num value={form.daily_hours_goal} onChange={(v) => set("daily_hours_goal", v)} /></Field>
        <div>
          <div className="text-xs text-white/60 mb-1">Daily goal</div>
          <div className="flex flex-wrap gap-2">
            {DAILY_GOAL_PRESETS.map((g) => (
              <button key={g} onClick={() => set("daily_goal", g)}
                className={`rounded-full px-3 py-1.5 text-xs font-medium border transition-colors ${form.daily_goal === g ? "border-primary bg-primary/15 text-primary" : "border-white/10 bg-white/[0.03] text-white/60"}`}>
                ${g}
              </button>
            ))}
            <input type="number" inputMode="decimal" value={form.daily_goal ?? ""}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => set("daily_goal", e.target.value === "" ? "" : Math.max(0, Number(e.target.value)))}
              className="w-20 rounded-lg border border-white/10 bg-white/[0.03] px-2 py-1.5 text-sm text-white" placeholder="Custom" />
          </div>
        </div>
        <Field label="Weekly goal $"><Num value={form.weekly_goal} onChange={(v) => set("weekly_goal", v)} /></Field>
      </Section>

      <Section title="Earnings Intelligence">
        <button
          type="button"
          onClick={() => set("earnings_intelligence_enabled", !form.earnings_intelligence_enabled)}
          className={`w-full rounded-2xl border px-4 py-3 text-left transition-colors ${form.earnings_intelligence_enabled ? "border-primary/35 bg-primary/[0.07]" : "border-white/10 bg-white/[0.03]"}`}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-bold text-white">Earnings Intelligence</div>
              <div className="mt-0.5 text-[11px] text-white/45">Rank verified offers by net rate, destination value, sequence value, and friction.</div>
            </div>
            <span className={`rounded-full border px-2.5 py-1 text-[10px] font-black ${form.earnings_intelligence_enabled ? "border-primary/35 bg-primary/10 text-primary" : "border-white/10 text-white/40"}`}>
              {form.earnings_intelligence_enabled ? "ON" : "OFF"}
            </span>
          </div>
        </button>
        <div className="rounded-2xl border border-primary/20 bg-primary/[0.035] p-3 text-[10px] leading-relaxed text-white/50">
          Driver confirmation is permanently required for third-party offers. LOKIN never auto-accepts or bypasses platform controls.
        </div>
      </Section>

      <Section title="Default Optimization Mode">
        <div className="flex flex-wrap gap-2">
          {OPTIMIZATION_MODES.map((m) => (
            <button key={m.value} onClick={() => set("optimization_mode", m.value)}
              className={`rounded-full px-3 py-1.5 text-xs font-medium border transition-colors ${form.optimization_mode === m.value ? "border-accent bg-accent/15 text-accent" : "border-white/10 bg-white/[0.03] text-white/60"}`}>
              {m.label}
            </button>
          ))}
        </div>
      </Section>

      <Section title="Navigation">
        <button
          type="button"
          onClick={toggleApproachMuted}
          className={`w-full rounded-2xl border px-4 py-3 text-left transition-colors ${approachMuted ? "border-white/10 bg-white/[0.03]" : "border-primary/35 bg-primary/[0.07]"}`}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-bold text-white">Approach Alerts</div>
              <div className="mt-0.5 text-[11px] text-white/45">Spoken warnings for hazards and delivery zones you reported near your route.</div>
            </div>
            <span className={`rounded-full border px-2.5 py-1 text-[10px] font-black ${approachMuted ? "border-white/10 text-white/40" : "border-primary/35 bg-primary/10 text-primary"}`}>
              {approachMuted ? "MUTED" : "ON"}
            </span>
          </div>
        </button>
      </Section>

      <button onClick={save} className="w-full rounded-2xl bg-primary text-primary-foreground font-bold py-3.5 glow-primary flex items-center justify-center gap-2 select-none">
        {saved ? <><Check className="h-4 w-4" /> Saved</> : <><Save className="h-4 w-4" /> Save settings</>}
      </button>

      <Section title="AI Processing">
        <p className="text-xs leading-relaxed text-white/60">
          When allowed, your Ask LOKIN and voice requests are sent to OpenAI to generate answers. When off, no request leaves the app for AI processing.
        </p>
        <button
          type="button"
          onClick={toggleAiProcessing}
          className={`w-full rounded-2xl border px-4 py-3 text-left transition-colors ${aiProcessingOn ? "border-primary/35 bg-primary/[0.07]" : "border-white/10 bg-white/[0.03]"}`}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="text-sm font-bold text-white">AI Processing</div>
            <span className={`rounded-full border px-2.5 py-1 text-[10px] font-black ${aiProcessingOn ? "border-primary/35 bg-primary/10 text-primary" : "border-white/10 text-white/40"}`}>
              {aiProcessingOn ? "ON" : "OFF"}
            </span>
          </div>
        </button>
      </Section>

      <OpenAICreditUsageGuardian />

      {user?.role === "admin" && <CommerceCredentials />}

      <InventoryMonitor />

      <StockAlertSetup prefs={prefs} onSaved={(p) => setPrefs(p)} />

      <div className="rounded-3xl border border-destructive/30 bg-destructive/[0.06] p-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-destructive mb-1">
          <Trash2 className="h-4 w-4" /> Delete Account
        </div>
        <p className="text-xs text-white/60 mb-3">
          Permanently remove your account and all LOKIN AI data. This cannot be undone.
        </p>
        <button onClick={() => setDeleteOpen(true)} className="w-full rounded-xl border border-destructive/40 bg-destructive/10 text-destructive font-bold py-2.5 text-sm flex items-center justify-center gap-2 select-none">
          <Trash2 className="h-4 w-4" /> Delete Account
        </button>
      </div>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent className="max-w-sm rounded-3xl border-destructive/30">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-destructive">Delete account permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              This will sign you out and erase your LOKIN AI profile, preferences, and history. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-xl">Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={deleteAccount} disabled={deleting} className="rounded-xl bg-destructive text-destructive-foreground hover:bg-destructive">
              {deleting ? "Erasing…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function Section({ title, children }) {
  return (
    <div className="rounded-3xl border border-white/10 lokin-panel lokin-card p-4 space-y-3">
      <div className="text-xs font-semibold uppercase tracking-[0.18em] text-primary/80">{title}</div>
      {children}
    </div>
  );
}
function Field({ label, children }) {
  return (
    <div>
      <div className="text-xs text-white/60 mb-1">{label}</div>
      {children}
    </div>
  );
}
function Num({ value, onChange, step = 1 }) {
  return (
    <input type="number" inputMode="decimal" min="0" value={value ?? ""} step={step}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => {
        const raw = e.target.value;
        if (raw === "") return onChange("");
        const next = Number(raw);
        if (Number.isFinite(next)) onChange(Math.max(0, next));
      }}
      className="w-full rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-sm text-white" />
  );
}