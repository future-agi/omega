import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import type { AgentSpec, JsonObject, ModelProvider, ModelResponse, ToolCall, ToolDefinition, ToolExecutionContext } from "./types.js";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { createBaselineBashTools, type BaselineBashToolOptions } from "./baseline-bash-tools.js";
import { createOmega } from "./framework.js";
import { InMemoryPermissionStore, PermissionController, ToolPermissionRequiredError } from "./permissions.js";
import type { ToolApprovalHandler } from "./runtime.js";
import { LocalSandbox } from "./sandbox.js";

/**
 * F-L02-04: `permissionController` grant-checks `shell` and `edit_file` the way it checks `file_write`, so the
 * check holds even when `approveTool` approves everything. A `shell` line that provably writes nothing needs no
 * grant in the default mode; every other line does. One case per property.
 */
const DRAFT = "draft v1\n";
const approveAll: ToolApprovalHandler = () => ({ approved: true, reason: "approves everything" });

let root: string;
let store: InMemoryPermissionStore;
let controller: PermissionController;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-bash-grant-"));
  writeFileSync(join(root, "report.md"), DRAFT);
  store = new InMemoryPermissionStore();
  controller = new PermissionController(store);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const report = (): string => readFileSync(join(root, "report.md"), "utf8");
const context = (): ToolExecutionContext =>
  ({ runId: "run-1", traceId: "trace-1", sessionId: "s-1", agent: { id: "a", name: "a", instructions: "x", model: "m", tools: [] }, sandbox: new LocalSandbox({ mode: "local", root }) }) as unknown as ToolExecutionContext;
const pendingTools = async (): Promise<string[]> => (await store.listRequests({ status: "pending" })).map((request) => String(request.toolName)).sort();

/** The baseline bash tools with their own approval policies (shell and edit_file: on-risk, risk high). */
function bashTools(options: BaselineBashToolOptions = {}): Map<string, ToolDefinition> {
  const tools = createBaselineBashTools({ permissionController: controller, ...options });
  return new Map(tools.map((tool) => [tool.name, tool]));
}
const run = (tool: ToolDefinition, input: JsonObject) => Promise.resolve(tool.execute(input, context()));

/** One scripted turn of tool calls through the real runtime, with the given approver. */
async function runTurn(tools: readonly ToolDefinition[], calls: ToolCall[], approveTool: ToolApprovalHandler) {
  let turn = 0;
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: calls } : { content: "done" };
    }
  };
  const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: provider.id, tools: tools.map((t) => t.name), sandbox: { mode: "local", root } };
  const app = createOmega({ providers: [provider], memory: new InMemoryMemoryStore(), tools: [...tools], agents: [agent], defaultAgent: "a", approveTool });
  return app.run("go");
}

describe("permissionController on the baseline bash tools", () => {
  it("an approve-all runtime: shell redirection and edit_file queue a grant request and change nothing, like file_write", async () => {
    const kit = createFullAccessAgentToolkit({ fullAccess: false, permissionController: controller, permissionEnforcement: { mode: "approval-required" } });
    const out = await runTurn(kit.registry.list(), [
      { id: "w", name: "file_write", arguments: { path: "report.md", content: "via file_write\n" } },
      { id: "s", name: "shell", arguments: { command: "printf 'via shell\\n' > report.md" } },
      { id: "e", name: "edit_file", arguments: { path: "report.md", oldString: "draft v1", newString: "via edit_file" } }
    ], approveAll);
    for (const result of out.toolResults) {
      expect(result.ok, result.name).toBe(false);
      expect(result.error, result.name).toMatch(/^Tool permission grant required; queued request perm_req_/);
    }
    expect(out.toolResults.map((result) => result.name).sort()).toEqual(["edit_file", "file_write", "shell"]);
    expect(report()).toBe(DRAFT);
    expect(await pendingTools()).toEqual(["edit_file", "file_write", "shell"]);
  });

  it("shell: a redirect into a file runs only after a reviewer grants that call", async () => {
    const shell = bashTools().get("shell")!;
    const input = { command: "printf 'via shell\\n' > report.md" };
    await expect(run(shell, input)).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(report()).toBe(DRAFT);
    const [request] = await store.listRequests({ status: "pending" });
    await controller.approve(request!.id, { reviewerId: "reviewer" });
    expect(await run(shell, input)).toMatchObject({ exitCode: 0 });
    expect(report()).toBe("via shell\n");
  });

  it("edit_file: the edit runs only after a reviewer grants that call", async () => {
    const edit = bashTools().get("edit_file")!;
    const input = { path: "report.md", oldString: "draft v1", newString: "via edit_file" };
    await expect(run(edit, input)).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(report()).toBe(DRAFT);
    const [request] = await store.listRequests({ status: "pending" });
    await controller.approve(request!.id, { reviewerId: "reviewer" });
    expect(await run(edit, input)).toMatchObject({ ok: true, replacements: 1 });
    expect(report()).toBe("via edit_file\n");
  });

  it("shell: a line that provably writes nothing runs with no grant and queues nothing", async () => {
    expect(await run(bashTools().get("shell")!, { command: "cat report.md" })).toMatchObject({ exitCode: 0, stdout: DRAFT });
    expect(await pendingTools()).toEqual([]);
  });

  it("shell: a line outside the provable grammar needs a grant even when no write target is visible", async () => {
    await expect(run(bashTools().get("shell")!, { command: "mkdir made" })).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(existsSync(join(root, "made"))).toBe(false);
    expect(await pendingTools()).toEqual(["shell"]);
  });

  it("shell: a line with an input redirect is checked (bash opens < /dev/tcp/<host>/<port> as a connection)", async () => {
    await expect(run(bashTools().get("shell")!, { command: "cat < report.md" })).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(await pendingTools()).toEqual(["shell"]);
  });

  it("shell: a backslash needs a grant except inside single quotes, where bash keeps it literal", async () => {
    const shell = bashTools().get("shell")!;
    expect(await run(shell, { command: "echo 'a\\b'" })).toMatchObject({ exitCode: 0 });
    expect(await pendingTools()).toEqual([]);
    await expect(run(shell, { command: 'echo "a\\b"' })).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(await pendingTools()).toEqual(["shell"]);
  });

  it("all-permissions mode checks every shell line, the write-free ones too", async () => {
    const shell = bashTools({ permissionEnforcement: { mode: "all-permissions" } }).get("shell")!;
    await expect(run(shell, { command: "cat report.md" })).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(await pendingTools()).toEqual(["shell"]);
  });

  it("full access: the default mode asks for nothing, as for file_write", async () => {
    const kit = createFullAccessAgentToolkit({ permissionController: controller });
    expect(await run(kit.registry.get("shell")!, { command: "printf 'via shell\\n' > report.md" })).toMatchObject({ exitCode: 0 });
    expect(await run(kit.registry.get("edit_file")!, { path: "report.md", oldString: "via shell", newString: "via edit_file" })).toMatchObject({ ok: true });
    expect(report()).toBe("via edit_file\n");
    expect(await pendingTools()).toEqual([]);
  });

  it("permissionEnforcement: false turns the check off", async () => {
    const shell = bashTools({ permissionEnforcement: false }).get("shell")!;
    expect(await run(shell, { command: "printf 'via shell\\n' > report.md" })).toMatchObject({ exitCode: 0 });
    expect(report()).toBe("via shell\n");
    expect(await pendingTools()).toEqual([]);
  });
});
