import type { SandboxCommandInspection } from "@omega/core";

/** What the sandbox says of a line that goes past a limit of its check, and nothing else is wrong with. */
const LIMITS: readonly string[] = [
  "more folders than the guard follows in one line",
  "more paths than the guard reads for one line",
  "more values of a loop or a variable than are checked",
];

/** For a refusal where nobody can be asked: the limit a line goes past, and how to write the line so that it runs. */
export function splitAdvice(inspection: SandboxCommandInspection | undefined): string {
  const reasons = inspection?.unresolved.map(({ detail }) => detail) ?? [];
  const limit = reasons[0];
  if (limit === undefined || !reasons.every((reason) => LIMITS.includes(reason))) return "";
  return ` The reason is a limit: ${limit}. In a script, split the line into several commands, each for a part of the folders or files, or put each folder change in brackets: (cd folder && command). An approval rule does not cover such a line.`;
}
