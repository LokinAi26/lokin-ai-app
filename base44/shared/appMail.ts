// Shared email sending for backend functions, via Base44's built-in
// Core.SendEmail integration (base44.asServiceRole.integrations.Core.SendEmail).
// Same call shape already proven in payments-webhook and
// match-opportunity-drivers.
//
// History: this used to send through the connected Gmail OAuth connector
// (the old base44/shared/gmailSend.ts). That required the "gmail" connector
// to stay authorized in the Base44 dashboard; while it wasn't, every sender
// failed with "No active connection found for integration 'gmail'".
// Kendall chose the built-in sender instead (2026-12-24) — no connector to
// maintain. Tradeoff: mail comes from Base44's app sender address, not the
// LOKIN Gmail inbox, so replies do not land in the Gmail inbox.

export async function sendAppEmail(base44, toEmail, subject, body) {
  if (!toEmail) throw new Error("sendAppEmail: missing recipient email");
  return base44.asServiceRole.integrations.Core.SendEmail({
    to: toEmail,
    subject,
    body,
  });
}
