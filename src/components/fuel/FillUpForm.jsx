import { useState } from "react";
import { format } from "date-fns";
import { Plus } from "lucide-react";
import { base44 } from "@/api/base44Client";

const emptyForm = () => ({
  station: "", location: "", date: format(new Date(), "yyyy-MM-dd"), gallons: "", total: "", code: "", discount: "",
});

const FIELDS = [
  { key: "station", label: "Station", placeholder: "Station name" },
  { key: "location", label: "Location", placeholder: "Address or city" },
  { key: "date", label: "Date", type: "date" },
  { key: "gallons", label: "Gallons", type: "number", placeholder: "0.0" },
  { key: "total", label: "Total paid ($)", type: "number", placeholder: "After discount" },
  { key: "discount", label: "Discount ($)", type: "number", placeholder: "0.00", optional: true },
  { key: "code", label: "Discount code", placeholder: "Optional", optional: true, wide: true },
];

export default function FillUpForm({ onLogged }) {
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const ready = FIELDS.every((f) => f.optional || form[f.key].trim());

  async function submit(e) {
    e.preventDefault();
    setError("");
    setSaving(true);
    try {
      const created = await base44.entities.FuelPurchase.create({
        station: form.station.trim(),
        location: form.location.trim(),
        gallons: Number(form.gallons),
        total_paid: Number(form.total),
        discount_code: form.code.trim(),
        discount_amount: Number(form.discount || 0),
        cashback_earned: 0,
        purchased_on: form.date,
      });
      setForm(emptyForm());
      onLogged(created);
    } catch (err) {
      setError("Your fill-up wasn't saved. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <div className="text-sm font-semibold text-white/80 mb-2">Log a Fill-up</div>
      <div className="grid grid-cols-2 gap-2">
        {FIELDS.map((f) => (
          <label key={f.key} className={`min-w-0 text-xs text-white/60 ${f.wide ? "col-span-2" : ""}`}>
            {f.label}
            <input
              value={form[f.key]}
              onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
              type={f.type || "text"}
              min={f.type === "number" ? "0" : undefined}
              step={f.type === "number" ? "any" : undefined}
              placeholder={f.placeholder}
              className="mt-1 w-full min-h-11 rounded-xl border border-white/10 bg-white/[0.03] px-2.5 py-2 text-sm text-white placeholder:text-white/30"
            />
          </label>
        ))}
      </div>
      {error && <div role="alert" className="mt-2 text-xs text-destructive">{error}</div>}
      <button type="submit" disabled={!ready || saving} className="mt-2 w-full rounded-xl bg-primary text-primary-foreground py-2.5 text-sm font-bold disabled:opacity-60 flex items-center justify-center gap-1.5 glow-primary">
        <Plus className="h-4 w-4" /> {saving ? "Saving…" : "Log fill-up"}
      </button>
    </form>
  );
}