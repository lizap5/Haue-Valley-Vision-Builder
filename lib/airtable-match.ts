// Shared helpers for finding a couple's row in the Tours table.
//
// Every lookup used to drop the raw value into an Airtable formula as
// {Email} = "value". Two problems: Airtable's = is case sensitive, so
// Jane@Gmail.com from Calendly never matched jane@gmail.com typed into the
// builder; and a quote in the value broke the formula outright. These helpers
// compare lowercased and escape the value first.

export function formulaString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function emailFormula(email: string): string {
  return `LOWER(TRIM({Email})) = ${formulaString(email.trim().toLowerCase())}`;
}

export function nameFormula(name: string): string {
  return `FIND(${formulaString(name.trim().toLowerCase())}, LOWER({Couple Names})) > 0`;
}

export function toursSearchUrl(baseId: string, tableId: string, formula: string, maxRecords = 1): string {
  return (
    `https://api.airtable.com/v0/${baseId}/${tableId}` +
    `?filterByFormula=${encodeURIComponent(formula)}` +
    `&maxRecords=${maxRecords}` +
    `&sort[0][field]=${encodeURIComponent("Submitted At")}&sort[0][direction]=desc`
  );
}
