import { describe, expect, it, vi } from "vitest";
import { agent, runAgent } from "./framework.js";
import { createMockDecompositionProvider } from "./society-runtime.js";
import type { NamedTeamMemberInput } from "./named-team.js";
import type { NamedTeamScope, NamedTeamStore } from "./named-team-store.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolApprovalHandler, ToolDefinition } from "./types.js";

const storeModule = "./named-team-store.js";
const toolsModule = "./named-team-tools.js";
const storeApi = (): Promise<Record<string, unknown>> => import(/* @vite-ignore */ storeModule).catch(() => ({}));
const toolsApi = (): Promise<Record<string, unknown>> => import(/* @vite-ignore */ toolsModule).catch(() => ({}));

const SCOPE: NamedTeamScope = { orgId: "org-a", workspaceId: "ws-a" };
const MEMBERS = [
  { id: "planner-1", name: "Planner", capabilities: "plan explore evidence" },
  { id: "writer-1", name: "Writer", capabilities: "implement write build" },
  { id: "checker-1", name: "Checker", capabilities: "review critique integrate" },
];
const PLAN = [
  { id: "subtask-1", objective: "Plan the work", role: "explore", dependsOn: [] as string[], successCriterion: "plan supplied" },
  { id: "subtask-2", objective: "Write the answer", role: "implement", dependsOn: [] as string[], successCriterion: "answer supplied" },
];
const ROLES = [
  { name: "planner", description: "plan explore evidence", required: true },
  { name: "writer", description: "implement write build", required: true },
  { name: "checker", description: "review critique integrate", required: true },
];

type ToolsFactory = (options: Record<string, unknown>) => ToolDefinition[];

async function setup(options: Record<string, unknown> = {}) {
  const stores = await storeApi();
  expect(typeof stores.InMemoryNamedTeamStore).toBe("function");
  const tools = await toolsApi();
  expect(typeof tools.namedTeamTools).toBe("function");
  const store = new (stores.InMemoryNamedTeamStore as new () => NamedTeamStore)();
  const build = tools.namedTeamTools as ToolsFactory;
  return { store, build, make: (extra: Record<string, unknown> = {}) => build({ store, scope: SCOPE, members: MEMBERS, ...options, ...extra }) };
}

/** A scripted model: calls `toolName` with `args` on its first turn, then echoes the tool result. */
function scripted(toolName: string, args: JsonObject): ModelProvider & { readonly results: string[] } {
  const results: string[] = [];
  return {
    id: "scripted",
    supports: ["text"],
    results,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const tool = [...request.messages].reverse().find((message) => message.role === "tool");
      if (tool === undefined) return { content: "", toolCalls: [{ id: `call_${toolName}`, name: toolName, arguments: args }] };
      results.push(typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content));
      return { content: "done" };
    }
  } as ModelProvider & { readonly results: string[] };
}

async function call(tools: ToolDefinition[], toolName: string, args: JsonObject, approveTool?: ToolApprovalHandler) {
  const model = scripted(toolName, args);
  const out = await runAgent(agent({ name: "Planner", instructions: "Use the tool.", model: "scripted", tools }), "Go.", {
    providers: [model],
    ...(approveTool !== undefined ? { approveTool } : {}),
  });
  return { out, model, ok: out.toolResults[0]?.ok };
}

describe("namedTeamTools", () => {
  it("create/update/delete need approval and are refused with no approval handler", async () => {
    const { store, make } = await setup();
    await store.create(SCOPE, { id: "team-a", name: "Team A", members: MEMBERS });
    const tools = make();
    const attempts: Array<[string, JsonObject]> = [
      ["team_create", { id: "team-b", name: "Team B", memberIds: ["planner-1"] }],
      ["team_update", { id: "team-a", name: "Renamed", memberIds: ["planner-1"], expectedRevision: 1 }],
      ["team_delete", { id: "team-a", expectedRevision: 1 }],
    ];
    for (const [name, args] of attempts) {
      const result = await call(tools, name, args);
      expect(result.ok, name).toBe(false);
    }
    expect((await store.list(SCOPE)).map((record) => [record.id, record.name, record.revision])).toEqual([["team-a", "Team A", 1]]);
  });

  it("an own false leaves that tool out; undefined keeps it", async () => {
    const { make } = await setup();
    const names = (tools: ToolDefinition[]) => tools.map((tool) => tool.name);
    expect(names(make())).toEqual(expect.arrayContaining(["team_list", "team_get", "team_revisions", "team_create", "team_update", "team_delete"]));
    expect(names(make({ create: undefined }))).toContain("team_create");
    expect(names(make({ create: false }))).not.toContain("team_create");
    expect(names(make({ update: false }))).not.toContain("team_update");
    expect(names(make({ delete: false }))).not.toContain("team_delete");
    expect(names(make({ create: false, update: false, delete: false })).sort()).toEqual(["team_get", "team_list", "team_revisions"]);
    expect(() => make({ create: "yes" })).toThrow(new TypeError("namedTeamTools: create must be true or false."));
    expect(names(make())).not.toContain("team_run");
  });

  it("every write tool and team_run carries risk high with approval always", async () => {
    const { make } = await setup();
    const run = { executeMember: async () => "done", planner: { decompositionProvider: createMockDecompositionProvider(PLAN), roles: ROLES } };
    const tools = make({ run });
    for (const name of ["team_create", "team_update", "team_delete", "team_run"]) {
      const found = tools.find((tool) => tool.name === name);
      expect(found?.annotations?.risk, name).toBe("high");
      expect(found?.annotations?.approval?.mode, name).toBe("always");
    }
  });

  it("run must be an object: false, null, a string or an array throws", async () => {
    const { make } = await setup();
    for (const run of [false, null, "yes", 1, []]) {
      expect(() => make({ run })).toThrow(new TypeError("namedTeamTools: run must be an object."));
    }
  });

  it("read tools run with no approval request", async () => {
    const { store, make } = await setup();
    await store.create(SCOPE, { id: "team-a", name: "Team A", members: MEMBERS });
    const approveTool = vi.fn(() => ({ approved: true }));
    const tools = make();
    const listed = await call(tools, "team_list", {}, approveTool);
    const got = await call(tools, "team_get", { id: "team-a" }, approveTool);
    const revisions = await call(tools, "team_revisions", { id: "team-a" }, approveTool);
    expect([listed.ok, got.ok, revisions.ok]).toEqual([true, true, true]);
    expect(listed.model.results[0]).toContain("team-a");
    expect(approveTool).toHaveBeenCalledTimes(0);
  });

  it("create refuses a member id outside the host catalog", async () => {
    const { store, make } = await setup();
    const approveTool = vi.fn(() => ({ approved: true }));
    const outside = await call(make(), "team_create", { id: "team-b", name: "Team B", memberIds: ["intruder-1"] }, approveTool);
    expect(outside.ok).toBe(false);
    expect(outside.model.results[0]).toContain("Every team member must come from the host member catalog.");
    expect(await store.list(SCOPE)).toEqual([]);
    const inside = await call(make(), "team_create", { id: "team-b", name: "Team B", memberIds: ["planner-1", "writer-1"] }, approveTool);
    expect(inside.ok).toBe(true);
    expect((await store.get(SCOPE, "team-b"))?.members.map((member) => member.id)).toEqual(["planner-1", "writer-1"]);
  });

  it("team_run returns waiting with pendingApproval and offers no resume tool", async () => {
    const { store, make } = await setup();
    await store.create(SCOPE, { id: "team-a", name: "Team A", members: MEMBERS });
    const executeMember = async (_memberId: string, input: NamedTeamMemberInput): Promise<string> => {
      if (input.kind === "subtask" && input.subtaskId === "subtask-1") {
        await input.approveTool({ toolName: "publish", risk: "high" } as never);
      }
      return input.kind === "integration" ? "One integrated answer" : `artifact-${input.subtaskId}`;
    };
    const tools = make({
      run: { executeMember, planner: { decompositionProvider: createMockDecompositionProvider(PLAN), roles: ROLES }, limits: { maxWallClockMs: 10_000, perSubtaskMs: 5_000 } },
    });
    expect(tools.map((tool) => tool.name)).toContain("team_run");
    expect(tools.some((tool) => tool.name.includes("resume"))).toBe(false);
    const result = await call(tools, "team_run", { id: "team-a", task: "Plan the work, then write the answer" }, () => ({ approved: true }));
    expect(result.ok).toBe(true);
    const body = JSON.parse(result.model.results[0]!) as { status: string; teamRevision: string; pendingApproval?: { toolName: string } };
    expect(body.status).toBe("waiting");
    expect(body.teamRevision).toBe("1");
    expect(body.pendingApproval?.toolName).toBe("publish");
  });
});
