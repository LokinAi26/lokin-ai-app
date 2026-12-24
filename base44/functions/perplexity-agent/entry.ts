// Perplexity Agent API — web-grounded answers for LOKIN (Ask LOKIN research,
// opportunity checks, any question that needs current web facts with sources).
//
// Endpoint: POST https://api.perplexity.ai/v1/agent (docs.perplexity.ai
// Agent API). The API key lives in the PERPLEXITY_API_KEY app secret and is
// read via base44:runtime secrets — never sent to the client, never logged.
//
// Request body (JSON):
//   input                 (required) question / prompt string
//   instructions          optional system instructions
//   model                 optional provider/model id (e.g. "openai/gpt-5.6-sol");
//                         overrides the effort level's default model
//   effort                optional "fast"|"low"|"medium"|"high"|"xhigh"|"ultra"
//                         (default "medium" when no model is given)
//   previous_response_id  optional — continues a prior response (multi-turn)
//   max_output_tokens     optional output budget
//   max_steps             optional research-step cap (direct-model default 3)
//   response_format       optional structured-output format, passed through
//   (tools are fixed server-side to [{ type: "web_search" }] — callers
//   cannot widen the tool surface on the app's key)
//
// Response: { id, model, status, answer, citations, sources, usage }
//   answer    — aggregated output_text from the response's message items
//   citations — [{ title, url }] from text annotations (deduped)
//   sources   — [{ title, url, snippet, date }] from search_results items
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';
import { secrets } from 'base44:runtime';

const AGENT_URL = 'https://api.perplexity.ai/v1/agent';
const EFFORTS = ['fast', 'low', 'medium', 'high', 'xhigh', 'ultra'];

function text(value, max = 20000) {
  return String(value ?? '').slice(0, max);
}

function extractAnswer(result) {
  const texts = [];
  const citations = [];
  const sources = [];
  const seenCitation = new Set();
  for (const item of result?.output || []) {
    if (item?.type === 'search_results') {
      for (const r of item.results || []) {
        if (r?.url) sources.push({ title: r.title || '', url: r.url, snippet: r.snippet || '', date: r.date || null });
      }
      continue;
    }
    if (item?.type !== 'message') continue;
    for (const part of item.content || []) {
      if (part?.type !== 'output_text') continue;
      texts.push(part.text || '');
      for (const ann of part.annotations || []) {
        if (ann?.url && !seenCitation.has(ann.url)) {
          seenCitation.add(ann.url);
          citations.push({ title: ann.title || '', url: ann.url });
        }
      }
    }
  }
  return { answer: texts.join('\n'), citations, sources };
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);

    // Signed-in users only — this spends real API credits per call.
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const apiKey = text(secrets.get('PERPLEXITY_API_KEY'), 400);
    if (!apiKey) {
      return Response.json(
        { error: 'PERPLEXITY_API_KEY secret is not configured for this app' },
        { status: 500 },
      );
    }

    const body = await req.json().catch(() => ({}));
    const input = text(body.input);
    if (!input.trim()) {
      return Response.json({ error: 'input is required' }, { status: 400 });
    }

    const payload = { input };
    if (body.instructions) payload.instructions = text(body.instructions, 8000);
    if (body.previous_response_id) payload.previous_response_id = text(body.previous_response_id, 200);
    if (Number.isFinite(body.max_output_tokens)) payload.max_output_tokens = body.max_output_tokens;
    if (body.response_format) payload.response_format = body.response_format;

    // Web grounding only — the tool surface is fixed server-side so a
    // caller cannot drive other Perplexity tools on the app's key.
    const tools = [{ type: 'web_search' }];
    if (body.model) {
      // Direct model: web grounding is opt-in, so pass the tool explicitly,
      // and give the research loop room to search then answer.
      payload.model = text(body.model, 120);
      payload.tools = tools;
      payload.max_steps = Number.isFinite(body.max_steps) ? body.max_steps : 3;
    } else {
      const effort = EFFORTS.includes(body.effort) ? body.effort : 'medium';
      payload.effort = effort;
      payload.tools = tools;
      if (Number.isFinite(body.max_steps)) payload.max_steps = body.max_steps;
    }

    const res = await fetch(AGENT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60000),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      let message = detail.slice(0, 500);
      try {
        const parsed = JSON.parse(detail);
        message = parsed?.error?.message || parsed?.error || message;
      } catch { /* keep the raw slice */ }
      const out = { error: `Perplexity Agent API ${res.status}: ${message}` };
      if (res.status === 429) {
        const retryAfter = res.headers.get('retry-after');
        if (retryAfter) out.retry_after = retryAfter;
      }
      return Response.json(out, { status: res.status });
    }

    const result = await res.json();
    const { answer, citations, sources } = extractAnswer(result);
    return Response.json({
      id: result.id,
      model: result.model,
      status: result.status,
      answer,
      citations,
      sources,
      usage: result.usage || null,
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return Response.json({ error: 'Web research timed out — try again in a moment' }, { status: 504 });
    }
    return Response.json({ error: String(err?.message || err) }, { status: 500 });
  }
}
