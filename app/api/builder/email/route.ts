import { NextRequest, NextResponse } from "next/server";
import { BuilderState } from "@/lib/builder-state";
import { buildVisionEmail, buildStaffNotificationEmail } from "@/lib/email-template";
import { guard, overLimit, verifyContent } from "@/lib/request-guard";
import { alertStaff } from "@/lib/alert";

interface EmailPayload {
  state: BuilderState;
  content: {
    heading: string;
    style_name: string;
    vision: string;
    all_inclusive_paragraph: string;
  };
  // Signature the result route put on this exact copy and address.
  token?: string;
}

// Sending settings. Defaults keep today's behavior; once Haue Valley's domain
// is verified in Resend these can be changed in Vercel without a code change.
const FROM_ADDRESS = process.env.RESEND_FROM_EMAIL ?? "hello@hauevalleyweddings.com";
const STAFF_EMAIL  = process.env.STAFF_NOTIFY_EMAIL ?? "hauevalley@gmail.com";
// Where a couple's reply lands. Without this, replies go to the sending
// address, which may not be a mailbox anyone reads.
const REPLY_TO     = process.env.RESEND_REPLY_TO ?? STAFF_EMAIL;

const EMAIL_SHAPE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Every value the couple typed, and the copy itself, is escaped before it
// goes into HTML, so nothing posted to this route can add a link or markup.
function escapeAll<T>(value: T): T {
  if (typeof value === "string") return escapeHtml(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => escapeAll(v)) as unknown as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, escapeAll(v)])
    ) as T;
  }
  return value;
}

// Couple names go in the subject line and heading. A web address there would
// be turned into a link by most mail apps, so anything shaped like one is
// dropped, and the length is capped.
function cleanNames(names: string): string {
  return names
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\bwww\.\S+/gi, "")
    .replace(/\b[\w-]+\.(com|net|org|io|co|info|biz|xyz|ru|cn|top|link|click)\b\S*/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

export async function POST(req: NextRequest) {
  const refused = guard(req, "email", 5);
  if (refused) return refused;

  if (!process.env.RESEND_API_KEY) {
    return NextResponse.json({ ok: false, error: "Email not configured" });
  }

  try {
    const { state, content, token }: EmailPayload = await req.json();
    const to = state?.email?.trim() ?? "";

    if (!to || !EMAIL_SHAPE.test(to)) {
      return NextResponse.json({ ok: false, error: "No email address" });
    }

    // Only copy this site wrote, for this address, can be sent.
    if (!content || !verifyContent(to, content, token)) {
      return NextResponse.json({ ok: false, error: "Unverified content" }, { status: 403 });
    }

    // One vision email per address per hour on each server, so a refresh or
    // a double tap does not send the couple a second copy right away.
    if (overLimit(`email-to:${to.toLowerCase()}`, 1, 60 * 60 * 1000)) {
      return NextResponse.json({ ok: true, coupleEmailSent: true, staffEmailSent: true, duplicate: true });
    }

    const rawNames = cleanNames(content.heading.replace(", this is your Haue Valley wedding.", "")) || "Your wedding";
    const safeState   = escapeAll({ ...state, couple_names: rawNames });
    const safeContent = escapeAll({ ...content, heading: `${rawNames}, this is your Haue Valley wedding.` });

    const { Resend } = await import("resend");
    const resend = new Resend(process.env.RESEND_API_KEY);

    const isAllIn = state.all_inclusive_intent || state.priority === "all_inclusive";

    const [coupleResult, staffResult] = await Promise.allSettled([
      // Couple email: their personalized vision
      resend.emails.send({
        from: `Haue Valley Weddings <${FROM_ADDRESS}>`,
        to: [to],
        replyTo: REPLY_TO,
        subject: `${rawNames}, Your Haue Valley Vision`,
        html: buildVisionEmail(safeState, safeContent),
      }),

      // Staff notification: full submission details for Kristin's team
      resend.emails.send({
        from: `Haue Valley Vision Builder <${FROM_ADDRESS}>`,
        to: [STAFF_EMAIL],
        replyTo: to,
        subject: `${isAllIn ? "⭐ " : ""}New submission: ${rawNames}${state.wedding_date ? ` · ${String(state.wedding_date).slice(0, 40)}` : ""}`,
        html: buildStaffNotificationEmail(safeState, safeContent),
      }),
    ]);

    const coupleError = coupleResult.status === "rejected" ? coupleResult.reason : coupleResult.value.error;
    const staffError  = staffResult.status === "rejected"  ? staffResult.reason  : staffResult.value.error;

    if (coupleError) console.error("Couple email error:", coupleError);
    if (staffError)  console.error("Staff email error:",  staffError);
    if (coupleError || staffError) {
      alertStaff({
        title: "A Vision Builder email did not send",
        action: coupleError
          ? "The couple did not get their vision email. Their answers are in the Tours table; you can send them a note by hand."
          : "The staff copy of a new submission did not send. The couple's answers are in the Tours table.",
        details: {
          Couple: rawNames,
          Email: to,
          "Couple email": coupleError ? "not sent" : "sent",
          "Staff email": staffError ? "not sent" : "sent",
          Error: String((coupleError as { message?: string })?.message ?? (staffError as { message?: string })?.message ?? "").slice(0, 300),
        },
        key: to,
      });
    }

    return NextResponse.json({
      ok: !coupleError,
      coupleEmailSent: !coupleError,
      staffEmailSent:  !staffError,
    });
  } catch (err) {
    console.error("Email route error:", err);
    return NextResponse.json({ ok: false, error: "Email failed" }, { status: 500 });
  }
}
