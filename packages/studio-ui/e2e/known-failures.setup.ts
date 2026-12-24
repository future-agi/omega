import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, type RunnerTask } from "vitest";
import { leftOut } from "./known-failures.js";

const E2E = fileURLToPath(new URL(".", import.meta.url));

/** The describe titles and the test's own, joined as vitest's JSON report joins them. */
function fullName(task: RunnerTask): string {
  const names: string[] = [];
  for (let at: RunnerTask | undefined = task; at !== undefined; at = at.suite)
    names.unshift(at.name);
  return names.join(" ");
}

beforeEach(({ task, skip }) => {
  if (leftOut(path.relative(E2E, task.file.filepath), fullName(task))) skip();
});
