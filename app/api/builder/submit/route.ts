import { NextRequest, NextResponse } from "next/server";
import { BuilderState } from "@/lib/builder-state";
import {
  VIBES, AISLE_FLOWERS, ARCHES, LINEN_COLORS, ACCENT_METALS,
  SIGNATURE_DRINKS, CEREMONY_LOCATIONS, labelFor,
} from "@/lib/calculator-options";
import { guard } from "@/lib/request-guard";
import { emailFormula, toursSearchUrl } from "@/lib/airtable-match";
import { alertStaff } from "@/lib/alert";

const AIRTABLE_API_KEY = process.env.AIRTABLE_API_KEY!;
const AIRTABLE_BASE_ID = process.env.AIRTABLE_BASE_ID!;
const TOURS_TABLE_ID = process.env.AIRTABLE_TOURS_TABLE_ID!;

const SEASON_LABELS: Record<string, string> = {
  spring: "Spring",
  summer: "Summer",
  fall: "Fall",
  winter: "Winter",
  unsure: "Not sure",
};

const PHOTO_STYLE_LABELS: Record<string, string> = {
  airy: "Light and Airy",
  moody: "Dark and Moody",
};

const PRIORITY_LABELS: Record<string, string> = {
  photographs: "Photographs we'll look at forever",
  guest_experience: "Every guest feels taken care of",
  atmosphere: "A space that takes your breath away",
  stress_free: "A day we actually get to enjoy",
  food_drink: "Food and drinks that wow",
  all_inclusive: "Everything handled, start to finish",
};

const GUEST_COUNT_LABELS: Record<number, string> = {
  50: "Under 50",
  100: "50 – 100",
  150: "100 – 150",
  200: "150 – 200",
  201: "200+",
};

// The tiles they tapped plus anything they typed. The typed answer is often
// the only one given, and it is the drink the team will have waiting.
function drinksAnswer(state: BuilderState): string {
  if (state.alcohol_opt_out) return "No alcohol, mocktails";
  const picked = (state.signature_drinks ?? []).map((v) => labelFor(SIGNATURE_DRINKS, v));
  const typed = state.other_drinks?.trim();
  if (typed) picked.push(typed);
  return picked.join(", ");
}

// A couple can reach the Tours table twice: once when they book on Calendly
// (which now creates a row when there is none) and once when they finish the
// builder. Refreshing the result page also used to add a second row. Reuse
// the couple's row in either case instead of creating another one.
async function findReusableRow(email: string, today: string): Promise<{ id: string; keepStatus: boolean } | null> {
  if (!email) return null;
  const res = await fetch(toursSearchUrl(AIRTABLE_BASE_ID, TOURS_TABLE_ID, emailFormula(email), 5), {
    headers: { Authorization: `Bearer ${AIRTABLE_API_KEY}` },
  });
  if (!res.ok) return null;
  const data = await res.json();
  for (const r of (data.records ?? []) as { id: string; fields: Record<string, unknown> }[]) {
    const completed = r.fields["Vision Builder Completed"] === true;
    const submitted = r.fields["Submitted At"] as string | undefined;
    // A row the builder has not filled yet (made from a Calendly booking):
    // fill it, but leave its tour status alone, since it may be Scheduled.
    if (!completed) return { id: r.id, keepStatus: true };
    // The same couple finishing again today is a refresh or a double tap.
    if (submitted === today) return { id: r.id, keepStatus: true };
  }
  return null;
}

export async function POST(req: NextRequest) {
  const refused = guard(req, "submit", 10);
  if (refused) return refused;

  try {
    if (!AIRTABLE_API_KEY || !AIRTABLE_BASE_ID || !TOURS_TABLE_ID) {
      return NextResponse.json({ ok: false, error: "Missing Airtable config" });
    }

    const state: BuilderState = await req.json();

    // The Tours table has no columns for these four answers. Rather than
    // dropping what the couple told us, fold them into Additional Notes as a
    // labeled line so the info still reaches whoever preps the tour.
    const aisleFlowers = state.aisle_flowers === "unsure" ? "Undecided" : labelFor(AISLE_FLOWERS, state.aisle_flowers);
    const archSelection = state.arch_selection === "unsure" ? "Undecided" : labelFor(ARCHES, state.arch_selection);
    const linenColors = (state.linen_colors ?? []).map((v) => labelFor(LINEN_COLORS, v)).join(", ");
    const accentMetal = labelFor(ACCENT_METALS, state.accent_metal);
    const decorDetails = [aisleFlowers && `Aisle Flowers: ${aisleFlowers}`, archSelection && `Arch: ${archSelection}`, linenColors && `Linens: ${linenColors}`, accentMetal && `Accent Metal: ${accentMetal}`].filter(Boolean).join(" | ");
    const combinedNotes = [decorDetails, state.additional_notes?.trim()].filter(Boolean).join("\n\n");
    
    const fields: Record<string, unknown> = {
      "Couple Names":             state.couple_names ?? "",
      "Email":                    state.email ?? "",
      "Wedding Date":             state.wedding_date ?? "",
      "Photo Style":              PHOTO_STYLE_LABELS[state.photography_style ?? ""] ?? "",
      "Style Name":                     labelFor(VIBES, state.vibe),
      "Ceremony Location":        state.ceremony_location === "unsure" ? "Undecided" : labelFor(CEREMONY_LOCATIONS, state.ceremony_location),
      "Season":                   SEASON_LABELS[state.season ?? ""] ?? "",
      "Favorite Drinks":         drinksAnswer(state),
      "The One Thing":            PRIORITY_LABELS[state.priority ?? ""] ?? "",
      "Guest Count":              GUEST_COUNT_LABELS[state.guest_count ?? 0] ?? "",
      "All-Inclusive Interest":   state.all_inclusive_intent ?? false,
      "Budget Range":             state.budget_range ?? "",
      "How They Heard About Us":  state.heard_about ?? "",
      "Additional Notes":         combinedNotes,
      "Tour Status":              "Upcoming",
      "Vision Builder Completed": true,
      "Submitted At":             new Date().toISOString().split("T")[0],
    };

    const cleanFields = Object.fromEntries(
      Object.entries(fields).filter(([, v]) => v !== "" && v !== null && v !== undefined)
    );

    const today = fields["Submitted At"] as string;
    const existing = await findReusableRow(state.email ?? "", today).catch(() => null);
    if (existing?.keepStatus) delete cleanFields["Tour Status"];

    const res = await fetch(
      existing
        ? `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${TOURS_TABLE_ID}/${existing.id}`
        : `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${TOURS_TABLE_ID}`,
      {
        method: existing ? "PATCH" : "POST",
        headers: {
          Authorization: `Bearer ${AIRTABLE_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fields: cleanFields }),
      }
    );

    if (!res.ok) {
      const err = await res.text();
      console.error("Airtable Tours write error:", err);
      alertStaff({
        title: "A couple's Vision Builder answers were not saved to Airtable",
        action: "The couple finished the builder, but their answers did not reach the Tours table. Add them by hand from the new submission email, or contact the couple.",
        details: { Couple: state.couple_names, Email: state.email, Error: err.slice(0, 500) },
        key: state.email,
      });
      return NextResponse.json({ ok: false, error: "Airtable write failed" }, { status: 502 });
    }

    const data = await res.json();
    return NextResponse.json({ ok: true, id: data.id, updated: Boolean(existing) });
  } catch (err) {
    console.error("Submit error:", err);
    alertStaff({
      title: "A Vision Builder submission failed",
      action: "A couple's answers may not have been saved to Airtable. Check the Tours table and the new submission emails.",
      details: { Error: String(err).slice(0, 500) },
    });
    return NextResponse.json({ ok: false, error: "Submit failed" }, { status: 500 });
  }
}
