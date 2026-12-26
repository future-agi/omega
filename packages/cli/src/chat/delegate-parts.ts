/** The parts that a model names in a call of `delegate_to_society`, as a person reads them: the call often has no other words. */
import { ownField } from "../own-fields.js";

export function partGoals(args: unknown): string[] {
  const parts = args !== null && typeof args === "object" ? ownField(args, "children") : undefined;
  return (Array.isArray(parts) ? parts : []).flatMap((part: unknown) => {
    const goal = part !== null && typeof part === "object" ? ownField(part, "goal") : undefined;
    return typeof goal === "string" && goal.trim() !== "" ? [goal.trim()] : [];
  });
}

/** How many of the parts stand one behind the other because each needs the one before it. */
export function longestWait(args: unknown): number {
  const parts = args !== null && typeof args === "object" ? ownField(args, "children") : undefined;
  const needs = new Map<unknown, readonly unknown[]>();
  for (const part of Array.isArray(parts) ? parts : []) {
    if (part === null || typeof part !== "object") continue;
    const before = ownField(part, "dependsOn");
    needs.set(ownField(part, "id"), Array.isArray(before) ? before : []);
  }
  // In rounds and not by going down: ten thousand parts in one line are deeper than the stack. A circle never comes to an end.
  const done = new Set<unknown>();
  let open = [...needs.keys()];
  let rounds = 0;
  while (open.length > 0) {
    const ready = open.filter((id) =>
      needs.get(id)!.every((one) => done.has(one) || !needs.has(one)),
    );
    if (ready.length === 0) break;
    for (const id of ready) done.add(id);
    open = open.filter((id) => !done.has(id));
    rounds += 1;
  }
  return rounds;
}
