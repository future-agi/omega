import { ownField } from "../own-fields.js";

/** The tool call can succeed even when the runtime refuses to deliver its follow-up. */
export function releasedWorktreeContinuation(name: string, content: unknown): string | undefined {
  if (name !== "continue_background_task" || ownField(content, "ok") !== false || ownField(content, "reason") !== "worktree_released") {
    return undefined;
  }
  const id = ownField(content, "id");
  const lane = typeof id === "string" && /^bg-\d{1,15}$/.test(id) ? id : "the lane's";
  return `not delivered: ${lane} worktree was released (worktree_released). Next: /background coder <task>`;
}
