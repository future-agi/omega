/**
 * member-copy-tools.test: a society member that works in its own copy gets the session's file and shell tools, rooted
 * in that copy and nowhere else; any other member keeps exactly the read-only tools. A real OmegaRuntime, a real
 * LocalSandbox with the chat's sandbox policy, a scripted model that issues one tool call. No network.
 */
import { mkdirSync, mkdtempSync, existsSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelRequest,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition,
  type ToolResult,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { chatTools } from "../chat/agent-runtime.js";
import { chatSandboxPolicy } from "../chat/sandbox-policy.js";
import { READ_ONLY_TEAM_FLOOR_REASON, readOnlyTeamFloorHolds, requestsWorkspaceChange } from "./read-only-team-floor.js";
import { societyFanOutPlan } from "./engagement-gate.js";
import {
  createToolCapableSocietyMemberRunner,
  memberSafeTools,
  SOCIETY_MEMBER_COPY_TOOL_NAMES,
  type FixedSocietyMemberRunnerInput,
} from "./tool-member-runner.js";

const MODEL_ID = "member-copy-tools-model";
const BASE_AGENT: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "base", model: MODEL_ID, tools: [] };

let temps: string[] = [];
let workspace = "";
let outside = "";
let copy = "";

function makeTemp(label: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), `member-copy-tools-${label}-`)));
  temps.push(dir);
  return dir;
}

beforeEach(() => {
  temps = [];
  workspace = makeTemp("ws");
  outside = makeTemp("outside");
  copy = path.join(workspace, ".omega", "society-copies", "r1", "members", "copy-a");
  mkdirSync(copy, { recursive: true });
  writeFileSync(path.join(copy, "seed.txt"), "seed\n");
});

afterEach(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function memberInput(workDirectory?: string): FixedSocietyMemberRunnerInput {
  return {
    subtaskId: "st1",
    objective: "do the work",
    assignee: "member-a",
    societyId: "soc1",
    meshInbox: "",
    context: {
      askMemberUnavailable: "askMember is off",
      subtask: { id: "st1", role: "implement", successCriterion: "done", dependsOn: [] },
      dependencyContext: "",
      recalledMemory: "",
      adoptedCapabilities: "",
      ...(workDirectory !== undefined ? { workDirectory } : {}),
    } as FixedSocietyMemberRunnerInput["context"],
  };
}

interface Harness {
  readonly requests: ModelRequest[];
  readonly approvals: ToolApprovalRequest[];
  readonly results: ToolResult[];
  readonly tools: ToolDefinition[];
  readonly specs: AgentSpec[];
  run(workDirectory: string | undefined, options?: { readonly memberCopies?: boolean }): Promise<string>;
}

/** A real member runtime whose model issues `call` once (when given) and then answers "finished". */
function harness(call: Omit<ToolCall, "id"> | undefined, decide: (request: ToolApprovalRequest) => ToolApprovalDecision = () => ({ approved: true })): Harness {
  const requests: ModelRequest[] = [];
  const approvals: ToolApprovalRequest[] = [];
  const results: ToolResult[] = [];
  const specs: AgentSpec[] = [];
  const model = functionModel({
    id: MODEL_ID,
    respond: async (req) => {
      requests.push(req);
      const answered = req.messages.some((message) => message.role === "tool");
      if (call !== undefined && !answered) return { content: "", toolCalls: [{ id: "call-1", ...call }] };
      return "finished";
    },
  });
  const tools = chatTools(model).filter((tool) => SOCIETY_MEMBER_COPY_TOOL_NAMES.includes(tool.name));
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: registry,
    sandboxFactory: () => new LocalSandbox(chatSandboxPolicy(workspace)),
    approveTool: async (request): Promise<ToolApprovalDecision> => {
      approvals.push(request);
      return decide(request);
    },
  });
  const spy = {
    tools: runtime.tools,
    run: (agent: AgentSpec, input: Parameters<OmegaRuntime["run"]>[1], options?: Parameters<OmegaRuntime["run"]>[2]) => {
      specs.push(agent);
      return runtime.run(agent, input, options);
    },
  };
  return {
    requests,
    approvals,
    results,
    tools,
    specs,
    async run(workDirectory, options = { memberCopies: true }) {
      const runner = createToolCapableSocietyMemberRunner({
        runtime: spy,
        baseAgent: BASE_AGENT,
        tools,
        sessionId: "s1",
        workspaceId: "w1",
        onToolResult: (event) => { results.push(event.result); },
        ...(options.memberCopies === true
          ? { memberCopies: { workspaceRoot: workspace, tools, sandboxFor: (root: string) => new LocalSandbox(chatSandboxPolicy(root)) } }
          : {}),
      });
      return runner(memberInput(workDirectory));
    },
  };
}

function expectRefused(h: Harness): void {
  expect(h.results).toHaveLength(1);
  expect(h.results[0]!.ok).toBe(false);
  expect(`${h.results[0]!.error ?? ""} ${JSON.stringify(h.results[0]!.content)}`).toMatch(/outside|escape|refus|denied|not allowed|resolve|root/iu);
}

describe("a society member working in its own copy: file tools are confined to the copy", () => {
  it("a copy member's write to ../x is refused and nothing is written outside its copy", async () => {
    const h = harness({ name: "file_write", arguments: { path: "../x", content: "escaped" } });
    await h.run(copy);
    expectRefused(h);
    expect(existsSync(path.join(path.dirname(copy), "x"))).toBe(false);
    expect(existsSync(path.join(workspace, "x"))).toBe(false);
  });

  it("a copy member's write to an absolute path outside its copy is refused", async () => {
    const target = path.join(outside, "abs.txt");
    const h = harness({ name: "file_write", arguments: { path: target, content: "escaped" } });
    await h.run(copy);
    expectRefused(h);
    expect(existsSync(target)).toBe(false);
  });

  it("a copy member's write through a symlink that points outside its copy is refused", async () => {
    symlinkSync(outside, path.join(copy, "out"));
    const h = harness({ name: "file_write", arguments: { path: "out/f.txt", content: "escaped" } });
    await h.run(copy);
    expectRefused(h);
    expect(existsSync(path.join(outside, "f.txt"))).toBe(false);
  });

  it("a copy member's write through a symlinked parent directory that points outside its copy is refused", async () => {
    mkdirSync(path.join(copy, "sub"));
    symlinkSync(outside, path.join(copy, "sub", "link"));
    const h = harness({ name: "file_write", arguments: { path: "sub/link/deep/f.txt", content: "escaped" } });
    await h.run(copy);
    expectRefused(h);
    expect(existsSync(path.join(outside, "deep"))).toBe(false);
    expect(existsSync(path.join(outside, "f.txt"))).toBe(false);
  });

  it("a copy member's write lands in its copy, not in the user's tree", async () => {
    const h = harness({ name: "file_write", arguments: { path: "made.txt", content: "hello\n" } });
    const text = await h.run(copy);
    expect(text).toBe("finished");
    expect(h.results).toHaveLength(1);
    expect(h.results[0]!.ok).toBe(true);
    expect(readFileSync(path.join(copy, "made.txt"), "utf8")).toBe("hello\n");
    expect(existsSync(path.join(workspace, "made.txt"))).toBe(false);
    expect(h.approvals.map((request) => request.toolName)).toContain("file_write");
  });
});

describe("a society member working in its own copy: the shell runs in the copy under the session's approval", () => {
  it("a copy member's shell command raises the session's approval card and runs with cwd = its copy", async () => {
    const h = harness({ name: "shell", arguments: { command: "pwd" } });
    await h.run(copy);
    expect(h.approvals.map((request) => request.toolName)).toContain("shell");
    expect(h.results).toHaveLength(1);
    if (h.results[0]!.ok) {
      expect(JSON.stringify(h.results[0]!.content)).toContain(realpathSync(copy));
    } else {
      // Shell confinement can be unavailable on a host; the approval card above is then the checked part.
      expect(h.results[0]!.error ?? "").not.toBe("");
    }
  });

  it("a declined shell card runs nothing", async () => {
    const marker = path.join(copy, "marker.txt");
    const h = harness({ name: "shell", arguments: { command: "touch marker.txt" } }, () => ({ approved: false, reason: "declined" }));
    await h.run(copy);
    expect(h.approvals.map((request) => request.toolName)).toContain("shell");
    expect(h.results).toHaveLength(1);
    expect(h.results[0]!.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(workspace, "marker.txt"))).toBe(false);
  });
});

describe("a society member without a copy keeps exactly the read-only tools", () => {
  const cases: ReadonlyArray<readonly [string, (h: Harness) => Promise<string>]> = [
    ["without memberCopies", (h) => h.run(copy, { memberCopies: false })],
    ["with memberCopies but no work directory", (h) => h.run(undefined)],
    ["with memberCopies and a work directory outside .omega/society-copies", (h) => h.run(workspace)],
  ];
  for (const [label, go] of cases) {
    it(`without memberCopies the member gets exactly memberSafeTools (${label})`, async () => {
      const h = harness({ name: "file_write", arguments: { path: "made.txt", content: "nope" } });
      await go(h);
      const safe = memberSafeTools(h.tools).map((tool) => tool.name);
      expect(safe.length).toBeGreaterThan(0);
      expect(h.specs).toHaveLength(1);
      const allowed = new Set([...safe, "ask_member"]);
      expect((h.specs[0]!.tools ?? []).every((name) => allowed.has(name))).toBe(true);
      expect([...(h.specs[0]!.tools ?? [])].sort()).toEqual([...safe].sort());
      for (const name of ["file_write", "shell", "edit_file", "file_delete", "file_move", "terminal_exec"]) {
        expect(h.specs[0]!.tools).not.toContain(name);
        expect(h.requests[0]!.tools.map((tool) => tool.name)).not.toContain(name);
      }
      // The write call the model made is not executable.
      expect(h.results.every((result) => !result.ok)).toBe(true);
      expect(existsSync(path.join(copy, "made.txt"))).toBe(false);
      expect(existsSync(path.join(workspace, "made.txt"))).toBe(false);
      expect(h.approvals.map((request) => request.toolName)).not.toContain("file_write");
    });
  }
});

describe("the read-only team floor", () => {
  const TEXT = "use the team to fix the login bug and run the tests";

  it("with memberCopies off the read-only floor still refuses edit work, exactly as today", () => {
    for (const signals of [{ text: TEXT, operatorRequested: true }, { text: TEXT, operatorRequested: true, memberCopies: false }]) {
      const plan = societyFanOutPlan(signals);
      expect(plan.readOnlyFloored).toBe(true);
      expect(plan.engage).toBe(false);
      expect(plan.reason).toBe(READ_ONLY_TEAM_FLOOR_REASON);
    }
    expect(societyFanOutPlan({ text: TEXT, operatorRequested: true, memberCopies: true }).readOnlyFloored).not.toBe(true);
  });

  it("readOnlyTeamFloorHolds without options is exactly requestsWorkspaceChange", () => {
    const texts = [
      TEXT,
      "fix the login bug",
      "run the tests",
      "explain how the router works",
      "write a new file called notes.md",
      "delete the old build directory",
      "summarize the open issues",
      "refactor the parser and commit it",
      "what does this function return?",
      "install the dependencies with pnpm and start the server",
    ];
    for (const text of texts) {
      expect(readOnlyTeamFloorHolds(text)).toBe(requestsWorkspaceChange(text));
      expect(readOnlyTeamFloorHolds(text, { memberCopies: false })).toBe(requestsWorkspaceChange(text));
      expect(readOnlyTeamFloorHolds(text, { memberCopies: true })).toBe(false);
    }
  });
});
