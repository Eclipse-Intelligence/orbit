import { bookingIpKey, clientIp } from "@/lib/booking/book";
import { bookingVisitorHash, loadBookingPage, recordBookingPageView } from "@/lib/booking/pages";
import { query } from "@/lib/db/pool";
import { isLinkBot } from "@/lib/link-bots";

const VIEWS_PER_HOUR = 60;

export async function recordBookingVisit(slug: string, headerList: Headers) {
  if (isLinkBot(headerList)) return false;
  const limit = await query<{ allowed: boolean }>("select private.consume_rate_limit($1, $2, $3) as allowed", [
    `booking:views:${bookingIpKey(clientIp(headerList))}`,
    VIEWS_PER_HOUR,
    3600,
  ]);
  if (!limit.rows[0]?.allowed) return false;
  const page = await loadBookingPage(slug);
  if (!page) return false;
  await recordBookingPageView(page.pageId, bookingVisitorHash(headerList));
  return true;
}
