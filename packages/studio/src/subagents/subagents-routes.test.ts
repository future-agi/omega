// A run's subagents through the real /studio/v1 routes, in process: a workflow whose tool step starts subagent
// sessions on a supervisor that records into the app's trace sink. Two children finish, one of them has its own child
// (a grandchild, named by its parent session), and a fourth spawn is refused by the concurrency cap. The trace tree's
// `subagents` is that tree, with the refusal's code and message, and nothing of the commands, arguments or env.
// A run that started no subagents has an empty list. Deterministic: the children are short local node processes.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOmega, createShellSubagentProfile, defineWorkflow, InMemoryTraceSink, inputStep, LocalSandbox, outputStep, SubagentSupervisor, tool, toolStep,
  type TraceEvent
} from "@omega/core";
import {
  STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, withStudioToken,
  type StudioRunView, type StudioSubagent, type StudioTraceTree
} from "@omega/studio-protocol";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioSubagentEventOf } from "./subagent-tap.js";

const TOKEN = "studio_unit_test_token_subagent_tree_000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const CONCURRENCY = "Subagent not started: 3 subagents are already running for this run, the limit is 3. Wait for one to finish, or set maxConcurrent higher.";
const SECRET_ENV = "subagent-env-value-not-shown";

const sleeper = (id: string, name: string, ms: number) => createShellSubagentProfile({
  id, name, command: process.execPath, args: ["-e", `setTimeout(() => {}, ${ms})`], env: { WALK_SECRET: SECRET_ENV }
});

const trace = new InMemoryTraceSink();
const spawnTeam = tool({
  name: "spawn_team",
  description: "Starts two subagents, a grandchild under the second, and one spawn past the concurrency cap.",
  inputSchema: {},
  execute: async (_input: Record<string, unknown>, context) => {
    const supervisor = new SubagentSupervisor({ maxConcurrent: 3, maxDepth: 3 });
    try {
      const sandbox = new LocalSandbox(process.cwd());
      const parent = { traceId: context.traceId, runId: context.runId };
      const a = await supervisor.start({ task: "Read the refund numbers", profile: sleeper("numbers", "Numbers", 400), sandbox, trace, parent });
      const b = await supervisor.start({ task: "Read the refund policy", profile: sleeper("policy", "Policy", 400), sandbox, trace, parent });
      const g = await supervisor.start({
        task: "Check one clause", profile: sleeper("clause", "Clause", 150), sandbox, trace, parent: { ...parent, subagentSessionId: b.id }
      });
      const refused = await supervisor.start({ task: "One more reader", profile: sleeper("extra", "Extra", 10), sandbox, trace, parent });
      for (const session of [a, b, g]) await supervisor.wait(session.id);
      return { started: [a.id, b.id, g.id], refused: refused.id };
    } finally {
      supervisor.dispose();
    }
  }
});

const team = defineWorkflow({ id: "subagent-team", name: "Subagent team", steps: [inputStep("input"), toolStep("spawn", spawnTeam), outputStep("done")] });
const plain = defineWorkflow({ id: "plain", name: "Plain", steps: [inputStep("input"), outputStep("done")] });

let server: StudioServerHandle;
let devStore: StudioDevStore;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-studio-subagents-"));
  const app = createOmega({ tools: [spawnTeam], trace });
  const plainApp = createOmega({ trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "subagents-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [
      {
        id: "subagent-team", kind: "workflow", label: "Subagent team", source: { module: "./entries/subagent-team.ts", export: "team" },
        body: loadWorkflowEntry(team, { module: { app }, where: "./entries/subagent-team.ts#team" })
      },
      {
        id: "plain", kind: "workflow", label: "Plain", source: { module: "./entries/plain.ts", export: "plain" },
        body: loadWorkflowEntry(plain, { module: { app: plainApp }, where: "./entries/plain.ts#plain" })
      }
    ]
  };
  devStore = await StudioDevStore.open({ location: path.join(dir, "studio", "studio.sqlite") });
  server = await startStudioServer({ token: TOKEN, project, devStore });
}, 60_000);

afterAll(async () => {
  await server?.close();
  devStore?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function get<T>(route: string): Promise<{ status: number; body: T }> {
  const response = await fetch(server.url + route);
  return { status: response.status, body: await response.json() as T };
}
async function post<T>(route: string, body: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(server.url + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T };
}
const flat = (nodes: readonly StudioSubagent[], depth = 0): Array<{ readonly depth: number; readonly node: StudioSubagent }> =>
  nodes.flatMap((node) => [{ depth, node }, ...flat(node.children, depth + 1)]);

describe("a run's subagents on the trace tree route", () => {
  let tree: StudioTraceTree;
  beforeAll(async () => {
    const started = await post<StudioRunView>("/studio/v1/runs", { entry: "subagent-team", input: {} });
    expect(started.status, JSON.stringify(started.body).slice(0, 400)).toBe(200);
    expect(started.body.status, JSON.stringify(started.body).slice(0, 600)).toBe("succeeded");
    const read = await get<StudioTraceTree>(`/studio/v1/runs/${started.body.id}/trace-tree`);
    expect(read.status).toBe(200);
    tree = read.body;
  }, 60_000);

  it("returns two finished children, a nested grandchild and a refused spawn with its message", () => {
    const rows = flat(tree.subagents ?? []);
    expect(rows.map(({ depth, node }) => [depth, node.profileName, node.status])).toEqual([
      [0, "Numbers", "finished"],
      [0, "Policy", "finished"],
      [1, "Clause", "finished"],
      [0, "Extra", "refused"]
    ]);
    const refused = rows[3]!.node;
    expect(refused).toMatchObject({ code: "subagent_concurrency_limit", message: CONCURRENCY, task: "One more reader", startedAt: null });
    expect(rows[2]!.node.parentSessionId).toBe(rows[1]!.node.sessionId);
    for (const { node } of rows.slice(0, 3)) expect(node.durationMs).toBeGreaterThan(0);
  });

  it("answers the OpenAPI shape and carries no command, arguments or env", () => {
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, document)).toEqual([]);
    const text = JSON.stringify(tree.subagents);
    for (const value of [SECRET_ENV, "setTimeout", process.execPath]) expect(text.includes(value), value).toBe(false);
  });

  it("a run that started no subagents has an empty list", async () => {
    const started = await post<StudioRunView>("/studio/v1/runs", { entry: "plain", input: {} });
    expect(started.body.status).toBe("succeeded");
    const read = await get<StudioTraceTree>(`/studio/v1/runs/${started.body.id}/trace-tree`);
    expect(read.body.subagents).toEqual([]);
  });
});

describe("studioSubagentEventOf", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const traceEvent = (kind: string, data: Record<string, unknown>): TraceEvent => ({ id: "e", traceId: "t", runId: "r", kind, timestamp: at, data } as unknown as TraceEvent);

  it("keeps the task, profile, timings and refusal message, and drops commands, arguments, cwd, env and output", () => {
    const started = studioSubagentEventOf(traceEvent("subagent.started", {
      subagentRunId: "run_1", profileId: "p", profileName: "Planner", runtime: "shell", command: "/bin/secret", args: ["--key", "k-value"], cwd: "/tmp/x",
      taskPreview: "Plan it", metadata: { subagentSessionId: "s_1", env: { K: "v" } }, parentSubagentSessionId: "s_0"
    }));
    expect(started).toEqual({
      phase: "started", sessionId: "s_1", subagentRunId: "run_1", parentSessionId: "s_0", task: "Plan it", profileName: "Planner", runtime: "shell",
      at, durationMs: null, exitCode: null, code: null, message: null, childRunId: null
    });
    const finished = studioSubagentEventOf(traceEvent("subagent.failed", {
      id: "run_1", status: "failed", command: "/bin/secret", args: ["k-value"], durationMs: 12, exitCode: 3, summary: "stdout text", evidence: { stdoutPreview: "out" }
    }));
    expect(finished).toMatchObject({ phase: "failed", subagentRunId: "run_1", durationMs: 12, exitCode: 3 });
    // A supervisor-direct end keeps only its short stdout preview (subagent-tap-r2.test.ts).
    expect(JSON.stringify(finished)).not.toMatch(/secret|k-value|stdout text/);
    expect(finished?.outputPreview).toBe("out");
    const refused = studioSubagentEventOf(traceEvent("subagent.refused", {
      sessionId: "s_2", code: "subagent_depth_limit", message: "Subagent not started.", task: "Deeper", profileName: "Planner", parentRunId: "r", parentSubagentSessionId: "s_1"
    }));
    expect(refused).toMatchObject({ phase: "refused", sessionId: "s_2", parentSessionId: "s_1", code: "subagent_depth_limit", message: "Subagent not started.", task: "Deeper" });
  });

  it("ignores other kinds and an inherited field", () => {
    expect(studioSubagentEventOf(traceEvent("agent.task.delegated", {}))).toBeUndefined();
    const inherited = Object.create({ subagentRunId: "run_inherited", taskPreview: "inherited" }) as Record<string, unknown>;
    expect(studioSubagentEventOf(traceEvent("subagent.started", inherited))).toBeUndefined();
  });
});
