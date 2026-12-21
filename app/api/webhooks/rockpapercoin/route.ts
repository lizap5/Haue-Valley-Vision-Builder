import { NextRequest, NextResponse } from "next/server";
import { emailFormula, nameFormula, toursSearchUrl } from "@/lib/airtable-match";
import { alertStaff } from "@/lib/alert";

const AIRTABLE_API_KEY      = process.env.AIRTABLE_API_KEY!;
const AIRTABLE_BASE_ID      = process.env.AIRTABLE_BASE_ID!;
const TOURS_TABLE_ID        = process.env.AIRTABLE_TOURS_TABLE_ID!;
const RPC_WEBHOOK_SECRET    = process.env.RPC_WEBHOOK_SECRET ?? "";

// ---------------------------------------------------------------------------
// Auth: shared-secret token (how Zapier authenticates)
// ---------------------------------------------------------------------------

function isAuthorized(req: NextRequest): boolean {
  if (!RPC_WEBHOOK_SECRET) {
    // No secret configured — allow (dev only). Set RPC_WEBHOOK_SECRET in production.
    return true;
  }
  const headerToken = req.headers.get("x-webhook-secret");
  const queryToken  = new URL(req.url).searchParams.get("token");
  return headerToken === RPC_WEBHOOK_SECRET || queryToken === RPC_WEBHOOK_SECRET;
}

// ---------------------------------------------------------------------------
// Payload — the flat JSON you build in the Zapier "POST" webhook step.
// Map Rock Paper Coin trigger fields onto these keys.
// ---------------------------------------------------------------------------

interface RpcPayload {
  // Which RPC event fired. Accepts a few spellings so the Zap is easy to build.
  event?: string;          // e.g. "contract_sent" | "contract_signed" | "invoice_paid" | "invoice_sent"
  couple_email?: string;   // the client's email in RPC (used to match the Tours record)
  couple_names?: string;   // fallback match if email is missing
  document_name?: string;  // name of the contract / invoice
  document_url?: string;   // link back to the document in RPC
  amount?: string;         // invoice / payment amount, if relevant
  wedding_date?: string;   // event date, if RPC exposes it
}

// Normalize whatever the Zap sends into one of our known event kinds.
type RpcEventKind = "contract_sent" | "contract_signed" | "invoice_sent" | "invoice_paid" | "unknown";

function classifyEvent(raw: string): RpcEventKind {
  const e = raw.toLowerCase();
  if (e.includes("sign") || e.includes("execut") || e.includes("complet")) return "contract_signed";
  if (e.includes("contract") && e.includes("sent"))                        return "contract_sent";
  if (e.includes("paid") || e.includes("payment"))                         return "invoice_paid";
  if (e.includes("invoice"))                                               return "invoice_sent";
  if (e.includes("contract"))                                              return "contract_sent";
  return "unknown";
}

// Each event kind maps to a Booking Status on the Tours record.
const STATUS_BY_EVENT: Record<RpcEventKind, string | null> = {
  contract_sent:   "Contract Out",
  contract_signed: "Booked",
  invoice_sent:    "Invoice Sent",
  invoice_paid:    "Deposit Paid",
  unknown:         null,
};

// ---------------------------------------------------------------------------
// Airtable helpers
// ---------------------------------------------------------------------------

interface ToursRecord {
  id: string;
  fields: Record<string, unknown>;
}

async function findToursByEmail(email: string): Promise<ToursRecord | null> {
  const res = await fetch(toursSearchUrl(AIRTABLE_BASE_ID, TOURS_TABLE_ID, emailFormula(email)), {
    headers: { Authorization: `Bearer ${AIRTABLE_API_KEY}` },
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.records?.[0] ?? null;
}

async function findToursByName(name: string): Promise<ToursRecord | null> {
  const res = await fetch(toursSearchUrl(AIRTABLE_BASE_ID, TOURS_TABLE_ID, nameFormula(name)), {
    headers: { Authorization: `Bearer ${AIRTABLE_API_KEY}` },
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.records?.[0] ?? null;
}

// How far along a booking is. Rock Paper Coin events do not arrive in a
// fixed order: an invoice usually follows the signed contract, and each
// later invoice fires again. Writing every event's status as it came meant a
// booked couple flipped back to "Invoice Sent" when their invoice went out,
// which hid them from booked counts on the dashboard and could let the
// cold-lead emails treat them as unbooked. Status now only moves forward.
const STATUS_RANK: Record<string, number> = {
  "Contract Out": 1,
  "Invoice Sent": 1,
  "Booked":       2,
  "Deposit Paid": 3,
};

function rankOf(status: unknown): number {
  return typeof status === "string" ? STATUS_RANK[status] ?? 0 : 0;
}

async function updateToursRecord(recordId: string, fields: Record<string, unknown>): Promise<void> {
  const res = await fetch(
    `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${TOURS_TABLE_ID}/${recordId}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${AIRTABLE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ fields, typecast: true }),
    }
  );
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`RPC webhook: Tours update failed for ${recordId}:`, body);
    alertStaff({
      title: "A Rock Paper Coin update was not saved to Airtable",
      action: "A contract or payment change did not reach the couple's Tours row. Update their booking status in Airtable by hand.",
      details: { "Airtable record": recordId, Change: JSON.stringify(fields), Error: body.slice(0, 300) },
      key: recordId,
    });
  }
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

export async function POST(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let payload: RpcPayload;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const kind = classifyEvent(payload.event ?? "");
  const newStatus = STATUS_BY_EVENT[kind];

  if (kind === "unknown" || !newStatus) {
    // Not an event we act on — acknowledge so Zapier doesn't retry.
    return NextResponse.json({ ok: true, ignored: true, event: payload.event ?? null });
  }

  try {
    // Match the couple: email first, then name.
    let tourRecord: ToursRecord | null = null;
    if (payload.couple_email) {
      tourRecord = await findToursByEmail(payload.couple_email);
    }
    if (!tourRecord && payload.couple_names) {
      const firstName = payload.couple_names.split(/[&,]/)[0].trim();
      if (firstName) tourRecord = await findToursByName(firstName);
    }

    if (!tourRecord) {
      console.warn(`RPC webhook: no Tours record found for ${payload.couple_email || payload.couple_names || "unknown"}`);
      alertStaff({
        title: "A Rock Paper Coin update matched no couple in Airtable",
        action: "A contract or payment came in for a couple with no Tours row under that email. Find or add the couple and set their booking status by hand, so follow-up emails stop for them.",
        details: { Event: kind, Couple: payload.couple_names, Email: payload.couple_email, Document: payload.document_name, Amount: payload.amount },
        key: payload.couple_email || payload.couple_names,
      });
      return NextResponse.json({ ok: true, matched: false, event: kind });
    }

    const current = tourRecord.fields["Booking Status"];
    const fields: Record<string, unknown> = {};
    if (rankOf(newStatus) >= rankOf(current)) fields["Booking Status"] = newStatus;
    if (payload.document_url)  fields["RPC Document URL"] = payload.document_url;
    if (payload.document_name) fields["RPC Document Name"] = payload.document_name;
    if (payload.wedding_date)  fields["Wedding Date"] = payload.wedding_date;

    // Payment-specific fields
    if (kind === "invoice_paid" && payload.amount) {
      fields["Last Payment Amount"] = payload.amount;
    }

    if (Object.keys(fields).length) await updateToursRecord(tourRecord.id, fields);
    const finalStatus = (fields["Booking Status"] as string | undefined) ?? current;
    console.log(`RPC webhook: ${kind} on ${tourRecord.id}; status now "${finalStatus}"`);

    return NextResponse.json({
      ok: true,
      matched: true,
      recordId: tourRecord.id,
      event: kind,
      status: finalStatus,
    });
  } catch (err) {
    console.error("RPC webhook processing error:", err);
    alertStaff({
      title: "A Rock Paper Coin update could not be processed",
      action: "A contract or payment change may be missing from Airtable. Check recent activity in Rock Paper Coin against the Tours table.",
      details: { Error: String(err).slice(0, 300) },
    });
    return NextResponse.json({ ok: false, error: "Webhook failed" }, { status: 500 });
  }
}
