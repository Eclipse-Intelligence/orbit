import { redirect } from "next/navigation";
import ActionsScreen from "@/components/crm/actions-screen";
import { getUserActor } from "@/lib/auth/user";
import { TASK_PARAM } from "@/lib/chat/discussions";
import { discussionCounts } from "@/lib/crm/chat";
import { getClickUpPicker } from "@/lib/crm/clickup";
import { listMembers } from "@/lib/crm/companies";
import { countTaskViews, getDueActions } from "@/lib/crm/relationships";
import { DEFAULT_TASK_VIEW, TASKS_PATH, taskViewFromParam } from "@/lib/crm/task-views";
import { isUuid } from "@/lib/crm/mutate";
import { taskDoneNotes } from "@/lib/crm/task-done";
import { getTask, listTaskParticipants } from "@/lib/crm/tasks";
import { actorForTask } from "@/lib/crm/workspaces";
import { taskBoard } from "@/lib/crm/task-board";
import { taskRunBadges } from "@/lib/assistant/task-run";
import { isTaskLayout, taskLayout } from "@/lib/crm/task-layout";

export const dynamic = "force-dynamic";

function requestTime() {
  return Date.now();
}

export default async function TasksPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getUserActor();
  if (!user) redirect("/login");
  const resolved = await searchParams;
  const asked =
    taskViewFromParam(typeof resolved.view === "string" ? resolved.view : null) ?? DEFAULT_TASK_VIEW;
  const members = await listMembers(user);
  const team = members.length > 1;
  const who = team && resolved.who === "tagged" ? "tagged" : "mine";
  const scope = { mine: who === "mine", tagged: who === "tagged" };
  const view = scope.tagged && asked === "none" ? DEFAULT_TASK_VIEW : asked;
  const layout = isTaskLayout(resolved.layout) ? resolved.layout : await taskLayout(user);
  const onBoard = layout === "board";
  const [due, counts, clickup, board] = await Promise.all([
    onBoard ? Promise.resolve({ tasks: [], companies: [], total: 0 }) : getDueActions(user, view, scope),
    countTaskViews(user, scope),
    getClickUpPicker(user),
    onBoard ? taskBoard(user, scope) : Promise.resolve(null),
  ]);
  const listed = board ? board.tasks : due.tasks;
  const askedTask = resolved[TASK_PARAM];
  const wanted = typeof askedTask === "string" && isUuid(askedTask) ? askedTask.toLowerCase() : null;
  const openTask = wanted && !listed.some((task) => task.id === wanted) ? await actorForTask(user, wanted).then((home) => getTask(home, wanted)).catch(() => null) : null;
  const elsewhere = openTask && openTask.workspaceId !== user.workspaceId ? openTask : null;
  const original = new URLSearchParams();
  for (const [key, value] of Object.entries(resolved)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) original.append(key, item);
  }
  const switchTo = elsewhere ? `/open?workspace=${elsewhere.workspaceId}&to=${encodeURIComponent(`${TASKS_PATH}?${original.toString()}`)}` : null;
  const ids = [...listed.map((task) => task.id), ...(openTask ? [openTask.id] : [])];
  const [tagged, taggedCount, discussions, doneNotes, agentRuns] = await Promise.all([
    team ? listTaskParticipants(user, ids) : Promise.resolve({}),
    !team ? Promise.resolve(0) : scope.tagged ? Promise.resolve(counts.all) : countTaskViews(user, { tagged: true }).then((views) => views.all),
    discussionCounts(user, "task", ids),
    taskDoneNotes(user, ids),
    taskRunBadges(user, ids).catch(() => ({})),
  ]);

  return (
    <ActionsScreen
      viewer={{
        id: user.userId,
        name: user.fullName || user.email,
        email: user.email,
        role: user.role,
        workspaceName: user.workspaceName,
      }}
      view={view}
      counts={counts}
      tasks={listed}
      layout={layout}
      board={board ? { companyTags: board.companyTags, more: board.more } : null}
      companies={due.companies}
      clickup={clickup}
      now={requestTime()}
      who={who}
      members={team ? members.map((member) => ({ id: member.id, name: member.name })) : []}
      tagged={tagged}
      taggedCount={taggedCount}
      discussions={discussions}
      looksDone={doneNotes.offers}
      closedAfter={doneNotes.closedAfter}
      openTask={elsewhere ? null : openTask}
      switchTo={switchTo}
      total={due.total}
      agentRuns={agentRuns}
    />
  );
}
