import { withActor } from "@/lib/crm/context";
import { assertScope } from "@/lib/crm/scopes";
import { listTaskColumnsInDb } from "@/lib/crm/task-columns";
import { sortByDue } from "@/lib/crm/task-status";
import { listTasks } from "@/lib/crm/tasks";
import type { Actor, Task, TaskBoardColumn } from "@/lib/crm/types";

export const BOARD_OPEN_LIMIT = 500;
export const BOARD_DONE_LIMIT = 200;

export type TaskBoardData = {
  tasks: Task[];
  columns: TaskBoardColumn[];
  companyTags: Record<string, string[]>;
  more: { open: boolean; done: boolean };
};

export async function taskBoard(actor: Actor, scope: { mine?: boolean; tagged?: boolean }): Promise<TaskBoardData> {
  assertScope(actor.scopes, "crm:read");
  const open = await listTasks(actor, { view: "all", mine: scope.mine, tagged: scope.tagged, limit: BOARD_OPEN_LIMIT }, { maxLimit: BOARD_OPEN_LIMIT });
  const done = await listTasks(actor, { view: "completed", mine: scope.mine, tagged: scope.tagged, limit: BOARD_DONE_LIMIT }, { maxLimit: BOARD_DONE_LIMIT });
  const tasks = sortByDue([...open.data, ...done.data]);
  const companyIds = [...new Set(tasks.flatMap((task) => (task.companyId ? [task.companyId] : [])))];
  const companyTags: Record<string, string[]> = {};
  const columns = await withActor(actor, async (db) => {
    if (companyIds.length > 0) {
      const result = await db.query<{ id: string; tags: string[] | null }>(
        "select id, tags from crm.companies where workspace_id = $1 and id = any($2::uuid[])",
        [actor.workspaceId, companyIds],
      );
      for (const row of result.rows) if (row.tags?.length) companyTags[row.id] = row.tags;
    }
    return listTaskColumnsInDb(db, actor.workspaceId);
  });
  return { tasks, columns, companyTags, more: { open: open.total > open.data.length, done: done.total > done.data.length } };
}
