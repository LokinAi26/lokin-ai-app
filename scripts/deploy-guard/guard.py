#!/usr/bin/env python3
"""
LOKIN Deploy Guard — pre-publish checks for the LOKIN AI app (Base44).

Runs four checks against the repo:

  1. RLS COVERAGE  (hard FAIL) — every base44/entities/*.jsonc must carry a
     top-level "rls" block. Entities without one are readable by anyone.
  2. SECRET SCAN   (hard FAIL) — no hardcoded secrets in base44/functions/**
     or src/**. Code reading from a secrets store / env is clean.
  3. LIST-LIMIT    (WARN) — entity list/filter calls that can pull >= 1000
     records at once: an explicit numeric limit >= 1000, or NO explicit
     limit at all (the platform default then applies — Base44's own
     monitoring describes unbounded reads as "up to 5,000 records at once").
  4. POLLING       (WARN) — setInterval / self-rescheduling setTimeout in
     src/** with a resolvable interval under 30,000 ms.

Exit code: 1 if any hard-FAIL check fails, else 0.
Stdlib only. Never prints a secret value — file, line, redacted shape only.

Usage:
    python3 guard.py [--repo <path>] [--report <path>] [--quiet]
"""

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

CODE_EXTS = {".js", ".jsx", ".ts", ".tsx"}
DEFAULT_REPORT = (
    Path.home() / "workspace" / "your_files" / "lokin-app" / "deploy-guard-last-run.json"
)
LIST_LIMIT_THRESHOLD = 1000
POLLING_THRESHOLD_MS = 30000


# --------------------------------------------------------------------------
# Shared helpers
# --------------------------------------------------------------------------

def strip_comments(text):
    """Remove // and /* */ comments that appear outside string literals.

    Works for both .jsonc and JS/TS sources. Newlines inside block comments
    are preserved so line numbers stay accurate.
    """
    out = []
    i, n = 0, len(text)
    instr = None
    esc = False
    while i < n:
        c = text[i]
        if instr:
            out.append(c)
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == instr:
                instr = None
            i += 1
            continue
        if c in "\"'`":
            instr = c
            out.append(c)
            i += 1
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                if text[i] == "\n":
                    out.append("\n")
                i += 1
            i += 2
            continue
        out.append(c)
        i += 1
    return "".join(out)


def call_args(text, open_paren_idx):
    """Return the argument string of a call whose '(' is at open_paren_idx."""
    depth = 0
    instr = None
    esc = False
    j = open_paren_idx
    while j < len(text):
        c = text[j]
        if instr:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == instr:
                instr = None
        elif c in "\"'`":
            instr = c
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return text[open_paren_idx + 1 : j]
        j += 1
    return text[open_paren_idx + 1 :]


def split_top_args(argstr):
    """Split a call-argument string on top-level commas."""
    parts, cur = [], ""
    depth = 0
    instr = None
    esc = False
    for c in argstr:
        if instr:
            cur += c
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == instr:
                instr = None
            continue
        if c in "\"'`":
            instr = c
            cur += c
            continue
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
        if c == "," and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += c
    if cur.strip():
        parts.append(cur)
    return [p.strip() for p in parts]


def line_of(text, idx):
    return text.count("\n", 0, idx) + 1


def rel(repo, path):
    try:
        return str(path.relative_to(repo))
    except ValueError:
        return str(path)


def iter_code_files(repo, subdirs):
    for sub in subdirs:
        root = repo / sub
        if not root.exists():
            continue
        for p in sorted(root.rglob("*")):
            if p.is_file() and p.suffix in CODE_EXTS:
                yield p


# --------------------------------------------------------------------------
# Check 1 — RLS coverage (hard FAIL)
# --------------------------------------------------------------------------

def top_level_keys(raw):
    """Top-level keys of a JSON/JSONC object, robust to comments.

    Primary path: strip comments, json.loads, read the keys. Fallback:
    brace-depth scan for "key": at depth 1 (covers trailing commas and
    other JSONC-isms the strict parser rejects).
    """
    cleaned = strip_comments(raw)
    try:
        obj = json.loads(cleaned)
        if isinstance(obj, dict):
            return set(obj.keys()), obj.get("name")
    except Exception:
        pass
    keys = set()
    depth = 0
    instr = None
    esc = False
    i = 0
    token = re.compile(r'"((?:[^"\\]|\\.)*)"\s*:')
    while i < len(cleaned):
        c = cleaned[i]
        if instr:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == instr:
                instr = None
            i += 1
            continue
        if c == '"':
            if depth == 1:
                m = token.match(cleaned, i)
                if m:
                    keys.add(m.group(1))
                    i = m.end()
                    continue
            instr = c
            i += 1
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
        i += 1
    return keys, None


def check_rls(repo):
    ent_dir = repo / "base44" / "entities"
    findings = []
    files = sorted(ent_dir.glob("*.jsonc")) if ent_dir.exists() else []
    for f in files:
        raw = f.read_text(errors="replace")
        keys, name = top_level_keys(raw)
        entity = name or f.stem
        if "rls" not in keys:
            findings.append(
                {"entity": entity, "file": rel(repo, f), "issue": "missing top-level \"rls\" block"}
            )
    return {
        "id": "rls_coverage",
        "title": "RLS coverage — every entity must carry an \"rls\" block",
        "severity": "FAIL",
        "status": "FAIL" if findings else "PASS",
        "scanned": len(files),
        "findings": findings,
        "count": len(findings),
    }


# --------------------------------------------------------------------------
# Check 2 — Secret scan (hard FAIL)
# --------------------------------------------------------------------------

KEY_SHAPES = [
    ("OpenAI-style key (sk-...)", re.compile(r"sk-[A-Za-z0-9_-]{20,}")),
    ("Anthropic-style key (sk-ant-...)", re.compile(r"sk-ant-[A-Za-z0-9_-]{16,}")),
    ("GitHub token (ghp_/github_pat_)", re.compile(r"(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})")),
    ("AWS access key id (AKIA...)", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("Slack token (xox...)", re.compile(r"xox[baprs]-[A-Za-z0-9-]{10,}")),
    ("Google API key (AIza...)", re.compile(r"AIza[0-9A-Za-z_-]{20,}")),
    ("Private key block", re.compile(r"-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----")),
]

SECRET_NAME = (
    r"(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|"
    r"auth[_-]?token|access[_-]?key|private[_-]?key|client[_-]?secret)"
)
ASSIGN_RE = re.compile(
    r"[\"']?(?P<name>[A-Za-z0-9_.-]*" + SECRET_NAME + r"[A-Za-z0-9_.-]*)[\"']?\s*[:=]\s*"
    r"(?P<q>[\"'`])(?P<val>(?:[^\"'`\\]|\\.){16,})(?P=q)",
    re.IGNORECASE,
)
ENV_READ_MARKERS = ("secrets.get", "Deno.env.get", "process.env", "import.meta.env", "env.get(")
PLACEHOLDER_RE = re.compile(
    r"^(your|xxx+|placeholder|example|dummy|changeme|redacted|test[-_ ]|sample|fake|none|null|undefined)",
    re.IGNORECASE,
)
ENV_NAME_RE = re.compile(r"^[A-Z][A-Z0-9_]{7,}$")  # a secret's NAME, not its value


def redacted_shape(value):
    v = value.strip()
    return f"<redacted: {len(v)} chars, starts '{v[:2]}…', ends '…{v[-2:]}'>"


def looks_like_real_secret(value):
    v = value.strip()
    if "${" in v:  # template interpolation — value comes from a variable
        return False
    if v.startswith(("http://", "https://")):  # an endpoint URL, not a credential
        return False
    if any(ch.isspace() for ch in v):  # prose / CSS classes / sentences
        return False
    if PLACEHOLDER_RE.match(v):
        return False
    if ENV_NAME_RE.match(v):  # e.g. required_secret: "MAPBOX_ACCESS_TOKEN"
        return False
    if len(set(v)) <= 2:  # "aaaa…" / "----" filler
        return False
    return True


def check_secrets(repo):
    findings = []
    scanned = 0
    for f in iter_code_files(repo, ["base44/functions", "src"]):
        scanned += 1
        raw = f.read_text(errors="replace")
        cleaned = strip_comments(raw)
        for lineno, line in enumerate(cleaned.splitlines(), start=1):
            if any(m in line for m in ENV_READ_MARKERS):
                continue  # reads from the secrets store / env — clean by design
            for label, rx in KEY_SHAPES:
                m = rx.search(line)
                if m:
                    findings.append(
                        {
                            "file": rel(repo, f),
                            "line": lineno,
                            "issue": f"known key shape: {label}",
                            "shape": redacted_shape(m.group(0)),
                        }
                    )
            for m in ASSIGN_RE.finditer(line):
                if looks_like_real_secret(m.group("val")):
                    findings.append(
                        {
                            "file": rel(repo, f),
                            "line": lineno,
                            "issue": f"long literal assigned to secret-like name '{m.group('name')}'",
                            "shape": redacted_shape(m.group("val")),
                        }
                    )
    return {
        "id": "secret_scan",
        "title": "Secret scan — no hardcoded secrets in functions or src",
        "severity": "FAIL",
        "status": "FAIL" if findings else "PASS",
        "scanned": scanned,
        "findings": findings,
        "count": len(findings),
    }


# --------------------------------------------------------------------------
# Check 3 — List-limit (WARN)
# --------------------------------------------------------------------------

ENTITY_CALL_RE = re.compile(r"\.entities\.([A-Za-z0-9_]+)\.(list|filter)\s*\(")


def check_list_limits(repo):
    findings = []
    scanned_calls = 0
    for f in iter_code_files(repo, ["src", "base44/functions"]):
        raw = f.read_text(errors="replace")
        cleaned = strip_comments(raw)
        for m in ENTITY_CALL_RE.finditer(cleaned):
            scanned_calls += 1
            args = split_top_args(call_args(cleaned, m.end() - 1))
            numeric = [a for a in args if re.fullmatch(r"\d[\d_]*", a)]
            line = line_of(cleaned, m.start())
            base = {"file": rel(repo, f), "line": line, "entity": m.group(1), "call": m.group(2)}
            if numeric:
                limit = int(numeric[-1].replace("_", ""))
                if limit >= LIST_LIMIT_THRESHOLD:
                    findings.append({**base, "issue": f"explicit limit {limit} >= {LIST_LIMIT_THRESHOLD}", "limit": limit})
            else:
                findings.append(
                    {
                        **base,
                        "issue": "no explicit limit — platform default applies (Base44 monitoring: unbounded reads pull up to 5,000 records)",
                        "limit": None,
                    }
                )
    explicit = sum(1 for x in findings if x.get("limit") is not None)
    return {
        "id": "list_limits",
        "title": "List-limit — entity list/filter calls that can pull >= 1,000 records",
        "severity": "WARN",
        "status": "WARN" if findings else "PASS",
        "scanned": scanned_calls,
        "findings": findings,
        "count": len(findings),
        "explicit_big_limit": explicit,
        "no_explicit_limit": len(findings) - explicit,
    }


# --------------------------------------------------------------------------
# Check 4 — Polling (WARN)
# --------------------------------------------------------------------------

CONST_DEF_RE = re.compile(r"\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([^;]+);")
NUM_EXPR_CHARS = re.compile(r"^[\d\s\*\+\-\(\)\.]+$")


def eval_num_expr(expr, consts, depth=0):
    """Evaluate a simple numeric expression / same-file const identifier."""
    expr = expr.strip().rstrip(",")
    if depth > 4 or not expr:
        return None
    if re.fullmatch(r"\d[\d_]*", expr):
        return int(expr.replace("_", ""))
    if re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", expr):
        if expr in consts:
            return eval_num_expr(consts[expr], consts, depth + 1)
        return None
    if NUM_EXPR_CHARS.match(expr):
        try:
            val = eval(expr, {"__builtins__": {}}, {})  # numbers + * + - ( ) only
            return int(val)
        except Exception:
            return None
    return None


def check_polling(repo):
    findings = []
    scanned = 0
    for f in iter_code_files(repo, ["src"]):
        scanned += 1
        raw = f.read_text(errors="replace")
        cleaned = strip_comments(raw)
        consts = {m.group(1): m.group(2).strip() for m in CONST_DEF_RE.finditer(cleaned)}
        for kind in ("setInterval", "setTimeout"):
            for m in re.finditer(r"\b" + kind + r"\s*\(", cleaned):
                args = split_top_args(call_args(cleaned, m.end() - 1))
                if len(args) < 2:
                    continue
                ms = eval_num_expr(args[1], consts)
                if ms is None or ms >= POLLING_THRESHOLD_MS:
                    continue
                if kind == "setTimeout" and "setTimeout" not in args[0]:
                    continue  # one-shot timeout, not a loop
                findings.append(
                    {
                        "file": rel(repo, f),
                        "line": line_of(cleaned, m.start()),
                        "issue": f"{kind} interval {ms} ms < {POLLING_THRESHOLD_MS} ms",
                        "interval_ms": ms,
                        "kind": kind,
                    }
                )
    findings.sort(key=lambda x: (x["file"], x["line"]))
    return {
        "id": "polling",
        "title": "Polling — timers in src firing faster than every 30s",
        "severity": "WARN",
        "status": "WARN" if findings else "PASS",
        "scanned": scanned,
        "findings": findings,
        "count": len(findings),
    }


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------

def main(argv=None):
    ap = argparse.ArgumentParser(description="LOKIN Deploy Guard")
    ap.add_argument(
        "--repo",
        default=str(Path(__file__).resolve().parents[2]),
        help="repo root (default: three levels above this script)",
    )
    ap.add_argument("--report", default=str(DEFAULT_REPORT), help="JSON report path")
    ap.add_argument("--quiet", action="store_true", help="suppress per-finding lines")
    ns = ap.parse_args(argv)

    repo = Path(ns.repo).resolve()
    if not (repo / "base44" / "entities").exists():
        print(f"ERROR: {repo} does not look like the LOKIN app repo (no base44/entities).")
        return 2

    checks = [check_rls(repo), check_secrets(repo), check_list_limits(repo), check_polling(repo)]
    hard_fail = any(c["severity"] == "FAIL" and c["status"] == "FAIL" for c in checks)
    verdict = "FAIL" if hard_fail else "PASS"

    print("=" * 72)
    print(f"LOKIN DEPLOY GUARD — {verdict}")
    print(f"Repo: {repo}")
    print(f"Run:  {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
    print("=" * 72)
    for c in checks:
        print(f"\n[{c['status']}] {c['title']}  (severity: {c['severity']}, scanned: {c['scanned']}, findings: {c['count']})")
        if c["id"] == "list_limits":
            print(f"       explicit limit >= {LIST_LIMIT_THRESHOLD}: {c['explicit_big_limit']} | no explicit limit: {c['no_explicit_limit']}")
        if not ns.quiet:
            for fd in c["findings"]:
                loc = fd.get("entity") or fd.get("file", "")
                line = f":{fd['line']}" if "line" in fd else ""
                extra = f" [{fd['shape']}]" if "shape" in fd else ""
                print(f"  - {loc}{line} — {fd['issue']}{extra}")
    print("\n" + "=" * 72)
    print(f"OVERALL: {verdict}  (exit code {1 if hard_fail else 0})")
    print("=" * 72)

    report = {
        "tool": "lokin-deploy-guard",
        "version": 1,
        "ran_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "repo": str(repo),
        "verdict": verdict,
        "exit_code": 1 if hard_fail else 0,
        "checks": checks,
    }
    report_path = Path(ns.report)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, indent=2) + "\n")
    print(f"JSON report: {report_path}")
    return 1 if hard_fail else 0


if __name__ == "__main__":
    sys.exit(main())
