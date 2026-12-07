import { redirect } from "next/navigation";
import AiFieldsSettings from "@/components/ai-fields/ai-fields-settings";
import WebChecksSettings, { type RuleColumn } from "@/components/crm/web-checks-settings";
import { getUserActor } from "@/lib/auth/user";
import { conversationFieldsConfigured, conversationsWaiting } from "@/lib/ai-fields/conversations";
import { aiFieldStats, listAiFields, publicField, spendThisMonth } from "@/lib/ai-fields/fields";
import { listCompanyViews } from "@/lib/crm/company-views";
import { listTags } from "@/lib/crm/tags";
import { getEnrichmentSettings } from "@/lib/enrichment/settings";
import { listWebChecks, uncheckedCompanyCount, webChecksConfigured } from "@/lib/enrichment/web-checks";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export default async function AiFieldsSettingsPage() {
  const user = await getUserActor();
  if (!user) redirect("/login");
  const fields = [...(await listAiFields(user, "opportunity")), ...(await listAiFields(user))];
  const [waiting, stats, spend, views, checks, enrichment, tags, unchecked] = await Promise.all([
    conversationsWaiting(user),
    aiFieldStats(user, fields),
    spendThisMonth(user),
    listCompanyViews(user),
    listWebChecks(user),
    getEnrichmentSettings(user),
    listTags(user).catch(() => []),
    uncheckedCompanyCount(user),
  ]);
  const canAdmin = user.role === "owner" || user.role === "admin";
  const columns: Record<string, RuleColumn> = Object.fromEntries(
    checks
      .filter((check) => check.kind === "tag")
      .map((rule) => [
        rule.id,
        { tagged: tags.find((tag) => tag.name === rule.label)?.companies ?? 0, shown: fields.some((field) => field.webCheckId === rule.id) },
      ]),
  );
  return (
    <AiFieldsSettings fields={fields.map(publicField)} stats={stats} spend={spend.amount} views={views} configured={webChecksConfigured()} readable={conversationFieldsConfigured()} waiting={waiting} canAdmin={canAdmin} isOwner={user.role === "owner"}>
      <WebChecksSettings settings={enrichment} checks={checks} configured={webChecksConfigured()} canAdmin={canAdmin} isOwner={user.role === "owner"} unchecked={unchecked} columns={columns} />
    </AiFieldsSettings>
  );
}
