import { NextRequest, NextResponse } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { isAdminAuthorized, unauthorizedReason } from "@/lib/image-tagging";
import { sendStaffEmail, staffRecipients, staffEmailFrame, rowsTable, esc, venueDay } from "@/lib/staff-email";
import { alertStaff } from "@/lib/alert";
import { stripDashes } from "@/lib/haue-valley-voice";

export const maxDuration = 60;

// The pre-tour brief: one email each morning with a short brief for every
// tour on today's schedule, so the guide walks in knowing what the couple
// picked, what matters to them and what to bring up.
//
// Runs daily from vercel.json. Goes to TOUR_BRIEF_EMAIL (comma separated),
// falling back to STAFF_NOTIFY_EMAIL, then the staff inbox. Staff only.
//
//   /api/admin/tour-brief?token=...&dry=1          preview without sending
//   /api/admin/tour-brief?token=...&date=tomorrow  brief for tomorrow instead

interface Tour { id: string; fields: Record<string, unknown> }

async function toursBetween(start: Date, end: Date): Promise<Tour[]> {
  const base = process.env.AIRTABLE_BASE_ID;
  const table = process.env.AIRTABLE_TOURS_TABLE_ID;
  const formula =
    `AND({Tour Status} = "Scheduled", ` +
    `IS_AFTER({Tour ISO DateTime}, "${new Date(start.getTime() - 1000).toISOString()}"), ` +
    `IS_BEFORE({Tour ISO DateTime}, "${end.toISOString()}"))`;
  const url =
    `https://api.airtable.com/v0/${base}/${table}?filterByFormula=${encodeURIComponent(formula)}` +
    `&sort[0][field]=${encodeURIComponent("Tour ISO DateTime")}&sort[0][direction]=asc`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.AIRTABLE_API_KEY}` }, cache: "no-store" });
  if (!res.ok) throw new Error(`Airtable ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).records ?? [];
}

const s = (v: unknown) => (v == null ? "" : String(v).trim());

// Three talking points and two questions, written from what the couple told
// the builder. Never pricing, never promises.
async function talkingPoints(f: Record<string, unknown>): Promise<{ points: string[]; questions: string[] }> {
  if (!process.env.ANTHROPIC_API_KEY) return { points: [], questions: [] };
  const facts = [
    ["Couple", f["Couple Names"]], ["Wedding date", f["Wedding Date"]], ["Season", f["Season"]],
    ["Guests", f["Guest Count"]], ["Budget", f["Budget Range"]], ["Style", f["Style Name"]],
    ["Ceremony site", f["Ceremony Location"]], ["Photo style", f["Photo Style"]],
    ["Drinks", f["Favorite Drinks"]], ["What matters most", f["The One Thing"]],
    ["All-inclusive interest", f["All-Inclusive Interest"] ? "yes" : ""],
    ["Decor picks and notes", f["Additional Notes"]], ["How they found us", f["How They Heard About Us"]],
  ].filter(([, v]) => s(v)).map(([k, v]) => `${k}: ${s(v)}`).join("\n");
  if (!facts) return { points: [], questions: [] };

  const prompt = `You are preparing a venue tour guide at Haue Valley Weddings (Pacific, MO) for a couple arriving today. Here is what the couple told the online Vision Builder:

${facts}

Write a JSON object with:
- "points": exactly 3 short talking points (under 25 words each) the guide can use on the walk-through, each tied to something the couple chose or said.
- "questions": exactly 2 short questions the guide could ask to learn more.

Rules: never mention prices, discounts, availability or packages beyond what the couple said. Do not invent facts about the couple. Plain sentences, no dashes. Return only the JSON.`;

  try {
    const client = new Anthropic();
    const msg = await client.messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 500,
      messages: [{ role: "user", content: prompt }],
    });
    const raw = (msg.content[0] as { type: string; text: string }).text;
    const json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    const clean = (a: unknown) => (Array.isArray(a) ? a.map((x) => stripDashes(String(x))).slice(0, 3) : []);
    return { points: clean(json.points), questions: clean(json.questions).slice(0, 2) };
  } catch (err) {
    console.error("tour-brief: talking points failed:", err);
    return { points: [], questions: [] };
  }
}

function tourSection(t: Tour, extra: { points: string[]; questions: string[] }): string {
  const f = t.fields;
  const time = s(f["Tour Time"]) || (f["Tour ISO DateTime"]
    ? new Date(s(f["Tour ISO DateTime"])).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" })
    : "");
  const allIn = f["All-Inclusive Interest"] === true;
  const builderDone = f["Vision Builder Completed"] === true;
  const list = (items: string[]) =>
    items.length ? `<ul style="margin:4px 0 12px;padding-left:18px;">${items.map((i) => `<li style="margin:0 0 4px;">${esc(i)}</li>`).join("")}</ul>` : "";

  return `<div style="border-top:1px solid #E8E3D9;padding:18px 0 6px;">
  <p style="margin:0;font-size:11px;letter-spacing:0.2em;text-transform:uppercase;color:#6B7355;font-weight:700;">${esc(time)}${s(f["Tour Guide Name"]) ? ` · Guide: ${esc(f["Tour Guide Name"])}` : ""}</p>
  <h2 style="margin:4px 0 10px;font-family:Georgia,serif;font-weight:400;font-size:20px;">${esc(f["Couple Names"] || "Couple")}</h2>
  ${allIn ? `<p style="margin:0 0 10px;background:#4A5733;color:#FFFFFF;padding:8px 12px;font-size:12px;font-weight:700;letter-spacing:0.08em;">INTERESTED IN ALL-INCLUSIVE: mention it on the tour</p>` : ""}
  ${builderDone ? "" : `<p style="margin:0 0 10px;color:#6B7355;font-size:13px;">They booked without finishing the Vision Builder, so there are no style picks yet.</p>`}
  ${rowsTable([
    ["Wedding date", f["Wedding Date"]], ["Guests", f["Guest Count"]], ["Budget", f["Budget Range"]],
    ["Style", f["Style Name"]], ["Ceremony", f["Ceremony Location"]], ["Photo style", f["Photo Style"]],
    ["Drinks", f["Favorite Drinks"]], ["Matters most", f["The One Thing"]],
    ["Decor picks", f["Additional Notes"]], ["Found us via", f["How They Heard About Us"]],
    ["Email", f["Email"]],
  ])}
  ${extra.points.length ? `<p style="margin:8px 0 0;font-weight:700;font-size:13px;">Talking points</p>${list(extra.points)}` : ""}
  ${extra.questions.length ? `<p style="margin:4px 0 0;font-weight:700;font-size:13px;">Questions to ask</p>${list(extra.questions)}` : ""}
</div>`;
}

export async function GET(req: NextRequest) {
  if (!isAdminAuthorized(req)) {
    return NextResponse.json(unauthorizedReason(req), { status: 401 });
  }
  const url = new URL(req.url);
  const dry = url.searchParams.get("dry") === "1";
  const day = venueDay(url.searchParams.get("date") === "tomorrow" ? 1 : 0);

  try {
    const tours = await toursBetween(day.start, day.end);
    if (!tours.length) {
      return NextResponse.json({ ok: true, sent: false, message: `No scheduled tours on ${day.label}. No brief sent.` });
    }

    const extras = await Promise.all(tours.map((t) => talkingPoints(t.fields)));
    const dateLabel = new Date(`${day.label}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
    const body =
      `<p style="margin:0 0 8px;">${tours.length} tour${tours.length === 1 ? "" : "s"} on the schedule. Talking points are suggestions written from the couple's own answers; check them against what you know.</p>` +
      tours.map((t, i) => tourSection(t, extras[i])).join("");
    const html = staffEmailFrame("Pre-tour brief", dateLabel, body);
    const subject = `Today's tour brief: ${tours.map((t) => s(t.fields["Couple Names"]) || "Couple").join(", ")}`.slice(0, 180);

    if (dry) return NextResponse.json({ ok: true, dryRun: true, tours: tours.length, subject, html });

    const result = await sendStaffEmail(staffRecipients("TOUR_BRIEF_EMAIL"), subject, html);
    if (!result.ok) {
      alertStaff({
        title: "Today's tour brief did not send",
        action: "The guide will not get this morning's brief. Today's tours are in the Tours table.",
        details: { Tours: tours.length, Error: result.error },
      });
    }
    return NextResponse.json({ ok: result.ok, sent: result.ok, tours: tours.length, error: result.error });
  } catch (err) {
    console.error("tour-brief error:", err);
    alertStaff({
      title: "Today's tour brief could not be built",
      action: "The guide will not get this morning's brief. Today's tours are in the Tours table.",
      details: { Error: String(err).slice(0, 300) },
    });
    return NextResponse.json({ ok: false, error: "Brief failed" }, { status: 500 });
  }
}
