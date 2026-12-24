# LOKIN Deploy Guard

Pre-publish checks for the LOKIN AI app (Base44 app `6a7a1c830b6bae64604c3139`).
One Python 3 script, standard library only — no installs, no dependencies.

```bash
python3 scripts/deploy-guard/guard.py            # full report
python3 scripts/deploy-guard/guard.py --quiet    # counts only
python3 scripts/deploy-guard/guard.py --repo <path> --report <path>
```

Exit code is **1 when any hard-FAIL check fails**, 0 otherwise. A JSON report is
written to `~/workspace/your_files/lokin-app/deploy-guard-last-run.json` on every
run (override with `--report`).

## The four checks

| # | Check | Severity | What it does |
|---|-------|----------|--------------|
| 1 | RLS coverage | **hard FAIL** | Every `base44/entities/*.jsonc` must contain a top-level `"rls"` block. JSONC comments are stripped outside strings and the top level is parsed properly (strict JSON first, brace-depth scan as fallback), so a nested or commented-out `"rls"` does not count. Each missing entity is reported by name. An entity with no access rules is readable by anyone — this is the hole behind Base44's Dec 12 security scan (74 findings). |
| 2 | Secret scan | **hard FAIL** | Scans `base44/functions/**` and `src/**` (js/jsx/ts/tsx) for (a) known key shapes — `sk-…`, `sk-ant-…`, `ghp_…` / `github_pat_…`, `AKIA…`, `xox…`, `AIza…`, private-key blocks — and (b) long string literals (≥16 chars) assigned to secret-like names (`api_key`, `secret`, `token`, `password`, `authorization`, …). Code that reads from the secrets store (`secrets.get`, `Deno.env.get`, `process.env`, `import.meta.env`) is clean by design and never flagged; neither are endpoint URLs, env-var *names* (e.g. `required_secret: "MAPBOX_ACCESS_TOKEN"`), template interpolations, prose/CSS strings, or placeholders. **A matched value is never printed** — reports carry file, line, and a redacted shape (length + first/last two chars) only. |
| 3 | List-limit | WARN | Finds `.entities.<Name>.list(...)` / `.filter(...)` calls in `src/**` and `base44/functions/**` that can pull ≥1,000 records at once: an explicit numeric limit ≥1000, **or no explicit numeric limit at all** — with no limit the platform default applies, which Base44's own monitoring describes as "reads up to 5,000 records at once." Reported with file + line + entity, split into the two classes in the summary. Warnings are for human review; many no-limit calls are over small per-driver tables today, but each one grows with the data. |
| 4 | Polling | WARN | Finds `setInterval` and self-rescheduling `setTimeout` in `src/**` whose interval resolves to under 30,000 ms. The delay may be a literal, a simple arithmetic expression (`5 * 60 * 1000`), or a same-file `const` — all are resolved. Reported with file + line + interval. Most hits are local UI timers (countdowns, signal indicators); they are warnings for human review, not verdicts. The one class that matters is timers that re-fetch data — Base44's monitoring flagged `main.js:249` ("reloads data every few seconds"), and this check finds it. |

## How it wires into the publish flow

The publish flow for this app is:

```
eject -> npx vite build -> base44 site deploy
```

Run the guard **after the build, before `base44 site deploy`**:

```bash
python3 scripts/deploy-guard/guard.py || { echo "DEPLOY GUARD: hard FAIL — publish stopped"; exit 1; }
```

A hard FAIL (missing RLS block, hardcoded secret) stops the publish. WARN
findings do not stop a publish; they are reviewed by a human.

Base44's own builder publishes from Base44's side and bypasses this local
gate — that is what the daily audit is for: cron job
`lokin-deploy-guard-daily-audit` (~7:40 AM ET) re-runs the guard against the
repo as synced back from GitHub, diffs against the previous run's JSON, and
reports only when a check newly fails, new findings appear, or a failing
check recovers.

## Baseline (first run, Dec 24, 2026, HEAD da390077)

- RLS coverage: **FAIL — 39 of 491 entities missing `rls`** (AvoidPlace,
  BlockedCustomer, AIModelEvaluation, User, EmergencyContact, …). This is the
  known open security item; the fix is the Base44 builder lockdown prompt.
- Secret scan: **PASS — 0 findings** across 398 files (functions read keys via
  `secrets.get`, as designed).
- List-limit: WARN — 254 entity list/filter calls scanned; 135 with no
  explicit limit (0 with an explicit limit ≥1000), across 59 files. Base44's
  Dec 12 monitoring counted ~31 places / 21 files with its own heuristic on
  older code; this check counts every unbounded entity call.
- Polling: WARN — 16 timers under 30s, including `src/legacy/main.js:249`
  (10s), the exact line Base44 flagged.
