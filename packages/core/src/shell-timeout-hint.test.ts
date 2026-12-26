import { expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import type { ToolExecutionContext } from "./types.js";

const SERVER = " A server or a watcher never ends by itself: start it with background: true.";
const SLOW = " For slow builds/downloads/runs, re-run with a larger timeoutMs (e.g. 300000).";

it.each([
  [{ backgroundJobs: true }, 60_000, SERVER + SLOW],
  [{ backgroundJobs: true }, 600_000, SERVER], // no smaller limit than the one it had
  [{}, 60_000, SLOW], // no background jobs here
])("tells the model what to do after a limit: %j, %i ms", async (options, timeoutMs, advice) => {
  const sandbox = {
    mode: "local",
    run: async () => ({ exitCode: 1, stdout: "listening", stderr: "", timedOut: true, timeoutMs }),
  };
  const shell = createBaselineBashTools(options).find((tool) => tool.name === "shell");
  const context = { sandbox } as unknown as ToolExecutionContext;
  expect(await shell?.execute({ command: "npm run dev", timeoutMs }, context)).toMatchObject({
    timeoutHint: `Command timed out after ${timeoutMs}ms.${advice}`,
  });
});
