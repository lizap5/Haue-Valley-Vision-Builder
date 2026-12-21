import { after } from "next/server";
import { overLimit } from "./request-guard";

// Failure alerts for the Haue Valley team.
//
// Before this, when an Airtable save, an email or a webhook failed, the only
// trace was a line in Vercel's logs that nobody reads. Now the failures that
// lose something (a couple's submission, a booking update, a tour recording)
// also send a short email to the staff inbox, so someone can step in.
//
// These go to staff only, never to a couple. They send through Resend, so
// they work once the sending domain is verified there; a failure of Resend
// itself cannot be reported this way and still shows only in the logs.

const ALERT_TO   = (process.env.ALERT_EMAIL ?? process.env.STAFF_NOTIFY_EMAIL ?? "hauevalley@gmail.com")
  .split(",").map((s) => s.trim()).filter(Boolean);
const ALERT_FROM = process.env.RESEND_FROM_EMAIL ?? "hello@hauevalleyweddings.com";

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export interface AlertInput {
  // Short plain-English headline, e.g. "A couple's Vision Builder answers were not saved".
  title: string;
  // What the team should do about it, in a sentence or two.
  action: string;
  // Facts that help them find it: couple, email, tour time, error text.
  details?: Record<string, string | number | boolean | null | undefined>;
  // Alerts with the same title and key are sent once an hour. Pass the
  // couple's email so two different couples each get their own alert.
  key?: string;
}

async function send(input: AlertInput): Promise<void> {
  if (!process.env.RESEND_API_KEY || !ALERT_TO.length) {
    console.error("Alert not sent (email not configured):", input.title);
    return;
  }
  const rows = Object.entries(input.details ?? {})
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#6B7355;font-weight:700;vertical-align:top;white-space:nowrap;">${esc(k)}</td><td style="padding:4px 0;color:#2C2C2C;">${esc(String(v)).slice(0, 2000)}</td></tr>`)
    .join("");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#2C2C2C;max-width:560px;">
  <p style="margin:0 0 4px;font-size:10px;letter-spacing:0.25em;text-transform:uppercase;color:#4A5733;font-weight:700;">Haue Valley Planning Desk alert</p>
  <h2 style="margin:0 0 12px;font-family:Georgia,serif;font-weight:400;font-size:20px;">${esc(input.title)}</h2>
  <p style="margin:0 0 16px;">${esc(input.action)}</p>
  ${rows ? `<table cellpadding="0" cellspacing="0" style="font-size:13px;">${rows}</table>` : ""}
  <p style="margin:20px 0 0;font-size:12px;color:#6B7355;">Sent automatically by the Vision Builder site when something did not go through.</p>
</div>`;
  try {
    const { Resend } = await import("resend");
    const resend = new Resend(process.env.RESEND_API_KEY);
    const { error } = await resend.emails.send({
      from: `Haue Valley Planning Desk <${ALERT_FROM}>`,
      to: ALERT_TO,
      subject: `Alert: ${input.title}`,
      html,
    });
    if (error) console.error("Alert email failed:", error);
  } catch (err) {
    console.error("Alert email failed:", err);
  }
}

/**
 * Sends a staff alert after the response has gone out, so the caller is not
 * slowed down. The same headline for the same couple is sent at most once an
 * hour per server, so an outage does not flood the inbox.
 */
export function alertStaff(input: AlertInput): void {
  if (overLimit(`alert:${input.title}:${input.key ?? ""}`, 1, 60 * 60 * 1000)) return;
  try {
    after(() => send(input));
  } catch {
    // Outside a request (should not happen in a route): send directly.
    void send(input);
  }
}
