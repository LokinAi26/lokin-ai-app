// Two-Brain — LOKIN's builder/checker intelligence loop (v1).
//
// One request runs two opposite-model brains:
//   BRAIN 1 — BUILDER (GPT, the gateway's fusion route): drafts the answer.
//   BRAIN 2 — CHECKER (Claude; Gemini fallback): adversarially verifies the
//             draft and returns a structured verdict. The Checker is NEVER
//             the same model family as the Builder — if Claude errors, the
//             fallback is Gemini, and checker_engine records who actually
//             checked. If no Checker produces a verdict, the response says
//             so (checker: null + checker_error) instead of claiming a check
//             that never happened.
//   LOOP: verdict "revise" → Builder revises ONCE with the Checker's issues
//         (hard cap). Max 4 provider calls per request, total.
//
// Modes:
//   deep  — hard-question answering with fact discipline; optionally grounded
//           by one Perplexity web_search call when the question needs
//           current facts (same call shape as perplexity-agent).
//   plan  — Gig Coach daily earnings game plan. Checker enforces the Legal
//           Method thresholds and kills invented numbers.
//   idea  — innovation red-team. Checker applies CFO discipline
//           (time to cash, margin, kill/cap); only surviving ideas pass.
//   gps   — GPS brain: route/stop intelligence. Checker enforces safety +
//           feasibility: one instruction at a time, no invented ETAs or
//           distances — only numbers present in context.
//   voice — Voice brain: spoken-response drafting for LOKIN Voice / Thor.
//           Checker enforces speakability + safety: ear-length discipline,
//           no screen-dependent references, clarity at driving speed.
//
// Guardrails mirror external-ai-gateway: signed-in users only, the same
// OpenAIGuardianConfig budget preflight (block → 429), provider keys read
// only when paidAiFallbackAllowed(), calls wrapped in ecosystem admission,
// and one OpenAIUsageEvent per provider call. Provider mechanics (endpoints,
// headers, models) are the gateway fusion route's — no new provider path,
// no new secrets. Every outbound fetch carries AbortSignal.timeout.
//
// Request body (JSON):
//   input / question  (required) the driver's question or task
//   mode              optional "deep" | "plan" | "idea" | "gps" | "voice"
//                     (default "deep")
//   context           optional flat scalar map (driver/session context)
//
// Response: { answer, mode, builder_engine, checker_engine,
//             checker: { verdict, score, issues, tightened_notes } | null,
//             checker_error?, revised, sources?,
//             usage: { calls, estimated_cost_usd },
//             guardian: { mode, api_key_exposed: false } }
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';
import { secrets } from 'base44:runtime';
import { withEcosystemAdmission } from '../../shared/ecosystemAdmission.js';
import { paidAiFallbackAllowed } from '../../shared/nvidiaInference.js';

const PERPLEXITY_URL = 'https://api.perplexity.ai/v1/agent';
const CALL_TIMEOUT_MS = 45000;
const MAX_CALLS = 4;
const MODES = ['deep', 'plan', 'idea', 'gps', 'voice'];

// Gateway fusion engine models (external-ai-gateway DECK_ENGINE_MODELS +
// OPENAI_MODEL secret) — mirrored, not reinvented.
const CLAUDE_MODEL = 'claude-sonnet-4-5';
const GEMINI_MODEL = 'gemini-3.6-flash';

const MODEL_PRICING = Object.freeze({
  'gpt-5.6': { input: 5, output: 30 },
  'claude-sonnet-4-5': { input: 3, output: 15 },
  'gemini-3.6-flash': { input: 0.3, output: 2.5 },
  'gpt-5.6-sol': { input: 5, output: 30 },
  'gpt-5.6-terra': { input: 2.5, output: 15 },
  'gpt-5.6-luna': { input: 1, output: 6 },
});

const JARVIS_SAFETY = 'Hard rule — no exceptions: never promote, encourage, or provide instructions for violence, sexual abuse, or crimes of any kind. Refuse those requests plainly and briefly.';
const NO_FABRICATION = 'Never fabricate driver data: no invented earnings, offers, ETAs, distances, locations, or platform figures. Use ONLY numbers present in the supplied context or web sources. If a number you need is not there, say exactly what is missing instead of guessing.';

function text(value, max = 20000) {
  return String(value ?? '').slice(0, max);
}

function compactContext(value) {
  if (!value || typeof value !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (['string', 'number', 'boolean'].includes(typeof v) && String(v).length <= 500) out[k] = v;
  }
  return out;
}

function contextBlock(context) {
  const bits = Object.entries(context || {}).map(([k, v]) => `${k}: ${v}`);
  return bits.length ? bits.join('; ') : '(no driver context supplied)';
}

function estimateCost(inputTokens, outputTokens, model) {
  const price = MODEL_PRICING[model];
  if (!price) return 0;
  return Math.max(0, (inputTokens / 1_000_000) * price.input + (outputTokens / 1_000_000) * price.output);
}

function monthStart() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
}

// ---------------------------------------------------------------------------
// Provider calls — the gateway fusion route's mechanics, verbatim shapes,
// plus the repo timeout discipline (AbortSignal.timeout on every fetch).
// ---------------------------------------------------------------------------
async function callClaude({ apiKey, model, system, userText }) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 2048, system, messages: [{ role: 'user', content: userText }] }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`claude HTTP ${r.status}: ${JSON.stringify(data).slice(0, 300)}`);
  const usage = data?.usage || {};
  return { text: String(data?.content?.[0]?.text || ''), inputTokens: Number(usage.input_tokens || 0), outputTokens: Number(usage.output_tokens || 0) };
}

async function callGemini({ apiKey, model, system, userText }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
    }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`gemini HTTP ${r.status}: ${JSON.stringify(data).slice(0, 300)}`);
  const usage = data?.usageMetadata || {};
  return { text: String(data?.candidates?.[0]?.content?.parts?.[0]?.text || ''), inputTokens: Number(usage.promptTokenCount || 0), outputTokens: Number(usage.candidatesTokenCount || 0) };
}

async function callGpt({ apiKey, model, system, userText }) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: userText }] }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`gpt HTTP ${r.status}: ${JSON.stringify(data).slice(0, 300)}`);
  const usage = data?.usage || {};
  return { text: String(data?.choices?.[0]?.message?.content || ''), inputTokens: Number(usage.prompt_tokens || 0), outputTokens: Number(usage.completion_tokens || 0) };
}

// One Perplexity Agent API call, same payload/response shape as the
// perplexity-agent function (web_search fixed server-side).
async function callPerplexity({ apiKey, input }) {
  const payload = { input, effort: 'low', tools: [{ type: 'web_search' }] };
  const res = await fetch(PERPLEXITY_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`perplexity HTTP ${res.status}: ${detail.slice(0, 300)}`);
  }
  const result = await res.json();
  const texts = [];
  const sources = [];
  for (const item of result?.output || []) {
    if (item?.type === 'search_results') {
      for (const s of item.results || []) {
        if (s?.url) sources.push({ title: s.title || '', url: s.url, snippet: s.snippet || '', date: s.date || null });
      }
      continue;
    }
    if (item?.type !== 'message') continue;
    for (const part of item.content || []) {
      if (part?.type === 'output_text') texts.push(part.text || '');
    }
  }
  return { answer: texts.join('\n'), sources };
}

// ---------------------------------------------------------------------------
// Mode prompts
// ---------------------------------------------------------------------------
function builderSystem(mode) {
  const head = 'You are BRAIN 1, the Builder inside LOKIN AI — a 10-year veteran gig driver turned elite strategist. Your draft will be adversarially checked by a second, independent AI brain before the driver sees it, so be precise.';
  if (mode === 'plan') {
    return [head,
      'Task: build the driver a daily earnings game plan (Gig Coach). Use ONLY the numbers in the supplied context (earnings so far, goal, hours, platform, area).',
      'Legal Method thresholds — the plan must respect them: $1.00 per mile is the floor, $2.00 per mile is the target, $20 per hour is the floor, $30 per hour is the target. Never plan around offers below the floors.',
      NO_FABRICATION,
      'If the context lacks a number the plan needs (hours available, area, platform, goal), name exactly what is missing and build the plan around the thresholds without inventing figures.',
      'Plain text, compact, actionable: when to work, where, what to accept and decline, and the math against the goal.',
      JARVIS_SAFETY,
    ].join(' ');
  }
  if (mode === 'idea') {
    return [head,
      'Task: generate concrete innovation ideas for a gig-driver product and the driver business around it. Each idea: what it is, the first real step, and what it could return. Label every projection as an ESTIMATE — never present a projection as a measured result.',
      NO_FABRICATION,
      'Plain text, no hype. Ideas a single driver or a small team could actually start.',
      JARVIS_SAFETY,
    ].join(' ');
  }
  if (mode === 'gps') {
    return [head,
      'Task: route and stop intelligence for a driver who is working right now. Reason only over the stops, ETAs, distances, and traffic facts in the supplied context: sequence the stops, call reroutes, and draft the next maneuver narration.',
      NO_FABRICATION,
      'One instruction at a time. Short, calm, hands-free wording — the driver is driving. Never output an ETA or distance that is not in the context; if the context lacks the data for a call, say what is missing.',
      JARVIS_SAFETY,
    ].join(' ');
  }
  if (mode === 'voice') {
    return [head,
      'Task: draft a SPOKEN reply for LOKIN Voice. It will be read aloud by text-to-speech to a driver who may be driving — it is heard, never read.',
      'Speakable only: short sentences, plain words, no markdown, no lists, no URLs, no symbols that cannot be pronounced. One idea per sentence. Keep it under 60 spoken words unless the driver asked for detail.',
      'Never reference the screen: no "tap", "click", "see below", "the button", or visual-only content. If the answer needs the screen, say what to do in words ("open Earnings when you are parked").',
      NO_FABRICATION,
      JARVIS_SAFETY,
    ].join(' ');
  }
  // deep
  return [head,
    'Task: answer the driver\'s question directly and completely, with fact discipline. Factual claims must come from the supplied context or the supplied web sources — if a fact is in neither, say what is unknown instead of guessing.',
    NO_FABRICATION,
    'Plain text. Tight and specific, no filler.',
    JARVIS_SAFETY,
  ].join(' ');
}

function checkerSystem(mode) {
  const tail = 'Return STRICT JSON only, no prose, no markdown fences: {"verdict":"pass"|"revise","score":0..1,"issues":["concrete defect", ...],"tightened_notes":"how to tighten what survives"}. verdict "revise" when any material defect exists; score is your quality grade of the draft as-is.';
  if (mode === 'plan') {
    return ['You are BRAIN 2, the Checker inside LOKIN AI. You did NOT write the draft below — your job is to kill what is weak in it.',
      'Enforce the Legal Method thresholds: $1.00/mile floor, $2.00/mile target, $20/hour floor, $30/hour target. Any plan step that depends on below-floor offers is a defect.',
      'Every number in the draft must appear in the supplied driver context. Any number that does not is fabricated — flag it as an issue and return "revise".',
      'Also flag: plans that ignore the driver\'s stated hours/goal, unsafe advice, and vague steps with no concrete action.',
      tail,
    ].join(' ');
  }
  if (mode === 'idea') {
    return ['You are BRAIN 2, the Checker inside LOKIN AI, ruling like a ruthless CFO. You did NOT write the ideas below — your job is to kill what cannot make money.',
      'Judge each idea on: time to cash (how fast it returns real money), contribution margin, customer acquisition cost and payback, and a clear kill/cap line. An idea with no plausible path to cash, invented market figures presented as fact, or unlabelled projections is a defect — return "revise" and say which ideas survive in tightened_notes.',
      tail,
    ].join(' ');
  }
  if (mode === 'gps') {
    return ['You are BRAIN 2, the Checker inside LOKIN AI, guarding a DRIVING driver. You did NOT write the draft below — your job is safety and feasibility.',
      'Rules: one instruction at a time (a draft stacking multiple maneuvers or decisions is a defect); nothing that distracts or requires reading; every ETA, distance, street, and stop fact must appear in the supplied context — any invented number is a defect and returns "revise"; if the context lacks the data the draft needed, the draft must have said so — if it guessed instead, flag it.',
      tail,
    ].join(' ');
  }
  if (mode === 'voice') {
    return ['You are BRAIN 2, the Checker inside LOKIN AI. The draft below will be SPOKEN ALOUD to a driver who may be driving. You did NOT write it — your job is speakability and safety.',
      'Rules: it must be understandable at driving speed on first hearing; short sentences; no screen-dependent references ("tap", "click", "see below", "the button", links, visual-only content) — any one of those is a defect; no markdown or unpronounceable symbols; length discipline — a reply over ~60 spoken words without the driver asking for detail is a defect; any number not present in the supplied context is fabricated and a defect.',
      tail,
    ].join(' ');
  }
  // deep
  return ['You are BRAIN 2, the Checker inside LOKIN AI. You did NOT write the draft below — your job is to verify it.',
    'Check every factual claim against the supplied context and web sources: unsupported claims, invented numbers, and internal contradictions are defects. Check the answer actually answers the question, is specific rather than generic, and states unknowns instead of guessing. Any material defect returns "revise" with the concrete issues listed.',
    tail,
  ].join(' ');
}

function parseVerdict(raw) {
  const m = String(raw || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let v;
  try { v = JSON.parse(m[0]); } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const verdict = v.verdict === 'pass' ? 'pass' : v.verdict === 'revise' ? 'revise' : null;
  if (!verdict) return null;
  const score = Number.isFinite(Number(v.score)) ? Math.max(0, Math.min(1, Number(v.score))) : null;
  const issues = Array.isArray(v.issues) ? v.issues.map((i) => text(i, 300)).filter(Boolean).slice(0, 10) : [];
  return { verdict, score, issues, tightened_notes: text(v.tightened_notes, 2000) };
}

// Current-fact heuristic for deep-mode grounding: time-sensitive markers or
// an explicit ask about the outside world. Deliberately small and visible.
const FACT_MARKERS = /\b(today|tonight|tomorrow|now|current|currently|latest|recent|news|weather|price|prices|cost|near me|open now|hours|2025|2026|this week|forecast|traffic)\b/i;

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);

    // Signed-in users only — this spends real API credits per call.
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const question = text(body.input ?? body.question, 4000).trim();
    if (!question) return Response.json({ error: 'input is required' }, { status: 400 });
    const mode = MODES.includes(body.mode) ? body.mode : 'deep';
    const context = compactContext(body.context);

    // ---- Budget guardian preflight (mirrors external-ai-gateway) ----
    let guardianMode = 'normal';
    let guardianConfig = null;
    try {
      const configs = await base44.asServiceRole.entities.OpenAIGuardianConfig.filter({ user_id: user.id }, '-updated_date', 1);
      guardianConfig = configs?.[0] || null;
      if (guardianConfig?.enabled !== false && Number(guardianConfig?.monthly_budget_usd || 0) > 0) {
        const events = await base44.asServiceRole.entities.OpenAIUsageEvent.filter({ user_id: user.id, occurred_at: { $gte: monthStart() } }, '-occurred_at', 500);
        const spent = (events || []).reduce((sum, e) => sum + Number(e.estimated_cost_usd || 0), 0);
        const pct = (spent / Number(guardianConfig.monthly_budget_usd)) * 100;
        if (pct >= 100 && guardianConfig.block_when_over_budget === true) guardianMode = 'block';
        else if (pct >= Number(guardianConfig.preservation_percent || 90)) guardianMode = 'preserve';
        else if (pct >= Number(guardianConfig.warning_percent || 70)) guardianMode = 'warn';
      }
    } catch (e) {
      console.warn('two-brain guardian preflight unavailable', e?.message || e);
    }
    if (guardianMode === 'block') {
      return Response.json({
        error: 'Monthly AI budget cap reached — two-brain is paused until the budget resets or is raised.',
        guardian: { mode: guardianMode, blocked: true, api_key_exposed: false },
      }, { status: 429 });
    }

    // ---- Provider keys (gateway rule: paid keys only when fallback allowed) ----
    const paidOk = paidAiFallbackAllowed();
    const gptKey = paidOk ? text(secrets.get('OPENAI_API_KEY'), 400) : '';
    const claudeKey = paidOk ? text(secrets.get('ANTHROPIC_API_KEY'), 400) : '';
    const geminiKey = paidOk ? text(secrets.get('GEMINI_API_KEY'), 400) : '';
    const perplexityKey = paidOk ? text(secrets.get('PERPLEXITY_API_KEY'), 400) : '';
    const gptModel = text(secrets.get('OPENAI_MODEL'), 120) || 'gpt-5.6';
    if (!gptKey && !geminiKey) {
      return Response.json({
        error: 'Two-brain is not configured: no Builder provider key is available to this app.',
        guardian: { mode: guardianMode, api_key_exposed: false },
      }, { status: 503 });
    }

    // ---- Call accounting: hard cap MAX_CALLS provider calls per request ----
    let calls = 0;
    let totalCost = 0;
    const spend = () => {
      if (calls >= MAX_CALLS) throw new Error('two-brain call budget exhausted');
      calls += 1;
    };
    const logUsage = async (model, feature, out) => {
      const cost = estimateCost(out.inputTokens, out.outputTokens, model);
      totalCost += cost;
      try {
        await base44.asServiceRole.entities.OpenAIUsageEvent.create({
          user_id: user.id, request_id: '', model, mode: feature,
          input_tokens: Number(out.inputTokens || 0), output_tokens: Number(out.outputTokens || 0),
          total_tokens: Number(out.inputTokens || 0) + Number(out.outputTokens || 0),
          estimated_cost_usd: cost, status: 'success', occurred_at: new Date().toISOString(),
        });
      } catch (e) { console.warn('two-brain usage telemetry unavailable', e?.message || e); }
    };
    const admitted = (engine, feature, estCost, fn) => withEcosystemAdmission(base44, {
      sourceApp: 'LOKIN AI', domain: 'ai', type: 'external_ai_inference', operation: `${engine}_${feature}`,
      provider: engine === 'gpt' ? 'openai' : engine === 'claude' ? 'anthropic' : 'google',
      priority: 55, estimatedMs: 30000, estimatedCost: estCost, realtime: false, tags: ['credits', 'ai', 'two-brain'],
    }, fn);

    // ---- Optional grounding (deep mode, current facts only, one call) ----
    let sources = [];
    let groundingText = '';
    if (mode === 'deep' && perplexityKey && FACT_MARKERS.test(question)) {
      try {
        spend();
        const grounded = await callPerplexity({ apiKey: perplexityKey, input: question });
        sources = grounded.sources.slice(0, 8);
        if (sources.length) {
          groundingText = sources.map((s, i) => `[${i + 1}] ${s.title} — ${s.snippet} (${s.url})`).join('\n');
        } else if (grounded.answer) {
          groundingText = grounded.answer.slice(0, 4000);
        }
      } catch (e) {
        // Grounding is best-effort: the brains proceed on context alone and
        // the fact discipline in their prompts keeps them from guessing.
        console.warn('two-brain grounding unavailable', e?.message || e);
      }
    }

    const sharedContext = [
      `Driver context: ${contextBlock(context)}`,
      groundingText ? `Web sources:\n${groundingText}` : '',
    ].filter(Boolean).join('\n\n');

    // ---- BRAIN 1 — BUILDER (GPT route; Gemini only if GPT is unconfigured
    // or errors, and builder_engine records who actually built) ----
    const builderTries = [];
    if (gptKey) builderTries.push(['gpt', gptModel, gptKey, callGpt]);
    if (geminiKey) builderTries.push(['gemini', GEMINI_MODEL, geminiKey, callGemini]);
    let draft = '';
    let builderEngine = null;
    let builderModel = '';
    let builderError = '';
    for (const [engine, model, key, fn] of builderTries) {
      try {
        spend();
        const out = await admitted(engine, `two-brain:${mode}:builder`, 0.01,
          () => fn({ apiKey: key, model, system: builderSystem(mode), userText: `${question}\n\n${sharedContext}` }));
        draft = String(out.text || '').trim();
        if (!draft) throw new Error('builder returned an empty draft');
        builderEngine = engine;
        builderModel = model;
        await logUsage(model, `two-brain:${mode}:builder`, out);
        break;
      } catch (e) {
        builderError = e?.message || String(e);
        console.warn('two-brain builder failed', engine, builderError);
      }
    }
    if (!builderEngine) {
      return Response.json({
        error: `Two-brain Builder failed: ${builderError || 'no builder engine available'}. Try again in a moment.`,
        guardian: { mode: guardianMode, api_key_exposed: false },
      }, { status: 502 });
    }

    // ---- BRAIN 2 — CHECKER (opposite family: Claude when Builder is GPT;
    // Gemini fallback; never the Builder's own family) ----
    const checkerTries = [];
    if (builderEngine !== 'claude' && claudeKey) checkerTries.push(['claude', CLAUDE_MODEL, claudeKey, callClaude]);
    if (builderEngine !== 'gemini' && geminiKey) checkerTries.push(['gemini', GEMINI_MODEL, geminiKey, callGemini]);
    if (builderEngine !== 'gpt' && gptKey) checkerTries.push(['gpt', gptModel, gptKey, callGpt]);
    let checker = null;
    let checkerEngine = null;
    let checkerError = '';
    for (const [engine, model, key, fn] of checkerTries) {
      if (calls >= MAX_CALLS) break;
      try {
        spend();
        const out = await admitted(engine, `two-brain:${mode}:checker`, 0.01,
          () => fn({
            apiKey: key, model, system: checkerSystem(mode),
            userText: `Question/task: ${question}\n\n${sharedContext}\n\nDRAFT TO CHECK:\n${draft}`,
          }));
        const verdict = parseVerdict(out.text);
        await logUsage(model, `two-brain:${mode}:checker`, out);
        if (!verdict) { checkerError = 'checker returned an unparseable verdict'; continue; }
        checker = verdict;
        checkerEngine = engine;
        break;
      } catch (e) {
        checkerError = e?.message || String(e);
        console.warn('two-brain checker failed', engine, checkerError);
      }
    }

    // ---- LOOP: one revision, hard cap, only when budget remains ----
    let answer = draft;
    let revised = false;
    if (checker?.verdict === 'revise' && calls < MAX_CALLS) {
      const reviseTries = builderTries.filter(([engine]) => engine === builderEngine);
      for (const [engine, model, key, fn] of reviseTries) {
        try {
          spend();
          const issuesText = checker.issues.length ? checker.issues.map((i) => `- ${i}`).join('\n') : '- (no specific issues listed)';
          const out = await admitted(engine, `two-brain:${mode}:revision`, 0.01,
            () => fn({
              apiKey: key, model, system: builderSystem(mode),
              userText: `${question}\n\n${sharedContext}\n\nYour first draft:\n${draft}\n\nAn independent checker found these defects — fix every one, add nothing the context or sources do not support:\n${issuesText}${checker.tightened_notes ? `\nTightening notes: ${checker.tightened_notes}` : ''}`,
            }));
          const revisedText = String(out.text || '').trim();
          if (revisedText) {
            answer = revisedText;
            revised = true;
            await logUsage(model, `two-brain:${mode}:revision`, out);
          }
          break;
        } catch (e) {
          console.warn('two-brain revision failed', e?.message || e);
        }
      }
    }

    return Response.json({
      answer,
      mode,
      builder_engine: builderEngine,
      builder_model: builderModel,
      checker_engine: checkerEngine,
      ...(checker ? { checker } : { checker: null, checker_error: checkerError || 'no checker engine available' }),
      revised,
      ...(sources.length ? { sources } : {}),
      usage: { calls, estimated_cost_usd: Number(totalCost.toFixed(6)) },
      guardian: { mode: guardianMode, api_key_exposed: false },
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return Response.json({ error: 'Two-brain timed out — try again in a moment' }, { status: 504 });
    }
    return Response.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
