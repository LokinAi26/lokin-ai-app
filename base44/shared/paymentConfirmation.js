// Decides whether a Wix order proves that a pending Base44Purchase was paid.
// An ORDER_APPROVED event alone does not: the payment can still be pending.

function normalizeAmount(value) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value ?? "").trim());
  if (!match) return null;
  return `${match[1].replace(/^0+(?=\d)/, "")}.${(match[2] || "").replace(/0+$/, "")}`;
}

function sameAmount(a, b) {
  const left = normalizeAmount(a);
  return left !== null && left === normalizeAmount(b);
}

// Returns "paid", "trial" (the subscription must still be confirmed ACTIVE), or "unconfirmed".
export function checkOrderPayment(purchase, order) {
  if (!purchase?.checkoutSessionId || order?.checkoutId !== purchase.checkoutSessionId) return "unconfirmed";
  if (order.status !== "APPROVED") return "unconfirmed";
  if (!purchase.currency || order.currency !== purchase.currency) return "unconfirmed";

  const total = order.priceSummary?.total?.amount;
  if (order.paymentStatus === "PAID" && sameAmount(total, purchase.amount)) return "paid";

  // initialAmountDue is only set by create-checkout, for plans with a free trial.
  if (purchase.initialAmountDue && sameAmount(purchase.initialAmountDue, "0") && sameAmount(total, "0")) return "trial";

  return "unconfirmed";
}