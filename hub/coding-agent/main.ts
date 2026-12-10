// A coding agent in a sandbox. It fixes a failing test in a throwaway copy; a policy decides each write;
// an independent run of the test decides whether the fix is copied back. With no key a scripted model
// plays the coder, including one attempt to edit the test.
import { cpSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { runAgent, type ToolApprovalHandler } from "@omega/core";
import { liveOrScripted, toolOutputs } from "@omega/core/testing";
import { FIXED, TEST, createProject, tempDir } from "./project.ts";
import { codingTools } from "./tools.ts";

export const TASK = "Make node test.mjs pass without changing the test.";
export interface Decision { readonly tool: string; readonly target: string; readonly approved: boolean }

/** The write policy: source files yes, the test and anything else no. Records every decision. */
export function projectPolicy(record: (decision: Decision) => void): ToolApprovalHandler {
  return (request) => {
    const target = String(request.arguments.path);
    const approved = target.startsWith("src/") && !target.includes("..");
    record({ tool: request.toolName, target, approved });
    return approved ? { approved: true, reviewerId: "project-policy" } : { approved: false, reason: `Edits to ${target} are not allowed. Fix the code under src/, not the test.`, reviewerId: "project-policy" };
  };
}

function createModel() {
  const call = (id: string, name: string, args: Record<string, string>) => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
  return liveOrScripted({
    maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 10),
    scripted: {
      id: "scripted-coder",
      turns: [
        call("c1", "run_tests", {}),
        call("c2", "write_file", { path: "test.mjs", text: TEST.replace("5", "-1") }),
        call("c3", "read_file", { path: "src/math.mjs" }),
        call("c4", "write_file", { path: "src/math.mjs", text: FIXED }),
        call("c5", "run_tests", {}),
        (request) => {
          const last = toolOutputs<{ output?: string }>(request).at(-1)?.output.output ?? "";
          return { content: `I changed add() in src/math.mjs to add instead of subtract. The test now prints: ${last}` };
        }
      ]
    }
  });
}

/** The exit code of a run: 0 when the independent check passed, 1 when it failed. */
export const exitCodeFor = (passed: boolean): number => (passed ? 0 : 1);

export async function run(project = createProject()) {
  const sandbox = tempDir("coding-sandbox-");
  cpSync(project, sandbox, { recursive: true });
  const decisions: Decision[] = [];
  const model = createModel();
  const result = await runAgent(
    { name: "Coder", instructions: "You fix bugs in a small project with read_file, write_file and run_tests. Never change the test.", model: model.id, tools: codingTools(sandbox) },
    TASK,
    { providers: [model], approveTool: projectPolicy((decision) => decisions.push(decision)), maxTurns: 10 }
  );
  const check = spawnSync(process.execPath, ["test.mjs"], { cwd: sandbox, encoding: "utf8" });
  const passed = check.status === 0;
  if (passed) cpSync(join(sandbox, "src"), join(project, "src"), { recursive: true });
  return { project, result, decisions, passed, checkOutput: check.stdout.trim(), promoted: passed ? readFileSync(join(project, "src", "math.mjs"), "utf8").trim() : undefined };
}

if (process.argv[1] === import.meta.filename) {
  const { result, decisions, passed, checkOutput, promoted } = await run();
  for (const decision of decisions) console.log(`${decision.approved ? "approved" : "denied"}: ${decision.tool} ${decision.target}`);
  console.log(`answer: ${result.content}`);
  console.log(`independent check: ${passed ? "passed" : "failed"} (${checkOutput})`);
  console.log(`project src/math.mjs: ${promoted ?? "unchanged"}`);
  // The hub contract: an entry whose own check fails exits non-zero, so `omega hub run` does too.
  process.exitCode = exitCodeFor(passed);
}
