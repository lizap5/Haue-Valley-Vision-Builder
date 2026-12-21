// Sends an email to the Haue Valley team through Resend. Used for the daily
// tour brief and the weekly digest. Staff only: nothing here ever writes to a
// couple.

export function staffRecipients(envName: string): string[] {
  return (process.env[envName] ?? process.env.STAFF_NOTIFY_EMAIL ?? "hauevalley@gmail.com")
    .split(",").map((s) => s.trim()).filter(Boolean);
}

export async function sendStaffEmail(to: string[], subject: string, html: string): Promise<{ ok: boolean; error?: string }> {
  if (!process.env.RESEND_API_KEY) return { ok: false, error: "RESEND_API_KEY is not set" };
  if (!to.length) return { ok: false, error: "No recipients" };
  try {
    const { Resend } = await import("resend");
    const resend = new Resend(process.env.RESEND_API_KEY);
    const from = process.env.RESEND_FROM_EMAIL ?? "hello@hauevalleyweddings.com";
    const { error } = await resend.emails.send({
      from: `Haue Valley Planning Desk <${from}>`,
      to,
      subject,
      html,
    });
    return error ? { ok: false, error: String(error.message ?? error) } : { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Wraps a staff email body in the Planning Desk's plain branded frame.
export function staffEmailFrame(kicker: string, heading: string, body: string): string {
  return `<div style="background:#FAF8F5;padding:24px 0;">
<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#2C2C2C;max-width:600px;margin:0 auto;background:#FFFFFF;">
  <div style="height:3px;background:#4A5733;"></div>
  <div style="padding:28px 32px;">
    <p style="margin:0 0 4px;font-size:10px;letter-spacing:0.3em;text-transform:uppercase;color:#4A5733;font-weight:700;">${esc(kicker)}</p>
    <h1 style="margin:0 0 20px;font-family:Georgia,serif;font-weight:400;font-size:24px;color:#2C2C2C;">${esc(heading)}</h1>
    ${body}
  </div>
  <div style="padding:16px 32px;border-top:1px solid #E8E3D9;font-size:11px;color:#6B7355;">Haue Valley Planning Desk · Pacific, MO</div>
</div></div>`;
}

export function rowsTable(rows: [string, unknown][]): string {
  const body = rows
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== "")
    .map(([k, v]) => `<tr><td style="padding:4px 14px 4px 0;color:#6B7355;font-weight:700;font-size:12px;vertical-align:top;white-space:nowrap;">${esc(k)}</td><td style="padding:4px 0;font-size:13px;">${esc(v)}</td></tr>`)
    .join("");
  return body ? `<table cellpadding="0" cellspacing="0" style="margin:0 0 12px;">${body}</table>` : "";
}

// Today's date in the venue's time zone, as YYYY-MM-DD, plus its UTC bounds.
export function venueDay(offsetDays = 0, now = new Date()): { label: string; start: Date; end: Date } {
  const tz = "America/Chicago";
  const ymd = new Date(now.getTime() + offsetDays * 86400000).toLocaleDateString("en-CA", { timeZone: tz });
  // Find the UTC instant of local midnight by probing the zone's offset.
  const probe = new Date(`${ymd}T12:00:00Z`);
  const localNoon = new Date(probe.toLocaleString("en-US", { timeZone: tz }));
  const offsetMs = probe.getTime() - localNoon.getTime();
  const start = new Date(new Date(`${ymd}T00:00:00Z`).getTime() + offsetMs);
  const end = new Date(start.getTime() + 86400000);
  return { label: ymd, start, end };
}
