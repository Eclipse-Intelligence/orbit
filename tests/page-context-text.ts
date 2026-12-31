import { pageContext as gatherPageContext } from "@/lib/assistant/page-context";

export async function pageContext(...args: Parameters<typeof gatherPageContext>) {
  return (await gatherPageContext(...args)).text;
}
