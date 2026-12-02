import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { TASK_LAYOUTS, type TaskLayout, type UserActor } from "@/lib/crm/types";

export function isTaskLayout(value: unknown): value is TaskLayout {
  return typeof value === "string" && (TASK_LAYOUTS as readonly string[]).includes(value);
}

export async function taskLayout(actor: UserActor): Promise<TaskLayout> {
  return withActor(actor, async (db) => {
    const result = await db.query<{ task_layout: string }>("select task_layout from crm.task_preferences where user_id = $1", [actor.userId]);
    const saved = result.rows[0]?.task_layout;
    return isTaskLayout(saved) ? saved : "list";
  });
}

export async function setTaskLayout(actor: UserActor, layout: unknown): Promise<TaskLayout> {
  if (!isTaskLayout(layout)) throw new CrmError("invalid_input", "Couldn't save. Try again.", 400, { field: "layout" });
  await withActor(actor, (db) =>
    db.query(
      `insert into crm.task_preferences (user_id, task_layout) values ($1, $2)
       on conflict (user_id) do update set task_layout = excluded.task_layout`,
      [actor.userId, layout],
    ),
  );
  return layout;
}
