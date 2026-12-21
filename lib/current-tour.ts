// The one tour the venue screen may show: a Scheduled tour that starts in
// the next 15 minutes or started within the last 90.
//
// The screen used to look a couple up by any name typed into its web
// address, so anyone with the address could read any couple's names,
// wedding date and vision. Now the screen and the data behind it only ever
// serve the tour happening now; there is nothing to look up.
//
// When two tours fall inside the window (back to back), the later one wins:
// that is the couple walking in, and the earlier couple has finished.

export const LEAD_MINUTES  = 15;
export const TRAIL_MINUTES = 90;

export interface CurrentTour {
  id: string;
  fields: Record<string, unknown>;
}

export async function getCurrentTour(now = new Date()): Promise<CurrentTour | null> {
  const AIRTABLE_API_KEY = process.env.AIRTABLE_API_KEY;
  const AIRTABLE_BASE_ID = process.env.AIRTABLE_BASE_ID;
  const TOURS_TABLE_ID   = process.env.AIRTABLE_TOURS_TABLE_ID;
  if (!AIRTABLE_API_KEY || !AIRTABLE_BASE_ID || !TOURS_TABLE_ID) return null;

  const windowStart = new Date(now.getTime() - TRAIL_MINUTES * 60 * 1000).toISOString();
  const windowEnd   = new Date(now.getTime() + LEAD_MINUTES  * 60 * 1000).toISOString();
  const formula =
    `AND(IS_AFTER({Tour ISO DateTime}, "${windowStart}"), ` +
    `IS_BEFORE({Tour ISO DateTime}, "${windowEnd}"), {Tour Status} = "Scheduled")`;

  const url =
    `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${TOURS_TABLE_ID}` +
    `?filterByFormula=${encodeURIComponent(formula)}&maxRecords=1` +
    `&sort[0][field]=${encodeURIComponent("Tour ISO DateTime")}&sort[0][direction]=desc`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${AIRTABLE_API_KEY}` },
    cache: "no-store",
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.records?.[0] ?? null;
}
