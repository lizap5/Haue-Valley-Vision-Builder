import { NextRequest, NextResponse } from "next/server";
import { BuilderState } from "@/lib/builder-state";
import { ARCHES, AISLE_FLOWERS, CEREMONY_LOCATIONS, labelFor } from "@/lib/calculator-options";
import { guard } from "@/lib/request-guard";

export const maxDuration = 60;

// "See your day here", a test.
//
// Takes the real Haue Valley photo already chosen for the board's Ceremony
// tile and asks the image model to add the couple's arch flowers and aisle
// flowers to it, keeping the venue itself as it is. The board shows the
// result in that one tile, labeled as an illustration.
//
// Off on the live site. It runs only on test (preview) deployments, or where
// SEE_YOUR_DAY=1 is set in Vercel, so it can be judged before couples see it.

function enabled(): boolean {
  return process.env.SEE_YOUR_DAY === "1" || process.env.VERCEL_ENV === "preview" || process.env.NODE_ENV === "development";
}

// The base photo must be one of the library's own images.
function allowedPhotoHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host.endsWith(".airtableusercontent.com") ||
      host === "dl.airtable.com" ||
      host.endsWith(".googleusercontent.com") ||
      host === "drive.google.com"
    );
  } catch {
    return false;
  }
}

// The arch and aisle tiles ship with the site in public/images. They are read
// from disk rather than over the web, because test deployments sit behind
// Vercel's login and a request to the site's own address would be refused.
// next.config.mjs includes these folders in this route's bundle.
async function tileFile(publicPath: string, name: string) {
  const { readFile } = await import("fs/promises");
  const path = await import("path");
  const buf = await readFile(path.join(process.cwd(), "public", publicPath.replace(/^\/+/, "")));
  const { toFile } = await import("openai");
  return toFile(buf, name, { type: "image/jpeg" });
}

async function fileFrom(url: string, name: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${name}: ${res.status}`);
  const type = res.headers.get("content-type") ?? "image/jpeg";
  const { toFile } = await import("openai");
  return toFile(Buffer.from(await res.arrayBuffer()), name, { type: type.startsWith("image/") ? type : "image/jpeg" });
}

export async function POST(req: NextRequest) {
  if (!enabled()) return NextResponse.json({ ok: false, error: "Not enabled" }, { status: 404 });
  const refused = guard(req, "see-your-day", 4);
  if (refused) return refused;
  if (!process.env.OPENAI_API_KEY) return NextResponse.json({ ok: false, error: "Missing OpenAI key" });

  try {
    const { state, baseUrl }: { state: BuilderState; baseUrl: string } = await req.json();
    if (!baseUrl || !allowedPhotoHost(baseUrl)) {
      return NextResponse.json({ ok: false, error: "Base photo must come from the photo library" }, { status: 400 });
    }

    const arch = state.arch_selection && state.arch_selection !== "unsure"
      ? ARCHES.find((a) => a.value === state.arch_selection) : undefined;
    const aisle = state.aisle_flowers && state.aisle_flowers !== "unsure"
      ? AISLE_FLOWERS.find((a) => a.value === state.aisle_flowers) : undefined;
    if (!arch && !aisle) {
      return NextResponse.json({ ok: false, reason: "No arch or aisle flowers chosen" });
    }
    const site = labelFor(CEREMONY_LOCATIONS, state.ceremony_location) || "ceremony site";

    const images = [await fileFrom(baseUrl, "venue.jpg")];
    const refs: string[] = [];
    if (arch) {
      images.push(await tileFile(arch.image, "arch.jpg"));
      refs.push(`image ${images.length} shows the ceremony arch the couple chose (${arch.label}${arch.descriptor ? `: ${arch.descriptor}` : ""})`);
    }
    if (aisle) {
      images.push(await tileFile(aisle.image, "aisle.jpg"));
      refs.push(`image ${images.length} shows the aisle flowers the couple chose (${aisle.label})`);
    }

    const prompt = [
      `Image 1 is a real photograph of ${site} at Haue Valley, a wedding venue.`,
      `${refs.join("; ")}.`,
      "Edit image 1 so the ceremony is dressed with the couple's choices: put the chosen arch and its flowers at the front of the ceremony, and line the aisle with the chosen aisle flowers, matching their colors and style.",
      "Keep everything else in image 1 exactly as it is: the stone, trees, building, seating, lighting, season and camera angle. Do not move or restyle the venue.",
      "Photorealistic, natural light, no people, no text, no watermark.",
    ].join(" ");

    const { default: OpenAI } = await import("openai");
    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const result = await openai.images.edit({
      model: process.env.SEE_YOUR_DAY_MODEL ?? "gpt-image-2.5-sunburst",
      image: images,
      prompt,
      size: "1024x1024",
      quality: "medium",
    });

    const b64 = result.data?.[0]?.b64_json;
    const url = b64 ? `data:image/png;base64,${b64}` : result.data?.[0]?.url;
    if (!url) return NextResponse.json({ ok: false, error: "No image returned" }, { status: 502 });

    return NextResponse.json({ ok: true, url, site, arch: arch?.label ?? null, aisle: aisle?.label ?? null });
  } catch (err) {
    console.error("see-your-day error:", err);
    return NextResponse.json({ ok: false, error: String(err).slice(0, 300) }, { status: 500 });
  }
}
