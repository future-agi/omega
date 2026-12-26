/**
 * What the team board hears of the background tasks of a chat: that one begins, and how it ended. Their steps, questions
 * and tokens come from their own runs (`society/member-watch.ts`). Watching only: nothing here starts or stops a task.
 */
import {
  PLAN_RUN,
  type TeamWatch,
  type TeamWatchEvent,
  type WatchedHelper,
} from "../../society/member-watch.js";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { ChatTaskPlan } from "../task-tree-tool.js";

type Lane = Pick<
  ChatBackgroundTask,
  "id" | "target" | "task" | "status" | "startedAt" | "result" | "error" | "origin"
>;

/** Omega's own words around the job of a planned task (`Root task: ... Node look-1: ... Success criteria: ...`) are left out. */
function jobOf({ task, origin }: Pick<Lane, "task" | "origin">): string {
  if (origin === undefined) return task;
  const planned = /\nNode [^\n]*\n\n([\s\S]*?)(?:\n\n(?:Success criteria|Expected evidence):|$)/u
    .exec(task)?.[1]
    ?.trim();
  return planned === undefined || planned === "" ? origin.node.title : planned;
}

/** How many tasks of a plan somebody gets; what Omega does itself on the way is nobody's. */
export function tellPlan(tell: TeamWatch, plan: ChatTaskPlan): void {
  if (plan.mode !== "tree") return;
  const tasks = plan.nodes.filter(({ lane }) => lane !== "direct").length;
  tell({ kind: "tasks", at: Date.now(), runId: PLAN_RUN, tasks });
}

/** Whose run it is, for everything that happens in the run of a background task. */
export function laneHelper(task: Pick<Lane, "id" | "task" | "origin">): WatchedHelper {
  return { memberId: task.id, lane: task.id, task: jobOf(task) };
}

export class LaneReports {
  private readonly open = new Set<string>();

  /** `tasks` are all background tasks of the chat as they are now. */
  constructor(
    private readonly tell: TeamWatch,
    private readonly tasks: () => readonly Lane[],
  ) {}

  began(task: Lane, by: "you" | "omega"): void {
    this.open.add(task.id);
    const at = Date.parse(task.startedAt);
    this.say({
      kind: "lane",
      at: Number.isFinite(at) ? at : Date.now(),
      id: task.id,
      role: task.target,
      task: jobOf(task),
      by,
    });
  }

  /** Something has ended: whoever was told as begun and does not run any more has ended too, also when it has no event of its own. */
  settled(): void {
    for (const task of this.tasks()) {
      if (task.status === "running" || !this.open.delete(task.id)) continue;
      const how =
        task.status === "done" || task.status === "failed"
          ? task.status
          : /shutdown/u.test(task.error ?? "")
            ? "closed"
            : "stopped";
      this.say({
        kind: "lane-end",
        at: Date.now(),
        id: task.id,
        how,
        text: (how === "done" ? task.result : task.error) ?? "",
      });
    }
  }

  private say(event: TeamWatchEvent): void {
    try {
      this.tell(event);
    } catch {
      /* the screen misses it, the task goes on */
    }
  }
}
