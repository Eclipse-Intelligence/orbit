import { getUserActor } from "@/lib/auth/user";
import { bookingVisitorHash, isBookingViewBot, loadBookingPage, recordBookingPageView } from "@/lib/booking/pages";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  try {
    if (!isBookingViewBot(request.headers) && !(await getUserActor())) {
      const page = await loadBookingPage(slug);
      if (page) await recordBookingPageView(page.pageId, bookingVisitorHash(request.headers));
    }
  } catch (error) {
    console.error("Booking page view not recorded", error);
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
