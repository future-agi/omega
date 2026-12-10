import {
  agent, createMockDecompositionProvider, InMemoryNamedTeamStore, namedTeamLoader, namedTeamTools,
  runAgent, runNamedTeam, NamedTeamRevisionConflictError,
  type ModelProvider, type NamedTeamRunOptions, type NamedTeamScope,
} from "@omega/core";

/** Goal shared by every run in this page. */
export const task = "Research release 2.4, then write a release note";

export const scope: NamedTeamScope = { orgId: "org-docs", workspaceId: "ws-docs" };
const members = [
  { id: "researcher", name: "Researcher", capabilities: "research explore evidence" },
  { id: "writer", name: "Writer", capabilities: "implement write build" },
  { id: "critic", name: "Critic", capabilities: "review critique integrate" },
];
const roles = [
  { name: "researcher", description: "research explore evidence", required: true },
  { name: "implementer", description: "implement write build", required: true },
  { name: "critic", description: "review critique integrate", required: true },
];

/** Create revision 1, then update it with the revision the caller last read. */
export async function createAndUpdate(store: InMemoryNamedTeamStore) {
  const first = await store.create(scope, { id: "release-team", name: "Release team", members });
  const second = await store.update(scope, "release-team", {
    id: "release-team", name: "Release team", description: "Writes release notes", members,
  }, { expectedRevision: first.revision });
  const stale = await store.update(scope, "release-team", {
    id: "release-team", name: "Release crew", members,
  }, { expectedRevision: first.revision }).catch((error: unknown) => error);
  return { first, second, stale };
}

/** Member runners are plain functions here; a host would call its own agents. */
function runOptions(loadTeam: NamedTeamRunOptions["loadTeam"]): NamedTeamRunOptions {
  return {
    loadTeam,
    executeMember: async (_memberId, input) => input.kind === "integration"
      ? "Release note: upload retries are available."
      : `done: ${input.subtaskId}`,
    planner: {
      decompositionProvider: createMockDecompositionProvider([
        { id: "research", objective: "Research the release", role: "explore",
          dependsOn: [], successCriterion: "facts supplied" },
        { id: "write", objective: "Write the release note", role: "implement",
          dependsOn: ["research"], successCriterion: "note supplied" },
      ]),
      roles,
    },
    limits: { maxWallClockMs: 30_000, perSubtaskMs: 10_000 },
  };
}

/** Run the latest stored revision, or the pinned one. */
export async function runStored(store: InMemoryNamedTeamStore, revision?: number) {
  return runNamedTeam("release-team", task, runOptions(namedTeamLoader(store, scope, revision)));
}

/** A model that calls one tool on its first turn, so the page needs no provider key. */
function callsTool(name: string, args: Record<string, string | string[]>): ModelProvider {
  return {
    id: "scripted", supports: ["text"],
    async generate(request) {
      const done = request.messages.some((message) => message.role === "tool");
      return done ? { content: "done" }
        : { content: "", toolCalls: [{ id: "call-1", name, arguments: args }] };
    },
  };
}

/** The write tools wait for approval: with no approval handler the call is refused. */
export async function createThroughTools(store: InMemoryNamedTeamStore, approved: boolean) {
  const tools = namedTeamTools({ store, scope, members });
  const model = callsTool("team_create", {
    id: "docs-team", name: "Docs team", memberIds: ["writer"],
  });
  const result = await runAgent(
    agent({ name: "Manager", instructions: "Create the team.", model: "scripted", tools }), "Go.",
    { providers: [model], ...(approved ? { approveTool: () => ({ approved: true }) } : {}) },
  );
  return result.toolResults[0]?.ok === true;
}

export async function main() {
  const store = new InMemoryNamedTeamStore();
  const { first, second, stale } = await createAndUpdate(store);
  console.log(`created revision: ${first.revision}`);
  console.log(`updated revision: ${second.revision}`);
  if (stale instanceof NamedTeamRevisionConflictError) {
    const { code, expectedRevision, actualRevision } = stale;
    console.log(`stale update: ${code} (expected ${expectedRevision}, found ${actualRevision})`);
  }
  const latest = await runStored(store);
  console.log(`run: ${latest.status}, teamRevision ${latest.teamRevision}`);
  const pinned = await runStored(store, 1);
  console.log(`pinned run: ${pinned.status}, teamRevision ${pinned.teamRevision}`);
  const refused = await createThroughTools(store, false);
  console.log(`tool without approval: ${refused ? "created" : "refused"}`);
  const created = await createThroughTools(store, true);
  console.log(`tool with approval: ${created ? "created" : "refused"}`);
}

if (process.argv[1] === import.meta.filename) await main();
