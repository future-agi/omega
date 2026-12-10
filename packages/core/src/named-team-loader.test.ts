import { describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider } from "./society-runtime.js";
import { resumeNamedTeam } from "./named-team.js";
import type { NamedTeamMemberInput, NamedTeamRunOptions } from "./named-team.js";
import type { NamedTeamStore } from "./named-team-store.js";

const modulePath = "./named-team-store.js";
const api = (): Promise<Record<string, unknown>> => import(/* @vite-ignore */ modulePath).catch(() => ({}));

const TASK = "Plan the work, then write the answer";
const PLAN = [
  { id: "subtask-1", objective: "Plan the work", role: "explore", dependsOn: [] as string[], successCriterion: "plan supplied" },
  { id: "subtask-2", objective: "Write the answer", role: "implement", dependsOn: [] as string[], successCriterion: "answer supplied" },
];
const ROLES = [
  { name: "planner", description: "plan explore evidence", required: true },
  { name: "writer", description: "implement write build", required: true },
  { name: "checker", description: "review critique integrate", required: true },
];
const SCOPE = { orgId: "org-a", workspaceId: "ws-a" };
const MEMBERS = [
  { id: "planner-1", name: "Planner", capabilities: "plan explore evidence" },
  { id: "writer-1", name: "Writer", capabilities: "implement write build" },
  { id: "checker-1", name: "Checker", capabilities: "review critique integrate" },
];
const SECOND_MEMBERS = [
  { id: "planner-2", name: "Planner Two", capabilities: "plan explore evidence" },
  { id: "writer-2", name: "Writer Two", capabilities: "implement write build" },
  { id: "checker-2", name: "Checker Two", capabilities: "review critique integrate" },
];

async function setup() {
  const mod = await api();
  expect(typeof mod.InMemoryNamedTeamStore).toBe("function");
  expect(typeof mod.namedTeamLoader).toBe("function");
  const store = new (mod.InMemoryNamedTeamStore as new () => NamedTeamStore)();
  const namedTeamLoader = mod.namedTeamLoader as (store: NamedTeamStore, scope: typeof SCOPE, revision?: number) => NamedTeamRunOptions["loadTeam"];
  await store.create(SCOPE, { id: "team-a", name: "Team A", members: MEMBERS });
  return { store, namedTeamLoader };
}

function runOptions(loadTeam: NamedTeamRunOptions["loadTeam"], executeMember?: NamedTeamRunOptions["executeMember"]) {
  const provider = createMockDecompositionProvider(PLAN);
  const generate = vi.spyOn(provider, "generate");
  const execute = executeMember ?? vi.fn(async (_id: string, input: NamedTeamMemberInput): Promise<string> =>
    input.kind === "integration" ? "One integrated answer" : `artifact-${input.subtaskId}`);
  const options: NamedTeamRunOptions = {
    loadTeam, executeMember: execute, integrator: undefined,
    planner: { decompositionProvider: provider, roles: ROLES },
    limits: { maxWallClockMs: 10_000, perSubtaskMs: 5_000 },
  };
  delete (options as { integrator?: string }).integrator;
  return { options, generate };
}

describe("namedTeamLoader", () => {
  it("runNamedTeam through namedTeamLoader reports teamRevision as the stored revision", async () => {
    const { store, namedTeamLoader } = await setup();
    await store.update(SCOPE, "team-a", { id: "team-a", name: "Team A", members: MEMBERS }, { expectedRevision: 1 });
    const { runNamedTeam } = await import("./named-team.js");
    const { options } = runOptions(namedTeamLoader(store, SCOPE));
    const result = await runNamedTeam("team-a", TASK, options);
    expect(result.status).toBe("completed");
    expect(result.teamRevision).toBe("2");
  });

  it("loader pinned to revision 1 runs the revision-1 roster after an update", async () => {
    const { store, namedTeamLoader } = await setup();
    await store.update(SCOPE, "team-a", { id: "team-a", name: "Team A", members: SECOND_MEMBERS }, { expectedRevision: 1 });
    const { runNamedTeam } = await import("./named-team.js");
    const seen = new Set<string>();
    const { options } = runOptions(namedTeamLoader(store, SCOPE, 1), async (memberId, input) => {
      seen.add(memberId);
      return input.kind === "integration" ? "One integrated answer" : `artifact-${input.subtaskId}`;
    });
    const result = await runNamedTeam("team-a", TASK, options);
    expect(result.teamRevision).toBe("1");
    expect([...seen].every((id) => id.endsWith("-1"))).toBe(true);
    expect(seen.size).toBeGreaterThan(0);
  });

  it("an update while a run is waiting leaves the resumed run on its original roster", async () => {
    const { store, namedTeamLoader } = await setup();
    const { runNamedTeam } = await import("./named-team.js");
    const seen = new Set<string>();
    const { options } = runOptions(namedTeamLoader(store, SCOPE), async (memberId, input) => {
      seen.add(memberId);
      if (input.kind === "subtask" && input.subtaskId === "subtask-1") {
        const decision = await input.approveTool({ toolName: "publish", risk: "high" } as never);
        if (!decision.approved) throw new Error("refused");
      }
      return input.kind === "integration" ? "One integrated answer" : `artifact-${input.subtaskId}`;
    });
    const waiting = await runNamedTeam("team-a", TASK, options);
    expect(waiting.status).toBe("waiting");
    expect(waiting.teamRevision).toBe("1");
    await store.update(SCOPE, "team-a", { id: "team-a", name: "Team A", members: SECOND_MEMBERS }, { expectedRevision: 1 });
    const settled = await resumeNamedTeam(waiting.pendingApproval!.approvalId, { approved: true });
    expect(settled.status).toBe("completed");
    expect(settled.teamRevision).toBe("1");
    expect([...seen].every((id) => id.endsWith("-1"))).toBe(true);
  });

  it("a deleted team rejects with TypeError before any planner call", async () => {
    const { store, namedTeamLoader } = await setup();
    const { runNamedTeam } = await import("./named-team.js");
    await store.delete(SCOPE, "team-a");
    const { options, generate } = runOptions(namedTeamLoader(store, SCOPE));
    await expect(runNamedTeam("team-a", TASK, options)).rejects.toThrow(TypeError);
    expect(generate).toHaveBeenCalledTimes(0);
  });
});
