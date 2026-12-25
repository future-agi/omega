# Store a named team
<!-- page: type=how-to status=ready evidence=ci-replay backed-by=examples/docs/how-to/multi-agent/store-a-named-team.ts applies-to=sdk -->

Keep team definitions in a versioned, tenant-scoped store, run a stored revision with `runNamedTeam`, and let an agent manage teams through tools whose writes wait for approval. Use it when several people or agents edit the rosters your application runs.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Read [Give a named team work](give-a-team-work.md) first: this page adds storage under its `loadTeam` hook.
- The check below runs deterministic member runners and a scripted model: no key, network or live-provider evidence.

<details><summary>Source</summary>

See `NamedTeamStore` in `packages/core/src/named-team-store.ts` and `namedTeamTools` in `packages/core/src/named-team-tools.ts`.

</details>

## Steps

<!-- steps -->
### Create a team in a scope

Every call takes a scope, `{ orgId, workspaceId }`. A team id is unique inside its scope, so two workspaces can each hold a `release-team`. `create` stores revision 1 and returns the record; a taken id throws `NamedTeamConflictError`. `delete` removes every revision but keeps the last revision number, so a team created again with the same id starts after it: an old pinned revision reads as absent and an old `expectedRevision` is refused.

<!-- include: examples/docs/how-to/multi-agent/store-a-named-team.ts#L1-L21 -->
```ts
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

```

### Update with the revision you read

`update` needs `expectedRevision`, the latest revision the caller saw. A match stores revision n+1 and keeps `createdAt`. A mismatch throws `NamedTeamRevisionConflictError`, carries both numbers and writes nothing, so two editors cannot overwrite each other without noticing.

<!-- include: examples/docs/how-to/multi-agent/store-a-named-team.ts#L22-L32 -->
```ts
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
```

### Run a stored revision

`namedTeamLoader(store, scope)` is a `loadTeam` for `runNamedTeam`. It reads once and sets the snapshot's `revision` to the stored number as a string, so `teamRevision` in the result names the revision that ran. A run keeps the roster it loaded: an update while the run waits for an approval does not change it. The snapshot also carries the stored `description` and `metadata`, so `metadata: { lead: "critic" }` says who joins the parts ([The lead of a named team](../../orchestration/handoffs-and-teams.md#the-lead-of-a-named-team)).

<!-- include: examples/docs/how-to/multi-agent/store-a-named-team.ts#L34-L57 -->
```ts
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
```

### Pin a revision

Pass a revision as the third argument, `namedTeamLoader(store, scope, 1)`, to run revision 1 after later updates. `store.get(scope, id, { revision })` and `store.revisions(scope, id)` read the same history. A revert is an update that writes the old definition as a new revision.

### Let an agent manage teams

`namedTeamTools({ store, scope, members })` returns `team_list`, `team_get` and `team_revisions`, which run freely, and `team_create`, `team_update` and `team_delete`, which ask for approval on every call and carry risk `high`. `members` is the host's catalog: a tool call may only name members from it, and no tool takes a scope. Pass `create: false`, `update: false` or `delete: false` to leave a write tool out. Add `run`, an object with the run hooks, to get `team_run`, which also needs approval and carries risk `high`; any other value for `run` throws a `TypeError`. There is no resume tool: the host calls `resumeNamedTeam`, so a model cannot approve its own team's tool calls.

With no `approveTool`, a write is refused and the store stays as it was.

<!-- include: examples/docs/how-to/multi-agent/store-a-named-team.ts#L59-L82 -->
```ts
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
```

> [!WARNING]
> **Limits.**
> - Approval waits live in one process, as with `runNamedTeam`; a restart loses them.
> - There is no HTTP route and no SQL backend.
> - `FileNamedTeamStore` serves processes on one host; it locks the file for each write.
> - A revert is an update; there is no rollback call.

<details><summary>Source</summary>

The cases are in `packages/core/src/named-team-store.test.ts`, `named-team-loader.test.ts` and `named-team-tools.test.ts`.

</details>
<!-- /steps -->

## Check that it works

From the repository root, replay `main`. This command prints the run without running the assertions:

<!-- verified-by: examples/docs/how-to/multi-agent/store-a-named-team.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/store-a-named-team.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/store-a-named-team.test.ts --example -->
```text
created revision: 1
updated revision: 2
stale update: named_team_revision_conflict (expected 1, found 2)
run: completed, teamRevision 2
pinned run: completed, teamRevision 1
tool without approval: refused
tool with approval: created
```

To run the assertions instead, omit `--example` and put `--test` before the test file path.

## If something goes wrong

- **Revision conflict:** another writer saved first. Read the team again, merge, and update with the new revision.
- **Team not found:** the id is missing in this scope, or the team was deleted. `runNamedTeam` then rejects before the planner runs.
- **Scope error:** both `orgId` and `workspaceId` must be nonblank strings.
- **Member outside the catalog:** a tool call named a member id the host did not list in `members`.
- **A write tool is refused:** the run has no approval handler, or the person declined.

## Related

<!-- cards -->
- [Give a named team work](give-a-team-work.md): the run, the cancel and the approval steps this page builds on.
- [Societies](../../orchestration/society.md): formation, planning and execution.
<!-- /cards -->
