import { getUserActor } from "@/lib/auth/user";
import { recordBookingVisit } from "@/lib/booking/views";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  try {
    if (!(await getUserActor())) await recordBookingVisit(slug, request.headers);
  } catch (error) {
    console.error("Booking page view not recorded", error);
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
