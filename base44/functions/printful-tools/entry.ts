import { createClientFromRequest } from "npm:@base44/sdk@0.8.40";
import { secrets } from "base44:runtime";
import { getEffectiveToken } from "../../shared/printfulOAuth.ts";
import { jsonRequest } from "../../shared/printRequest.ts";

/**
 * printful-tools — Printful capability surface exposed to ChatGPT / the app UI over
 * the connected OAuth account (falls back to the shared personal token).
 * Secures Printful's File Library, Product Templates, Mockup Generator, and Webhook
 * configuration behind a backend function so tokens never reach the client.
 *
 * Client call: base44.functions.invoke('printful-tools', { action, ... })
 *
 * V1 endpoint paths (https://developers.printful.com, Postman collection):
 *   addFile         POST files                              — add a file (url, filename?)
 *   file            GET  files/{id}                         — get a file
 *   templates       GET  product-templates?offset=&limit=   — list product templates
 *   template        GET  product-templates/{id}             — single product template
 *   mockupTask      POST mockup-generator/create-task/{pid}  — create a mockup task
 *   mockupResult    GET  mockup-generator/task?task_key=     — poll a mockup task
 *   layoutTemplates GET  mockup-generator/templates/{pid}   — layout templates for a product
 *   getWebhook      GET  webhooks                           — read webhook config
 *   setWebhook      POST webhooks                           — set webhook url + events
 *
 * Store-scoped resources use the X-PF-Store-Id header (sent when storeId is provided,
 * or auto-resolved from the OAuth connection).
 */
const API = "https://api.printful.com";
const VALID_ACTIONS = ["addFile", "file", "templates", "template", "mockupTask", "mockupResult", "layoutTemplates", "getWebhook", "setWebhook"];
const SHARED_READ_ACTIONS = ["templates", "template", "layoutTemplates"];

async function pfGet(path: string, token: string, storeId: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  if (storeId) headers["X-PF-Store-Id"] = String(storeId);
  const r = await jsonRequest({ url: `${API}/${path}`, headers });
  if (!r.ok) return { ok: false, status: r.status, error: r.error };
  return { ok: true, code: r.data?.code, result: r.data?.result, paging: r.data?.paging, extras: r.data?.extras };
}

async function pfPost(path: string, token: string, storeId: string, body: any) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  if (storeId) headers["X-PF-Store-Id"] = String(storeId);
  const r = await jsonRequest({ url: `${API}/${path}`, method: "POST", headers, body });
  if (!r.ok) return { ok: false, status: r.status, error: r.error };
  return { ok: true, code: r.data?.code, result: r.data?.result };
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

    const payload = await req.json().catch(() => ({}));
    const action = String(payload.action || "");
    if (!VALID_ACTIONS.includes(action)) {
      return Response.json({ error: `Invalid action. Use one of: ${VALID_ACTIONS.join(", ")}` }, { status: 400 });
    }

    const { token, storeId: tokenStoreId, source: tokenSource } = await getEffectiveToken(base44, user, secrets);
    if (!token) return Response.json({ error: "No Printful OAuth connection or PRINTFUL_API_TOKEN configured." }, { status: 500 });
    // When the caller has no personal OAuth connection the shared owner token is
    // used. On that token, non-admins only get the product template reads the
    // in-app store shows; files, mockup tasks and webhooks stay with the owner.
    if (!SHARED_READ_ACTIONS.includes(action) && user.role !== "admin" && tokenSource !== "oauth") {
      return Response.json({ error: "Admin only" }, { status: 403 });
    }
    const storeId = payload.storeId || tokenStoreId || "";

    // ----- File library: add a new file -----
    if (action === "addFile") {
      const fileUrl = String(payload.file_url || "").trim();
      const fileName = String(payload.file_name || "").trim();
      if (!fileUrl) return Response.json({ error: "file_url is required." }, { status: 400 });
      const body: any = { url: fileUrl };
      if (fileName) { body.filename = fileName; body.name = fileName; }
      const r = await pfPost(`files`, token, storeId, body);
      if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
      return Response.json({ file: r.result });
    }

    // ----- File library: get a file -----
    if (action === "file") {
      const id = String(payload.id || "");
      if (!id) return Response.json({ error: "id is required." }, { status: 400 });
      const r = await pfGet(`files/${encodeURIComponent(id)}`, token, storeId);
      if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
      return Response.json({ file: r.result });
    }

    // ----- Product templates: list -----
    if (action === "templates") {
      const offset = Math.max(0, Number(payload.offset) || 0);
      const limit = Math.min(100, Math.max(1, Number(payload.limit) || 50));
      const r = await pfGet(`product-templates?offset=${offset}&limit=${limit}`, token, storeId);
      if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
      return Response.json({ templates: r.result, paging: r.paging });
    }

    // ----- Product templates: single -----
    if (action === "template") {
      const id = String(payload.id || "");
      if (!id) return Response.json({ error: "id is required." }, { status: 400 });
      const r = await pfGet(`product-templates/${encodeURIComponent(id)}`, token, storeId);
      if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
      return Response.json({ template: r.result });
    }

    // ----- Mockup generator: create a task -----
    if (action === "mockupTask") {
      const productId = Number(payload.product_id);
      if (!productId) return Response.json({ error: "product_id is required." }, { status: 400 });
      const variantIds = Array.isArray(payload.variant_ids) ? payload.variant_ids : [];
      const files = Array.isArray(payload.files) ? payload.files : [];
      const body: any = {
        variant_ids: variantIds,
        files,
        format: payload.format || "jpg",
      };
      if (payload.options) body.options = payload.options;
      const r = await pfPost(`mockup-generator/create-task/${productId}`, token, storeId, body);
      if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
      return Response.json({ task: r.result });
    }

    // ----- Mockup generator: task result (poll) -----
    if (action === "mockupResult") {
      const taskKey = String(payload.task_key || payload.id || "");
      if (!taskKey) return Response.json({ error: "task_key is required." }, { status: 400 });
      const r = await pfGet(`mockup-generator/task?task_key=${encodeURIComponent(taskKey)}`, token, storeId);
      if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
      return Response.json({ task: r.result });
    }

    // ----- Mockup generator: layout templates for a product -----
    if (action === "layoutTemplates") {
      const productId = Number(payload.product_id);
      if (!productId) return Response.json({ error: "product_id is required." }, { status: 400 });
      const params = new URLSearchParams();
      if (payload.orientation) params.set("orientation", String(payload.orientation));
      if (payload.technique) params.set("technique", String(payload.technique));
      const qs = params.toString();
      const r = await pfGet(`mockup-generator/templates/${productId}${qs ? `?${qs}` : ""}`, token, storeId);
      if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
      return Response.json({ layout_templates: r.result });
    }

    // ----- Webhooks: get config -----
    if (action === "getWebhook") {
      const r = await pfGet(`webhooks`, token, storeId);
      if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
      return Response.json({ webhook: r.result });
    }

    // ----- Webhooks: set config -----
    if (action === "setWebhook") {
      const url = String(payload.url || "").trim();
      if (!url) return Response.json({ error: "url is required." }, { status: 400 });
      const body: any = { url };
      if (Array.isArray(payload.events)) body.events = payload.events;
      const r = await pfPost(`webhooks`, token, storeId, body);
      if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
      return Response.json({ webhook: r.result });
    }

    return Response.json({ error: "Unsupported action" }, { status: 400 });
  } catch (error) {
    console.error("printful-tools error:", error);
    return Response.json({ error: error.message }, { status: 500 });
  }
}