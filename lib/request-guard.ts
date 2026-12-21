import { NextRequest, NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";

// The builder's API routes are called from the couple's browser, so they have
// to stay public. These guards keep them from being used by anyone else:
// a request must come from a page on this site (or Haue Valley's own domain),
// and each visitor gets a small number of calls per hour. Neither is a hard
// wall against a determined script, but together with the signed email
// content below they stop the routes being an open mail relay or a free
// AI endpoint.

const EXTRA_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

export function isSameSite(req: NextRequest): boolean {
  const origin = hostOf(req.headers.get("origin")) ?? hostOf(req.headers.get("referer"));
  if (!origin) return false;
  const host = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "").toLowerCase();
  if (origin === host) return true;
  if (origin === "hauevalleyweddings.com" || origin.endsWith(".hauevalleyweddings.com")) return true;
  return EXTRA_ORIGINS.some((o) => origin === o || origin === hostOf(o));
}

// Best effort, per server instance. Vercel may run several instances, so the
// real ceiling is a small multiple of this, which is still far below what
// abuse needs.
const hits = new Map<string, number[]>();

export function overLimit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return true;
  }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  }
  return false;
}

export function clientIp(req: NextRequest): string {
  return (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
}

/**
 * Returns a response to send back if the request should be refused, or null
 * to carry on.
 */
export function guard(
  req: NextRequest,
  route: string,
  max: number,
  windowMs = 60 * 60 * 1000,
): NextResponse | null {
  if (!isSameSite(req)) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  if (overLimit(`${route}:${clientIp(req)}`, max, windowMs)) {
    return NextResponse.json({ ok: false, error: "Too many requests" }, { status: 429 });
  }
  return null;
}

// ── Signed email content ─────────────────────────────────────────────────────
// The vision email used to be built from whatever the browser posted, so
// anyone could send any message, to any address, from Haue Valley's domain.
// Now the result route signs the exact copy it wrote together with the
// couple's address, and the email route sends only copy carrying a valid
// signature. Nothing new to configure: the key is derived from secrets the
// project already has.

function signingKey(): string {
  return (
    process.env.EMAIL_SIGNING_SECRET ||
    process.env.RESEND_API_KEY ||
    process.env.AIRTABLE_API_KEY ||
    ""
  );
}

export interface SignedContent {
  heading: string;
  style_name: string;
  vision: string;
  all_inclusive_paragraph: string;
}

function payloadFor(email: string, c: SignedContent): string {
  return JSON.stringify([
    email.trim().toLowerCase(),
    c.heading,
    c.style_name,
    c.vision,
    c.all_inclusive_paragraph,
  ]);
}

export function signContent(email: string | undefined, c: SignedContent): string | null {
  const key = signingKey();
  if (!key || !email) return null;
  return createHmac("sha256", key).update(payloadFor(email, c)).digest("hex");
}

export function verifyContent(email: string, c: SignedContent, token: string | undefined): boolean {
  const expected = signContent(email, c);
  if (!expected || !token || token.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(token, "hex"), Buffer.from(expected, "hex"));
  } catch {
    return false;
  }
}
