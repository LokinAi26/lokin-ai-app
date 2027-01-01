// Base44 Payments fulfillment webhook — base44/functions/payments-webhook/entry.ts
//
// Provided by the platform. Do NOT rewrite the plumbing (JWT verification, envelope parsing,
// purchase resolution, idempotency). Only edit the region marked
// `// ===== APP-SPECIFIC =====` to define what "grant access" means for this app.
//
// It receives Wix `ORDER_APPROVED` events (and optional subscription lifecycle events),
// verifies the RS256 JWT, resolves the buyer's pending Purchase by checkout id, and marks
// it paid exactly once. It pairs with `create-checkout`, which MUST persist
// `checkoutSession.id` on the Purchase — Wix has no custom-metadata field, so the checkout
// id is the ONLY correlation key back to this app's user.

import { createClientFromRequest } from "npm:@base44/sdk@0.8.31";
import { importSPKI, jwtVerify } from "npm:jose@5.9.6";
import { checkOrderPayment } from "../../shared/paymentConfirmation.js";

// Wix event types (verbatim from Wix docs).
const ORDER_APPROVED = "wix.ecom.v1.order_approved";
const SUBSCRIPTION_CANCELED = "wix.ecom.subscription_contracts.v1.subscription_contract_canceled";
const SUBSCRIPTION_EXPIRED = "wix.ecom.subscription_contracts.v1.subscription_contract_expired";

// Unwrap Wix's triple-nested envelope: the request body is a JWT whose verified
// payload has a `data` JSON string; that parses to an envelope with `eventType` and
// another `data` JSON string; that parses to the event data, which for these events
// wraps the entity in a per-action wrapper (see extractOrder).
function parseWixEnvelope(payload: Record<string, unknown>): { eventType: string; eventData: any } {
  const outer = typeof payload.data === "string" ? JSON.parse(payload.data) : payload.data;
  // eventType lives on the parsed envelope; newer DomainEvent envelopes may also carry it as a
  // top-level JWT claim — fall back to that so the event isn't misrouted to the ignore branch.
  const eventType: string = outer?.eventType ?? (payload.eventType as string) ?? "";
  const eventData = typeof outer?.data === "string" ? JSON.parse(outer.data) : outer?.data;
  return { eventType, eventData };
}

// order_approved is an ACTION event: the order is at `actionEvent.body.order`
// (per the Wix docs' sample payload, where `order.checkoutId === checkoutSession.id`).
// The flat `order` / `entity` forms are fallbacks for the other envelope variants Wix emits.
function extractOrder(eventData: any): any | null {
  return eventData?.actionEvent?.body?.order ?? eventData?.order ?? eventData?.entity ?? null;
}

// The buyer's email, as entered on Wix's hosted checkout page. This is the ONLY identity for an
// anonymous buyer (one who wasn't signed in when create-checkout ran, so appUserId is null). Wix
// exposes it in a few places depending on the flow; check the common ones.
function extractBuyerEmail(order: any): string | null {
  return (
    order?.buyerInfo?.email ??
    order?.billingInfo?.contactDetails?.email ??
    order?.billingInfo?.email ??
    null
  );
}

Deno.serve(async (req: Request) => {
  try {
    if (req.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    // Read per request, never at module scope: the key is stored when the webhook is registered, so
    // a warm isolate that captured it at startup would stay keyless and 500 every ORDER_APPROVED.
    const WEBHOOK_PUBLIC_KEY = Deno.env.get("WIX_CHECKOUT_WEBHOOK_PUBLIC_KEY");
    if (!WEBHOOK_PUBLIC_KEY) {
      // Never process an unverifiable event. Missing key = misconfiguration, not a retry case.
      console.error("payments-webhook: WIX_CHECKOUT_WEBHOOK_PUBLIC_KEY is not set");
      return new Response("Webhook not configured", { status: 500 });
    }

    // The raw body IS the JWT (Wix signs the whole payload, RS256).
    const token = await req.text();

    let payload: Record<string, unknown>;
    try {
      const key = await importSPKI(WEBHOOK_PUBLIC_KEY, "RS256");
      const verified = await jwtVerify(token, key);
      payload = verified.payload as Record<string, unknown>;
    } catch (err) {
      // Signature invalid / malformed. Reject — do NOT grant anything.
      console.error("payments-webhook: JWT verification failed", err);
      return new Response("Invalid signature", { status: 401 });
    }

    const { eventType, eventData } = parseWixEnvelope(payload);
    const base44 = createClientFromRequest(req);
    const db = base44.asServiceRole; // No end user is authenticated on a webhook call.

    if (eventType === ORDER_APPROVED) {
      return await handleOrderApproved(db, eventData);
    }

    if (eventType === SUBSCRIPTION_CANCELED || eventType === SUBSCRIPTION_EXPIRED) {
      return await handleSubscriptionEnded(db, eventData);
    }

    // Unknown/irrelevant event — acknowledge so Wix stops retrying.
    console.log(`payments-webhook: ignoring event ${eventType}`);
    return new Response("OK", { status: 200 });
  } catch (err) {
    // Unexpected failure: 500 tells Wix to retry later (the handler is idempotent, so a
    // retry after a partial failure is safe).
    console.error("payments-webhook: unhandled error", err);
    return new Response("Internal error", { status: 500 });
  }
});

// Read from Wix with the app's own credentials. Returns null (never throws) when Wix can't answer,
// so the caller leaves the purchase pending and retriable.
async function wixGet(url: string): Promise<any | null> {
  const apiKey = Deno.env.get("WIX_CHECKOUT_API_KEY");
  const siteId = Deno.env.get("WIX_CHECKOUT_SITE_ID");
  if (!apiKey || !siteId) {
    console.error("payments-webhook: Wix payment config not set");
    return null;
  }
  try {
    const res = await fetch(url, {
      headers: { "Authorization": apiKey, "wix-site-id": siteId },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error("payments-webhook: Wix lookup failed", { url, status: res.status, body: (await res.text()).slice(0, 500) });
      return null;
    }
    return await res.json();
  } catch (err) {
    console.error("payments-webhook: Wix lookup error", { url, err });
    return null;
  }
}

function findSubscriptionId(order: any): string | undefined {
  return (order?.lineItems ?? [])
    .map((li: any) => li?.subscriptionInfo?.id)
    .find((id: any) => !!id);
}

// Returns the order that proves payment, or null while payment is unconfirmed.
async function confirmPayment(purchase: any, eventOrder: any): Promise<any | null> {
  let order = eventOrder;
  let result = checkOrderPayment(purchase, order);

  if (result === "unconfirmed" && eventOrder?.id) {
    // The event is a snapshot and never changes on retries, so ask Wix for the order as it is now.
    const current = (await wixGet(`https://www.wixapis.com/ecom/v1/orders/${encodeURIComponent(eventOrder.id)}`))?.order;
    if (current?.id === eventOrder.id) {
      order = current;
      result = checkOrderPayment(purchase, order);
    }
  }

  if (result === "paid") return order;

  if (result === "trial") {
    const subscriptionId = findSubscriptionId(order) ?? findSubscriptionId(eventOrder);
    const subscription = subscriptionId
      ? (await wixGet(`https://www.wixapis.com/payments/base44/v1/subscriptions/${encodeURIComponent(subscriptionId)}`))?.subscription
      : null;
    if (subscription?.id === subscriptionId && subscription?.status === "ACTIVE") return order;
  }

  console.error("payments-webhook: payment not confirmed, access not granted", {
    purchaseId: purchase.id,
    orderId: eventOrder?.id,
    result,
    status: order?.status,
    paymentStatus: order?.paymentStatus,
    total: order?.priceSummary?.total?.amount,
    currency: order?.currency,
    expectedAmount: purchase.amount,
    expectedInitialAmount: purchase.initialAmountDue ?? null,
    expectedCurrency: purchase.currency,
  });
  return null;
}

async function handleOrderApproved(db: any, eventData: any): Promise<Response> {
  const order = extractOrder(eventData);
  const checkoutId: string | undefined = order?.checkoutId;
  const orderId: string | undefined = order?.id;

  if (!checkoutId) {
    // Nothing to correlate on. Acknowledge to stop retries; log for investigation.
    console.error("payments-webhook: ORDER_APPROVED missing order.checkoutId", { orderId });
    return new Response("OK", { status: 200 });
  }

  // Resolve the pending purchase created by `create-checkout` (join key: checkoutSessionId).
  const matches = await db.entities.Base44Purchase.filter({ checkoutSessionId: checkoutId });
  const purchase = matches?.[0];

  if (!purchase) {
    // The pending Base44Purchase is written by create-checkout before the buyer pays, so a miss
    // here is a transient race (entity not yet visible) — return 500 so Wix retries, rather
    // than ACKing a paid order we can't fulfill. (Wix stops after its retry window.)
    console.warn("payments-webhook: no Base44Purchase for checkoutId yet, asking Wix to retry", { checkoutId, orderId });
    return new Response("Purchase not found yet", { status: 500 });
  }

  // IDEMPOTENCY + terminal states: Wix delivers ORDER_APPROVED more than once, and may deliver
  // a stale approval after a cancellation. Skip if already "paid" (prevents double-grant) or
  // "canceled" (a late approval must not resurrect a revoked subscription).
  if (purchase.status === "paid" || purchase.status === "canceled") {
    console.log("payments-webhook: purchase already terminal, skipping", { checkoutId, status: purchase.status });
    return new Response("OK", { status: 200 });
  }

  // PAYMENT CHECK: nothing below runs until the money (or an active free trial) is confirmed.
  // A 500 leaves the purchase pending and makes Wix retry.
  const confirmedOrder = await confirmPayment(purchase, order);
  if (!confirmedOrder) return new Response("Payment not confirmed yet", { status: 500 });

  // Subscription id (if any) — persisted below so SUBSCRIPTION_CANCELED/EXPIRED can later
  // resolve this purchase by subscriptionId and revoke access.
  const subscriptionId = findSubscriptionId(confirmedOrder) ?? findSubscriptionId(order);

  // The buyer's email: from create-checkout if they were signed in, otherwise from the Wix order
  // (the only identity an anonymous buyer has). Persisted below and used by the grant block.
  const buyerEmail: string | null = purchase.buyerEmail ?? extractBuyerEmail(order);

  // ===== APP-SPECIFIC =====
  // Grant whatever the buyer paid for. This runs BEFORE we mark the purchase paid: if it
  // throws or times out, the status stays "pending", so Wix's retry re-runs the grant
  // rather than hitting the "already paid" short-circuit above and skipping it forever.
  //
  // It MUST therefore be idempotent — Wix can also deliver duplicates CONCURRENTLY, so the
  // "pending" check above is NOT a lock: two invocations can both reach this block. Make every
  // effect safe to run twice by keying it on a stable id (purchase.id / checkoutId), never
  // blind-create/blind-send:
  //   - unlock a feature:   await db.entities.User.update(purchase.appUserId, { plan: purchase.productId });  // update is naturally idempotent
  //   - create entitlement: const existing = await db.entities.Entitlement.filter({ purchaseId: purchase.id });
  //                         if (!existing.length) await db.entities.Entitlement.create({ purchaseId: purchase.id, ... });
  //   - one-time side effects (email/webhook): guard them the same way — record a marker keyed
  //     on purchase.id and skip if it already exists, so a duplicate delivery can't send twice.
  //   - QUANTITY: for a multi-unit purchase grant `purchase.quantity` (seats/credits/items), not a
  //     single unit — it's the validated count create-checkout charged for. Fixed-entitlement = 1.
  //   - subscriptions:      subscriptionId is persisted automatically below, for later revoke.
  //   - GRANT TARGET: use purchase.appUserId when set (the built-in `User` entity — there is no
  //     `AppUser`). For an anonymous buyer (appUserId null) match `buyerEmail` (resolved above)
  //     against User; User records CANNOT be created here (invite-only), so when no user matches,
  //     grant to an Entitlement row keyed on the email and claim it when they sign up.
  //   - Gate paid access on a WRITABLE field you set here (e.g. plan / has_paid on the user or an
  //     Entitlement row) — NEVER on is_verified: it is platform-protected and cannot be set here,
  //     even as service role, so gating access on it locks the paying buyer out.
  // ===== APP-SPECIFIC =====
  if (purchase.productId === "cannabis_order") {
    // Cannabis order: mark the linked CannabisOrder paid and spawn a dispatch MerchantOrder so it
    // enters the existing driver-dispatch + compliance-handoff flow. Idempotent — keyed on
    // CannabisOrder.id / MerchantOrder.customer_reference so a duplicate ORDER_APPROVED can't double-grant.
    try {
      const coRows = await db.entities.CannabisOrder.filter({ checkout_session_id: purchase.checkoutSessionId });
      const co = coRows?.[0];
      if (co) {
        if (co.payment_status !== "paid") {
          await db.entities.CannabisOrder.update(co.id, { payment_status: "paid" });
        }
        const existing = await db.entities.MerchantOrder.filter({ customer_reference: co.id });
        if (!existing?.length) {
          await db.entities.MerchantOrder.create({
            merchant_id: co.dispensary || "lokin_green",
            category: "cannabis_future",
            status: "driver_requested",
            pickup_address: co.dispensary || "",
            dropoff_address: co.delivery_address || "",
            sealed_order_required: true,
            id_check_required: true,
            customer_reference: co.id,
            requested_at: new Date().toISOString(),
            notes: co.discreet ? "Discreet packaging requested" : (co.notes || ""),
          });
          // Notify every cannabis-certified driver that a new order is in their queue.
          // Runs only on first creation (guarded above), so a duplicate ORDER_APPROVED can't double-send.
          try {
            const certs = await db.entities.DriverCertification.filter({ program: "cannabis_training", status: "passed", eligible_for_regulated_offers: true });
            const driverIds = [...new Set((certs || []).map((c) => c.user_id).filter(Boolean))].slice(0, 50);
            for (const uid of driverIds) {
              try {
                const uRows = await db.entities.User.filter({ id: uid });
                const u = uRows?.[0];
                if (u?.email) {
                  await db.integrations.Core.SendEmail({
                    to: u.email,
                    subject: "New LOKIN Green order available",
                    body: `A new cannabis delivery order just dropped into your queue.\n\nPickup: ${co.dispensary || "dispensary"}\nDrop-off: ${co.delivery_address || "pending"}\n\nOpen LOKIN → Green Delivery to accept it before another driver does.`,
                  });
                }
              } catch (e) { console.error("payments-webhook: driver notify failed", e); }
            }
          } catch (e) { console.error("payments-webhook: certified-driver lookup failed", e); }
        }
      } else {
        console.warn("payments-webhook: cannabis order not found for checkout id", { checkoutId: purchase.checkoutSessionId });
      }
    } catch (e) {
      // Rethrow so the purchase stays pending and Wix retries; the steps above are safe to re-run.
      console.error("payments-webhook: cannabis grant failed", e);
      throw e;
    }
  } else {
    // Subscription plan: `plan` is a custom field on User (enum free/pro/elite). `update` is
    // idempotent, so a duplicate ORDER_APPROVED is safe. purchase.productId maps to the tier name.
    const TIER_BY_PRODUCT: Record<string, string> = {
      pro_monthly: "pro",
      elite_monthly: "elite",
      elite_annual: "elite",
    };
    const tier = TIER_BY_PRODUCT[purchase.productId] ?? "free";
    if (purchase.appUserId) {
      await db.entities.User.update(purchase.appUserId, { plan: tier });
    } else if (buyerEmail) {
      // Anonymous buyer: match an existing User by email so the grant survives when they sign in.
      try {
        const matches = await db.entities.User.filter({ email: buyerEmail });
        if (matches?.[0]) await db.entities.User.update(matches[0].id, { plan: tier });
      } catch (e) {
        console.error("payments-webhook: grant by email failed", e);
      }
    }
  }
  // ===== END APP-SPECIFIC =====

  // Mark paid LAST, so "paid" always implies the grant above completed. The idempotency
  // check at the top short-circuits on this status, so it must only be set after fulfillment.
  // subscriptionId is stored here so SUBSCRIPTION_CANCELED/EXPIRED can resolve this purchase.
  await db.entities.Base44Purchase.update(purchase.id, {
    status: "paid",
    orderId: orderId ?? purchase.orderId ?? null,
    subscriptionId: subscriptionId ?? purchase.subscriptionId ?? null,
    // Persist the buyer email (backfilled from the Wix order for anonymous buyers) so the record
    // always shows who paid, even when create-checkout had no signed-in user.
    buyerEmail: buyerEmail ?? purchase.buyerEmail ?? null,
    paidAt: new Date().toISOString(),
  });

  console.log("payments-webhook: fulfilled purchase", { purchaseId: purchase.id, checkoutId, orderId });
  return new Response("OK", { status: 200 });
}

async function handleSubscriptionEnded(db: any, eventData: any): Promise<Response> {
  // Canceled = ended early; Expired = ran all billing cycles. Both revoke access.
  // Mirrors the order path (actionEvent.body.<entity> first); keep the flat fallbacks since
  // the subscription contract webhook body isn't as tightly documented as order_approved.
  const contract =
    eventData?.actionEvent?.body?.subscriptionContract ??
    eventData?.subscriptionContract ??
    eventData?.entity ??
    null;
  const subscriptionId: string | undefined = contract?.id;

  if (!subscriptionId) {
    console.error("payments-webhook: subscription event missing contract id");
    return new Response("OK", { status: 200 });
  }

  const matches = await db.entities.Base44Purchase.filter({ subscriptionId });
  const purchase = matches?.[0];
  if (!purchase) {
    // The subscriptionId is written on the Purchase by the ORDER_APPROVED handler. If a
    // cancel/expire arrives before (or racing) that approval, no Purchase matches yet —
    // return 500 so Wix retries until the approval has linked it, instead of losing the
    // revoke by acking a not-yet-linkable event.
    console.warn("payments-webhook: no Purchase for subscription yet, asking Wix to retry", { subscriptionId });
    return new Response("Purchase not linkable yet", { status: 500 });
  }

  if (purchase.status === "canceled") {
    return new Response("OK", { status: 200 }); // Idempotent.
  }

  // ===== APP-SPECIFIC =====
  // Revoke: drop the user back to the free tier. `update` is idempotent, so a duplicate is safe.
  if (purchase.appUserId) {
    await db.entities.User.update(purchase.appUserId, { plan: "free" });
  }
  // ===== END APP-SPECIFIC =====

  // Mark canceled LAST, so "canceled" always implies access was actually revoked.
  await db.entities.Base44Purchase.update(purchase.id, {
    status: "canceled",
    canceledAt: new Date().toISOString(),
  });

  console.log("payments-webhook: revoked subscription", { purchaseId: purchase.id, subscriptionId });
  return new Response("OK", { status: 200 });
}