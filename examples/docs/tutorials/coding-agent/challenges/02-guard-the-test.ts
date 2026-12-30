// Challenge 2 of the coding-agent tutorial: suppose the approval policy lets the agent edit any
// file. A second check, that test.mjs is byte for byte what it was, keeps a weakened test from
// counting as a fix. The fix reaches the project only when both checks pass.
import { createHash } from "node:crypto";
import { cpSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessHandle, ToolApprovalHandler } from "@future-agi/omega-core";
import { codingApp, TASK } from "../01-sandbox.ts";
import { startHarness } from "../03-governed.ts";
import { createProject, tempDir } from "../project.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** An approval policy that lets the agent edit anything and run only the test: too loose. */
export const looseApprover: ToolApprovalHandler = (request) =>
  request.toolName === "shell" && request.arguments.command !== "node test.mjs"
    ? { approved: false, reason: "only `node test.mjs` may run", reviewerId: "loose-policy" }
    : { approved: true, reviewerId: "loose-policy" };

export function defineGuardedCoder(harness: HarnessHandle, project: string, model: string) {
  const testHash = sha256(readFileSync(join(project, "test.mjs"), "utf8"));
  const unchanged = [
    'const text = require("fs").readFileSync("test.mjs", "utf8");',
    'const hash = require("crypto").createHash("sha256").update(text).digest("hex");',
    `process.exit(hash === ${JSON.stringify(testHash)} ? 0 : 1);`
  ].join("\n");
  return harness.defineAgentProcess({
    name: "guarded-coder",
    duty: "make node test.mjs pass without changing the test",
    main: async (ctx) => {
      const workspace = ctx.workspace.rootDir;
      cpSync(project, workspace, { recursive: true });
      await codingApp(workspace, model, looseApprover).run(TASK);
      const passes = await ctx.verify([process.execPath, "test.mjs"]);
      const testKept = await ctx.verify([process.execPath, "-e", unchanged]);
      const fixed = passes.status === "passed" && testKept.status === "passed";
      if (fixed) cpSync(join(workspace, "src"), join(project, "src"), { recursive: true });
      return { passes: passes.status, testKept: testKept.status, applied: fixed };
    }
  });
}

export async function main(model = "openai:gpt-6-luna", home = tempDir("omega-coder-")) {
  const project = await createProject(join(home, "project"));
  const harness = await startHarness(home);
  try {
    const run = await defineGuardedCoder(harness, project, model).start();
    console.log(`test passes: ${run.value?.passes}; test unchanged: ${run.value?.testKept}`);
    console.log(`fix applied: ${run.value?.applied}`);
    return { run, project };
  } finally {
    await harness.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
