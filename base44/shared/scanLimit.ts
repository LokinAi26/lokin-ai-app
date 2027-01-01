import { checkRateLimit } from "./rateLimit.ts";

const SCANS_PER_HOUR = 3;

// Limits how often one driver can start a paid web scan. Admins and scheduled
// runs are not limited. Returns a 429 Response when over the limit, else null.
export async function scanLimitResponse(base44: any, req: Request, scan: string, user: any, scheduledJob: boolean): Promise<Response | null> {
  if (scheduledJob || user?.role === "admin") return null;
  const rl = await checkRateLimit(base44, req, {
    key: `scan-${scan}`,
    limit: SCANS_PER_HOUR,
    windowMs: 60 * 60 * 1000,
    client: String(user.id),
  });
  if (rl.allowed) return null;
  const minutes = Math.max(1, Math.ceil(rl.retryAfterMs / 60000));
  return Response.json(
    { ok: false, error: `You've used your ${SCANS_PER_HOUR} scans for this hour. Try again in ${minutes} min.` },
    { status: 429, headers: { "Retry-After": String(minutes * 60) } },
  );
}