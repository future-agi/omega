// Showcase "An engineering team of agents": the members. An engineer gets the built-in file and
// shell tools, a sandboxed checkout of its own and an approval policy scoped to its subtask. The
// docs crew is an elastic society: one writer per helper, in parallel, and only the writers whose
// page failed the maintainers' docs check are sent again.
import {
  LocalSandbox,
  OmegaSpendBudgetExceededError,
  createFullAccessAgentToolkit,
  runAgent,
  runElasticSociety,
  type ModelProvider,
  type ToolApprovalHandler
} from "@omega/core";
import { checksFor, inScope, readScope, runCi, summarize } from "./ci.ts";
import { HELPERS, MAINTAINED } from "./repo.ts";
import type { Team } from "./team.ts";

const toolkit = createFullAccessAgentToolkit({
  fullAccess: false, // (1)
  enableForge: false,
  enableCompose: false,
  enableToolSearch: false,
  allowNetwork: false,
  loginShell: false
});
const tools = (...names: string[]) => toolkit.tools.filter((tool) => names.includes(tool.name));

export function workspaceSandbox(root: string) {
  return new LocalSandbox({
    mode: "local",
    root, // (2)
    inheritEnv: false,
    timeoutMs: 30_000,
    antiLeak: { readOnlyPaths: MAINTAINED } // (3)
  });
}

export function approvals(team: Team, name: string, scope: readonly string[]): ToolApprovalHandler {
  const ownChecks = checksFor(scope).map((check) => `node ${check}`);
  return (request) => {
    const target = String(request.arguments.path ?? request.arguments.command ?? "");
    const shell = request.toolName === "shell";
    if (shell ? ownChecks.includes(target) : inScope(target, scope)) { // (4)
      return { approved: true, reviewerId: "team-policy" };
    }
    const reason = shell
      ? `only ${ownChecks.join(", ")} may run; installing packages needs a maintainer`
      : `only ${scope.join(", ")} may change`;
    const text = `approval denied: ${request.toolName} "${target}"\n${reason}`;
    team.log({ node: name, kind: "approval", text });
    return { approved: false, reason, reviewerId: "team-policy" };
  };
}

export function engineer(goal: string, scope: readonly string[], model: ModelProvider) {
  return {
    name: "Engineer",
    instructions: [
      "You are an engineer on a team that builds one feature. Work only on your subtask.",
      `Your subtask: ${goal}`,
      `You may change only: ${scope.join(", ")}. The tests are the maintainers'.`,
      `Check your work with: ${checksFor(scope).map((check) => `node ${check}`).join(", ")}.`,
      "Read what you need, write the code with file_write, then answer in one sentence."
    ].join("\n"),
    model: model.id,
    tools: tools("file_read", "file_list", "file_write", "shell")
  };
}

export function docWriter(helper: string, model: ModelProvider) {
  const fn = HELPERS[helper];
  return {
    name: "Docs writer",
    instructions: `You write docs/${helper}.md for ${fn}(): one summary line, then a ` +
      `"## Example" section with a js block that calls ${fn}(). Use file_write.`,
    model: model.id,
    tools: tools("file_write")
  };
}

/** The docs crew: a writer per helper that still needs a page, until the docs check passes. */
export async function docsCrew(team: Team, workspace: string, model: ModelProvider, task: string) {
  let outOfBudget: Error | undefined;
  const crew = await runElasticSociety({
    decomposeParallel: async (feedback, round) => {
      const pages = Object.keys(HELPERS).filter((h) => !feedback || feedback.includes(`${h}.md`));
      team.log({ node: "docs", kind: "crew", text: `crew round ${round}: ${pages.join(", ")}` });
      const again = feedback === undefined ? "" : `\nThe docs check failed: ${feedback}`; // (1)
      return pages.map((page) => ({ id: page, subtask: `${task}${again}` }));
    },
    solveMember: async (unit) => {
      try {
        const run = await runAgent(docWriter(unit.id, model), unit.subtask, {
          providers: [model],
          sandboxFactory: () => workspaceSandbox(workspace),
          approveTool: approvals(team, "docs", [`docs/${unit.id}.md`]),
          maxTurns: 4,
          run: { signal: team.signal }
        });
        return String(run.content);
      } catch (error) {
        if (error instanceof OmegaSpendBudgetExceededError) outOfBudget = error;
        throw error;
      }
    },
    collaborate: async () => {}, // each writer owns one page, so there is nothing to merge
    verify: async () => { // (2)
      const ci = await runCi(team.base, { files: readScope(workspace, ["docs"]) }, ["docs"]);
      team.log({ node: "docs", kind: "crew", text: `crew check ${summarize(ci)}` });
      return { passed: ci.passed, reason: summarize(ci) };
    },
    maxMembers: Object.keys(HELPERS).length,
    signal: team.signal
  });
  if (outOfBudget !== undefined) throw outOfBudget;
  return crew;
}

export async function main() {
  return tools("file_read", "file_list", "file_write", "shell").map((tool) => tool.name);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
