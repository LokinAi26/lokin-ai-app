import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpLeft,
  ArrowUpRight,
  CircleDot,
  CornerUpLeft,
  CornerUpRight,
  Flag,
  Merge,
  RotateCw,
  Split,
  Undo2,
} from "lucide-react";

// ONE shared maneuver → icon mapping for every navigation surface
// (Kendall 2026-12-09 turn-sign accuracy pass). Before this module the
// locked banner (AiGps) and the HUD strip (NavHudStrip) carried two
// disagreeing mappings — the same turn could show a different sign
// depending on which surface rendered it, and NavHudStrip drew a
// refresh-style glyph for a U-turn. Both surfaces now resolve through
// here so a maneuver always reads the same way:
//
//   depart        → CircleDot (start point)
//   arrive        → Flag (destination)
//   uturn         → Undo2 — a real U-turn arrow, never a refresh glyph
//   roundabout    → RotateCw (circulation arrow)
//   merge         → Merge, fork → Split
//   sharp L/R     → ArrowLeft / ArrowRight (hard 90° arrow: turn NOW)
//   normal L/R    → CornerUpLeft / CornerUpRight (classic bent turn arrow)
//   slight L/R    → ArrowUpLeft / ArrowUpRight (diagonal = gentle fork/bear)
//   on ramp       → slight-right diagonal unless a modifier says otherwise
//   off ramp      → right arrow unless a modifier says otherwise
//   anything else → ArrowUp (straight / continue)
export function maneuverIcon(type, modifier) {
  const t = String(type || "").toLowerCase();
  const m = String(modifier || "").toLowerCase();
  if (t === "arrive") return Flag;
  if (t === "depart") return CircleDot;
  if (m.includes("uturn")) return Undo2;
  if (t.includes("roundabout") || t.includes("rotary")) return RotateCw;
  if (t === "merge") return Merge;
  if (t === "fork") return Split;
  if (m.includes("sharp left")) return ArrowLeft;
  if (m.includes("sharp right")) return ArrowRight;
  if (m.includes("slight left")) return ArrowUpLeft;
  if (m.includes("slight right")) return ArrowUpRight;
  if (m.includes("left")) return CornerUpLeft;
  if (m.includes("right")) return CornerUpRight;
  if (t === "on ramp") return ArrowUpRight;
  if (t === "off ramp") return ArrowRight;
  return ArrowUp;
}

// Convenience wrapper for a route step object ({ maneuver: { type, modifier } }).
export function maneuverIconForStep(step) {
  return maneuverIcon(step?.maneuver?.type, step?.maneuver?.modifier);
}

// Lane-strip arrow for one Mapbox lane indication. Same severity ladder
// as the maneuver mapping so the strip and the banner never disagree.
export function laneIndicationIcon(indication) {
  const v = String(indication || "").toLowerCase();
  if (v.includes("uturn")) return Undo2;
  if (v.includes("sharp left")) return ArrowLeft;
  if (v.includes("sharp right")) return ArrowRight;
  if (v.includes("slight left")) return ArrowUpLeft;
  if (v.includes("slight right")) return ArrowUpRight;
  if (v.includes("left")) return CornerUpLeft;
  if (v.includes("right")) return CornerUpRight;
  return ArrowUp; // "straight" / "through" / "none" / unknown
}
