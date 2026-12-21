import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthorized, unauthorizedReason } from "@/lib/image-tagging";
import { sendStaffEmail, staffRecipients, staffEmailFrame, esc } from "@/lib/staff-email";
import { alertStaff } from "@/lib/alert";

export const maxDuration = 60;

// Kristin's weekly digest: a Monday email with the week ahead and the week
// behind, so she can see the pipeline without opening Airtable.
//
// Runs every Monday from vercel.json. Goes to DIGEST_EMAIL (comma separated),
// falling back to STAFF_NOTIFY_EMAIL, then the staff inbox. Staff only.
//
//   /api/admin/weekly-digest?token=...&dry=1   preview without sending

interface Rec { id: string; fields: Record<string, unknown> }

async function list(tableEnv: string, formula: string, sortField?: string): Promise<Rec[]> {
  const base = process.env.AIRTABLE_BASE_ID;
  const table = process.env[tableEnv];
  if (!table) return [];
  const out: Rec[] = [];
  let offset: string | undefined;
  do {
    let url = `https://api.airtable.com/v0/${base}/${table}?filterByFormula=${encodeURIComponent(formula)}&pageSize=100`;
    if (sortField) url += `&sort[0][field]=${encodeURIComponent(sortField)}&sort[0][direction]=asc`;
    if (offset) url += `&offset=${offset}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.AIRTABLE_API_KEY}` }, cache: "no-store" });
    if (!res.ok) throw new Error(`Airtable ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    out.push(...(data.records ?? []));
    offset = data.offset;
  } while (offset && out.length < 500);
  return out;
}

const s = (v: unknown) => (v == null ? "" : String(v).trim());
const when = (iso: unknown) =>
  iso ? new Date(s(iso)).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" }) : "";

function section(title: string, items: string[], empty: string): string {
  return `<p style="margin:20px 0 6px;font-size:11px;letter-spacing:0.2em;text-transform:uppercase;color:#4A5733;font-weight:700;">${esc(title)}</p>` +
    (items.length
      ? `<ul style="margin:0;padding-left:18px;">${items.map((i) => `<li style="margin:0 0 6px;">${i}</li>`).join("")}</ul>`
      : `<p style="margin:0;color:#6B7355;">${esc(empty)}</p>`);
}

export async function GET(req: NextRequest) {
  if (!isAdminAuthorized(req)) {
    return NextResponse.json(unauthorizedReason(req), { status: 401 });
  }
  const dry = new URL(req.url).searchParams.get("dry") === "1";
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 86400000).toISOString();
  const weekAhead = new Date(now.getTime() + 7 * 86400000).toISOString();
  const nowIso = now.toISOString();
  const threeDaysAgo = new Date(now.getTime() - 3 * 86400000).toISOString();

  try {
    const [upcoming, toured, submissions, newlyBooked, drafts, nudges] = await Promise.all([
      list("AIRTABLE_TOURS_TABLE_ID",
        `AND({Tour Status} = "Scheduled", IS_AFTER({Tour ISO DateTime}, "${nowIso}"), IS_BEFORE({Tour ISO DateTime}, "${weekAhead}"))`,
        "Tour ISO DateTime"),
      list("AIRTABLE_TOURS_TABLE_ID",
        `AND({Tour Status} = "Toured", IS_AFTER({Tour ISO DateTime}, "${weekAgo}"))`,
        "Tour ISO DateTime"),
      list("AIRTABLE_TOURS_TABLE_ID",
        `AND({Vision Builder Completed}, IS_AFTER({Submitted At}, DATEADD(TODAY(), -8, "days")))`),
      list("AIRTABLE_TOURS_TABLE_ID",
        `AND(OR({Booking Status} = "Booked", {Booking Status} = "Deposit Paid"), IS_AFTER(LAST_MODIFIED_TIME({Booking Status}), "${weekAgo}"))`),
      list("AIRTABLE_EMAIL_DRAFTS_TABLE_ID",
        `OR({Status} = "Draft", {Status} = "Needs Matching")`),
      // Toured more than three days ago, warm, and not booked yet.
      list("AIRTABLE_TOURS_TABLE_ID",
        `AND({Tour Status} = "Toured", IS_BEFORE({Tour ISO DateTime}, "${threeDaysAgo}"), IS_AFTER({Tour ISO DateTime}, DATEADD(TODAY(), -45, "days")), ` +
        `OR(FIND("positive", LOWER({Post-Tour Sentiment})), FIND("needs follow-up", LOWER({Post-Tour Sentiment}))), ` +
        `NOT(OR({Booking Status} = "Booked", {Booking Status} = "Deposit Paid")))`,
        "Tour ISO DateTime"),
    ]);

    const name = (r: Rec) => esc(s(r.fields["Couple Names"]) || "Couple");
    const needsMatching = drafts.filter((d) => s(d.fields["Status"]) === "Needs Matching").length;

    const body = [
      `<p style="margin:0 0 4px;">${upcoming.length} tour${upcoming.length === 1 ? "" : "s"} this week, ${toured.length} held last week, ${newlyBooked.length} new booking${newlyBooked.length === 1 ? "" : "s"}, and ${drafts.length} follow-up draft${drafts.length === 1 ? "" : "s"} waiting.</p>`,
      section("Tours this week",
        upcoming.map((r) => `<b>${esc(when(r.fields["Tour ISO DateTime"]))}</b>: ${name(r)}${r.fields["All-Inclusive Interest"] === true ? " (all-inclusive interest)" : ""}${s(r.fields["Style Name"]) ? `, ${esc(r.fields["Style Name"])}` : ""}`),
        "No tours scheduled this week."),
      section("New bookings",
        newlyBooked.map((r) => `${name(r)}: ${esc(r.fields["Booking Status"])}${s(r.fields["Wedding Date"]) ? `, wedding ${esc(r.fields["Wedding Date"])}` : ""}`),
        "No new bookings last week."),
      section("Couples worth a nudge",
        nudges.map((r) => `${name(r)}: toured ${esc(when(r.fields["Tour ISO DateTime"]))}, ${esc(r.fields["Post-Tour Sentiment"])}`),
        "Nobody warm is waiting on a follow-up."),
      section("Tours held last week",
        toured.map((r) => `${name(r)}: ${esc(r.fields["Post-Tour Sentiment"] || "no tour notes yet")}`),
        "No tours were held last week."),
      section("Follow-up drafts waiting in Email Drafts",
        drafts.length
          ? [`${drafts.length} waiting for review${needsMatching ? `, ${needsMatching} still need to be matched to a couple` : ""}.`]
          : [],
        "No drafts are waiting."),
      section("New Vision Builder submissions",
        submissions.map((r) => `${name(r)}${s(r.fields["Style Name"]) ? `, ${esc(r.fields["Style Name"])}` : ""}${s(r.fields["Tour Status"]) === "Scheduled" ? ", tour booked" : ", no tour booked yet"}`),
        "No new submissions last week."),
    ].join("");

    const dateLabel = now.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/Chicago" });
    const html = staffEmailFrame("Weekly digest", `Week of ${dateLabel}`, body);
    const subject = `Haue Valley weekly digest: ${upcoming.length} tours ahead, ${newlyBooked.length} new bookings`;

    if (dry) return NextResponse.json({ ok: true, dryRun: true, subject, html });

    const result = await sendStaffEmail(staffRecipients("DIGEST_EMAIL"), subject, html);
    if (!result.ok) {
      alertStaff({
        title: "The weekly digest did not send",
        action: "This week's summary did not go out. The same numbers are in the Planning Desk dashboard.",
        details: { Error: result.error },
      });
    }
    return NextResponse.json({ ok: result.ok, sent: result.ok, error: result.error });
  } catch (err) {
    console.error("weekly-digest error:", err);
    alertStaff({
      title: "The weekly digest could not be built",
      action: "This week's summary did not go out. The same numbers are in the Planning Desk dashboard.",
      details: { Error: String(err).slice(0, 300) },
    });
    return NextResponse.json({ ok: false, error: "Digest failed" }, { status: 500 });
  }
}
