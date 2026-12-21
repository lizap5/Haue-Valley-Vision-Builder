import { NextResponse } from "next/server";
import { getCurrentTour } from "@/lib/current-tour";


// Window: activate display 15 minutes before tour, keep active for 90 minutes after start
export interface DisplayStatus {
  active: boolean;
  tourId?: string;
  coupleNames?: string;
  tourDate?: string;
  minutesUntilTour?: number;
}

export async function GET() {
  try {
    const now = new Date();
    const record = await getCurrentTour(now);

    if (!record) {
      return NextResponse.json({ active: false });
    }

    const tourISO      = record.fields["Tour ISO DateTime"] as string;
    const coupleNames  = record.fields["Couple Names"]      as string;
    const tourDate     = record.fields["Tour Date"]         as string;
    const tourTime     = tourISO ? new Date(tourISO) : null;
    const minutesUntilTour = tourTime
      ? Math.round((tourTime.getTime() - now.getTime()) / 60000)
      : 0;

    const status: DisplayStatus = {
      active: true,
      tourId: record.id,
      coupleNames,
      tourDate,
      minutesUntilTour,
    };

    return NextResponse.json(status);
  } catch (err) {
    console.error("Display status error:", err);
    return NextResponse.json({ active: false });
  }
}
