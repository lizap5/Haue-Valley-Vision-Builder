import { NextRequest, NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { emailFormula, toursSearchUrl } from "@/lib/airtable-match";
import { alertStaff } from "@/lib/alert";

const AIRTABLE_API_KEY   = process.env.AIRTABLE_API_KEY!;
const AIRTABLE_BASE_ID   = process.env.AIRTABLE_BASE_ID!;
const TOURS_TABLE_ID     = process.env.AIRTABLE_TOURS_TABLE_ID!;
const SIGNING_KEY        = process.env.CALENDLY_WEBHOOK_SIGNING_KEY ?? "";

// Calendly signs each delivery as "t=<timestamp>,v1=<hex>", where the hex is
// an HMAC-SHA256 of "<timestamp>.<raw body>". This used to hash the body
// alone, which never matches, so with a signing key set every booking would
// have been refused. Without a key, deliveries are accepted unverified.
function verifySignature(rawBody: string, header: string | null): boolean {
  if (!SIGNING_KEY) return true;
  if (!header) return false;
  try {
    const parts = Object.fromEntries(
      header.split(",").map((kv) => {
        const i = kv.indexOf("=");
        return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
      })
    );
    const t = parts["t"];
    const v1 = parts["v1"];
    if (!t || !v1) return false;
    const expected = createHmac("sha256", SIGNING_KEY).update(`${t}.${rawBody}`).digest("hex");
    if (v1.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(v1, "hex"), Buffer.from(expected, "hex"));
  } catch {
    return false;
  }
}

interface ToursRecord {
  id: string;
  fields: Record<string, unknown>;
}

// Most recent Tours row for this address, compared without regard to case.
async function findRecordByEmail(email: string): Promise<ToursRecord | null> {
  const res = await fetch(toursSearchUrl(AIRTABLE_BASE_ID, TOURS_TABLE_ID, emailFormula(email)), {
    headers: { Authorization: `Bearer ${AIRTABLE_API_KEY}` },
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.records?.[0] ?? null;
}

// A couple who books a tour without using the Vision Builder, or with a
// different email, used to be dropped here: no row, so no prep, no display
// and nothing for Otter to attach its follow-up draft to. Now they get a row
// of their own. If they finish the builder later, it fills this same row.
async function createTourRecord(name: string, email: string, fields: Record<string, unknown>): Promise<string | null> {
  const res = await fetch(`https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${TOURS_TABLE_ID}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${AIRTABLE_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      fields: {
        "Couple Names": name,
        "Email": email,
        "Vision Builder Completed": false,
        ...fields,
      },
      typecast: true,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`Calendly webhook: could not create Tours row for ${email}:`, body);
    alertStaff({
      title: "A Calendly tour booking was not added to Airtable",
      action: "A couple booked a tour, but no Tours row was made, so there is no prep and the display will not turn on. Add the tour in Airtable by hand.",
      details: { Couple: name, Email: email, Tour: String(fields["Tour Date"] ?? "") + " " + String(fields["Tour Time"] ?? ""), Error: body.slice(0, 300) },
      key: email,
    });
    return null;
  }
  const data = await res.json();
  return data.id ?? null;
}

async function patchRecord(recordId: string, fields: Record<string, unknown>): Promise<boolean> {
  const res = await fetch(`https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${TOURS_TABLE_ID}/${recordId}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${AIRTABLE_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ fields, typecast: true }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`Calendly webhook: Tours update failed for ${recordId}:`, body);
    alertStaff({
      title: "A Calendly tour change was not saved to Airtable",
      action: "A tour was booked, moved or cancelled in Calendly, but the Tours row did not update. Check the tour time and status in Airtable.",
      details: { "Airtable record": recordId, Change: JSON.stringify(fields), Error: body.slice(0, 300) },
      key: recordId,
    });
  }
  return res.ok;
}

function tourFieldsFor(scheduledAt: string): { fields: Record<string, unknown>; readable: string } {
  // "Tour Date" is an Airtable Date field and "Tour Time" a text field beside
  // it, so they are written separately: an ISO calendar date (en-CA formats
  // that way) and a plain time of day, both in the venue's time zone.
  const d = new Date(scheduledAt);
  const tourDate = d.toLocaleDateString("en-CA", {
    year: "numeric", month: "2-digit", day: "2-digit", timeZone: "America/Chicago",
  });
  const tourTime = d.toLocaleTimeString("en-US", {
    hour: "numeric", minute: "2-digit", timeZone: "America/Chicago",
  });
  const readable = d.toLocaleString("en-US", {
    weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit",
    timeZone: "America/Chicago",
  });
  return {
    fields: {
      "Tour Date":         tourDate,
      "Tour Time":         tourTime,
      "Tour ISO DateTime": scheduledAt,
      "Tour Status":       "Scheduled",
    },
    readable,
  };
}

function sameMoment(a: unknown, b: string): boolean {
  if (typeof a !== "string" || !a) return false;
  return new Date(a).getTime() === new Date(b).getTime();
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  const signature = req.headers.get("calendly-webhook-signature");

  if (!verifySignature(rawBody, signature)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const event = payload.event as string;
  if (event !== "invitee.created" && event !== "invitee.canceled") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  try {
    const invitee     = payload.payload as Record<string, unknown>;
    const email       = ((invitee.email as string) ?? "").trim();
    const name        = ((invitee.name as string) ?? "").trim();
    const scheduledAt = ((invitee.scheduled_event as Record<string, unknown>)?.start_time as string) ?? "";

    if (!email || !scheduledAt) {
      return NextResponse.json({ ok: false, error: "Missing email or start_time" }, { status: 400 });
    }

    const record = await findRecordByEmail(email);

    // ── Cancellation ────────────────────────────────────────────────────────
    // A cancelled tour used to stay "Scheduled", so the display still came on
    // for a couple who was not coming. A reschedule arrives as a cancellation
    // flagged rescheduled plus a new booking; the booking moves the tour, so
    // the cancellation half is skipped. The row is only marked cancelled if it
    // still holds the cancelled time, so a newer booking is never undone.
    if (event === "invitee.canceled") {
      if (invitee.rescheduled === true) {
        return NextResponse.json({ ok: true, ignored: true, reason: "rescheduled" });
      }
      if (!record) {
        console.warn(`Calendly webhook: cancellation for ${email} matched no Tours row`);
        return NextResponse.json({ ok: true, matched: false });
      }
      if (!sameMoment(record.fields["Tour ISO DateTime"], scheduledAt)) {
        return NextResponse.json({ ok: true, matched: true, ignored: true, reason: "different tour time" });
      }
      await patchRecord(record.id, { "Tour Status": "Cancelled" });
      console.log(`Tour cancelled for ${name} (${email}); Airtable record ${record.id} updated`);
      return NextResponse.json({ ok: true, matched: true, cancelled: true });
    }

    // ── New booking ─────────────────────────────────────────────────────────
    const { fields, readable } = tourFieldsFor(scheduledAt);

    if (record) {
      await patchRecord(record.id, fields);
      console.log(`Tour scheduled for ${name} (${email}) on ${readable}; Airtable record ${record.id} updated`);
      return NextResponse.json({ ok: true, matched: true, tourDate: fields["Tour Date"], tourTime: fields["Tour Time"] });
    }

    const createdId = await createTourRecord(name, email, fields);
    console.log(`Tour scheduled for ${name} (${email}) on ${readable}; new Airtable record ${createdId}`);
    return NextResponse.json({ ok: Boolean(createdId), matched: false, created: createdId });
  } catch (err) {
    console.error("Calendly webhook error:", err);
    alertStaff({
      title: "A Calendly booking could not be processed",
      action: "A tour booking or cancellation from Calendly may be missing from Airtable. Compare Calendly's upcoming tours with the Tours table.",
      details: { Error: String(err).slice(0, 300) },
    });
    return NextResponse.json({ ok: false, error: "Webhook failed" }, { status: 500 });
  }
}
