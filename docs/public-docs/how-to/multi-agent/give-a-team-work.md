# Give a named team work
<!-- page: type=how-to status=ready evidence=ci-replay backed-by=examples/docs/how-to/multi-agent/give-a-team-work.ts applies-to=sdk -->

Run a host-owned, named roster through the [society](../../reference/glossary.md#society) runtime with `runNamedTeam`, and get one integrated answer plus a trace. Use it when your application already knows which members belong to a project.

## Before you start

- A built checkout ([Installation](../../get-started/installation.md)).
- Familiarity with [The society engine](../../orchestration/society.md#the-engine).
- Live execution requires `OPENAI_API_KEY`; the check below replays deterministic test responses offline.

Your application provides the project-scoped snapshot and member runners with no extra service.

<details><summary>Source</summary>

See `NamedTeamSnapshot` in `packages/core/src/named-team.ts`.

</details>

| Step of a run | What `runNamedTeam` does | What you do |
| --- | --- | --- |
| Plan | The planner reads each member's name and whole description, and gives every member the task needs its own part. The same question about five regions goes to the five members that stand for them; a small question goes to one member. A member can get several parts, for example one for each language, and each of them runs; a part that [repeats another](../../orchestration/society-options.md#parts-that-repeat-another) for the same member runs once. When two parts got the same id, the second gets one of its own and runs too. | Leave `planner.roles` out, so that every member can be asked: with fewer roles than members, the others are left out. To bound the number of parts, set `limits.maxSubtaskRuns`. |
| Ask a member | `objective` is the member's own part. `context.wholeRequest` holds the whole task, with its data and rules, marked as background. A task longer than half of the planner model's context window is cut in the middle, and the text says so. | Pass `objective` and `context` on to the member. The cut knows only the planner model: when a member runs on a model with a smaller window, shorten `context.wholeRequest` for it. |
| Join the answers | The integration `objective` lists who answered, who did not finish and who was not asked, and tells the joining member to speak for nobody else. | Pass the integration `objective` on whole, with `joinedArtifact`. |
| Say what is missing | The run is `partial` when a planned part failed, did not run or could not be used (a wrong shape, an unknown role), or when the lead did not join the parts. It is also `partial` when the task names a member that has no part and gave no answer. A member the planner leaves out in the task's own words, or for which it says that another part or the joining answers, does not count; in doubt the run is `completed`. `output` says what is missing, one line each. | Read `status`. Ask for what is missing in a new run. To leave a member out, say so in the task. |

## Steps

<!-- steps -->
### Define the snapshot and roles

Give the snapshot the requested team id, a revision, and unique, nonblank member ids. Capabilities describe each member; the planner creates dependent subtasks from the task and roster.

<!-- include: examples/docs/how-to/multi-agent/give-a-team-work.ts#L1-L21 -->
```ts
import {
  agent, createMockDecompositionProvider, createOmega, createProviderFromModel, runNamedTeam,
  type ModelProvider, type NamedTeamRunOptions, type NamedTeamSnapshot, type TraceEvent,
} from "@omega/core";

/** Goal shared by the live example and the deterministic replay. */
export const task = "Research release 2.4: uploads retry temporary failures; write a release note";

const team: NamedTeamSnapshot = {
  id: "release-team", name: "Release team", revision: "revision-4",
  members: [
    { id: "researcher", name: "Researcher", capabilities: "research explore evidence" },
    { id: "writer", name: "Writer", capabilities: "implement write build" },
    { id: "critic", name: "Critic", capabilities: "review critique integrate" },
  ],
};
const roles = [
  { name: "researcher", description: "research explore evidence", required: true },
  { name: "implementer", description: "implement write build", required: true },
  { name: "critic", description: "review critique integrate", required: true },
];
```

### Load only the current project's team

Bind `loadTeam` to an authorized project in your host; the adapter receives no project id and does not enforce tenancy. This loader returns a fresh snapshot or `undefined` outside the project, and registers the roster with `providers.members`.

<!-- include: examples/docs/how-to/multi-agent/give-a-team-work.ts#L23-L47 -->
```ts
function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] {
  if (!Object.hasOwn(value, key)) throw new TypeError(`Missing own field: ${String(key)}`);
  return value[key];
}

/** Bind host storage and member runners to an authorised project and configured providers. */
export function createExample(
  providers: { planner: ModelProvider; members: ModelProvider }, projectId = "docs-project",
) {
  const projects = new Map([
    ["docs-project", new Map([[team.id, team]])],
  ]);
  const loadTeam: NamedTeamRunOptions["loadTeam"] = async (teamId, input) => {
    if (Object.hasOwn(input, "signal")) input.signal?.throwIfAborted();
    const snapshot = projects.get(projectId)?.get(teamId);
    return snapshot === undefined ? undefined : structuredClone(snapshot);
  };
  const app = createOmega({
    providers: [providers.members],
    agents: team.members.map((member) => agent({
      id: member.id, name: member.name, model: providers.members.id, tools: [],
      instructions: `Your capabilities: ${member.capabilities}. Use only supplied evidence. ` +
        "For integration, summarize completed artifacts and identify unfinished work.",
    })),
  });
```

### Supply each member's runner

Forward the member id, objective, context and cancellation signal from `executeMember` to its runner. Return truncated or declined answers with `status: "failed"` so they remain in `memberResults` rather than completed artifacts. During integration, forward `joinedArtifact` and `unfinishedSubtasks` (`parts` can omit artifacts for failed members).

<!-- include: examples/docs/how-to/multi-agent/give-a-team-work.ts#L49-L70 -->
```ts
  const executeMember: NamedTeamRunOptions["executeMember"] = async (memberId, input) => {
    const signal = ownField(input, "signal");
    signal?.throwIfAborted();
    if (!team.members.some((member) => member.id === memberId)) {
      throw new TypeError("No runner for this member");
    }
    if (!Object.hasOwn(input, "kind")) throw new TypeError("Missing own field: kind");
    const context = input.kind === "integration"
      ? {
        artifacts: ownField(ownField(input, "integration"), "joinedArtifact"),
        unfinished: ownField(ownField(input, "integration"), "unfinishedSubtasks"),
      }
      : ownField(input, "context");
    const prompt = `${ownField(input, "objective")}\n${JSON.stringify(context)}`;
    const result = await app.run(memberId, prompt, signal === undefined ? {} : { signal });
    const output = ownField(result, "content");
    if (typeof output !== "string") throw new TypeError("Expected text from member");
    if (Object.hasOwn(result, "outputTruncation") || Object.hasOwn(result, "decline")) {
      return { output, status: "failed" };
    }
    return output;
  };
```

### Choose a planner and record the trace

`planner.decompositionProvider` is required; configure a [provider](../../components/models-and-providers.md), as `main` does below. `integrator` is the member that leads the team and joins the parts; unset, [the team's own words](../../orchestration/handoffs-and-teams.md#the-lead-of-a-named-team) say who. `limits` forwards society termination guards; `recordTo` receives trace events under your correlation `runId`.

<!-- include: examples/docs/how-to/multi-agent/give-a-team-work.ts#L72-L82 -->
```ts
  const recorded: TraceEvent[] = [];
  const options: NamedTeamRunOptions = {
    loadTeam, executeMember,
    planner: { decompositionProvider: providers.planner, roles },
    integrator: "critic", // The lead: it joins the parts into the one answer.
    limits: { maxWallClockMs: 120_000, perSubtaskMs: 30_000 },
    runId: "docs-release-run",
    recordTo: { sink: { record(event) { recorded.push(event); } } },
  };
  return { options, recorded };
}
```

| Setting | What it does |
| --- | --- |
| `maxConcurrentSubtasks` | How many members work at the same time: a whole number of at least 1, and 1 unless set. A part that depends on others still waits for them. `limits`, a shared spend budget, a provider's rate limit and a cancel hold as they do one at a time. `namedTeamTools` takes it in `run`. |
| `limits.maxSubtaskRuns` | Stops the run after this many parts. The run is then `partial`, and `output` names the parts that did not start. Unset, every part the planner makes runs. |

### Run and inspect the result

Read `status` before accepting `output`: non-empty text can accompany `partial` or `failed`.

- Without cancellation, `output` is the lead's answer, then one sentence for each part that is not finished, with the member's name and the reason.
- When cancellation returns a snapshot, `output` is the merged artifact text available at the time of the abort, not a final answer.

`leftOutParts` names planned parts that [repeat another](../../orchestration/society-options.md#parts-that-repeat-another).

`memberResults` retains attempts, keyed by `JSON.stringify([memberId, subtaskId, attempt])`; integration uses `$integration`. `trace` holds society events. Check `planSubstituted` for a replaced decomposition. Live planning and wording can differ from the replay.

<!-- include: examples/docs/how-to/multi-agent/give-a-team-work.ts#L109-L123 -->
```ts
/** Uses OPENAI_API_KEY; tests replay the provider's responses without making network requests. */
export async function main() {
  const provider = createProviderFromModel("openai:gpt-6-luna");
  const { options, recorded } = createExample({ planner: provider, members: provider });
  const result = await runNamedTeam("release-team", task, options);
  console.log(`status: ${result.status}`);
  console.log(`output: ${result.output}`);
  for (const row of Object.values(result.memberResults)) {
    console.log(`${row.memberId} / ${row.subtaskId} / ${row.attempt}: ${row.status}`);
  }
  console.log(`trace recorded: ${recorded.length === result.trace.events.length}`);
  return { result, recorded };
}

if (process.argv[1] === import.meta.filename) await main();
```

### Cancel without discarding completed work

Pass a host from `createExample` to `cancelAfterResearch`. This variation replaces the live planner with a fixed plan: `write` depends on `research`. Once the researcher succeeds, the writer starts and the example aborts before calling the writer's model. The result retains the research in `output`, the cancelled writer attempt in `memberResults`, and the partial trace in the sink. An abort before the runtime has a snapshot can still reject.

<!-- include: examples/docs/how-to/multi-agent/give-a-team-work.ts#L84-L107 -->
```ts
/** Fix the plan so the writer can be cancelled only after research completes. */
export async function cancelAfterResearch(host: ReturnType<typeof createExample>) {
  const options = ownField(host, "options");
  const decompositionProvider = createMockDecompositionProvider([
    { id: "research", objective: "Research the release", role: "explore",
      dependsOn: [], successCriterion: "release facts supplied" },
    { id: "write", objective: "Write a release note using the research", role: "implement",
      dependsOn: ["research"], successCriterion: "release note supplied" },
  ]);
  const controller = new AbortController();
  const result = await runNamedTeam("release-team", task, {
    ...options,
    planner: { decompositionProvider, roles },
    signal: controller.signal,
    executeMember: async (memberId, input) => {
      if (memberId === "writer" && ownField(input, "kind") === "subtask") {
        controller.abort(new Error("Stop after research"));
        ownField(input, "signal")?.throwIfAborted();
      }
      return ownField(options, "executeMember")(memberId, input);
    },
  });
  return { result, recorded: ownField(host, "recorded") };
}
```

### Approve a member's tool call

Each `executeMember` input carries an `approveTool`. Pass it as `approveTool` where the member's runtime is created (`runAgent`, `createOmega`); `app.run` takes no `approveTool`.

A call that needs approval returns the run as `waiting` with one `pendingApproval`: `approvalId`, `teamId`, `runId`, `memberId`, `subtaskId`, `attempt`, `toolName` and `risk`, with no argument values. Call `resumeNamedTeam(approvalId, { approved: true })` to continue. A refusal fails only that member's subtask; the others keep their results.

> [!WARNING]
> **Limits.**
> - The wait lives in the process, and a restart loses it.
> - Society limits keep counting while a decision is pending.
> - An abort or deadline drops the pending approval. Resuming it within 10 minutes of the run ending returns the settled run without applying the decision; after that, `resumeNamedTeam` rejects the id.

<details><summary>Source</summary>

`resumeNamedTeam` in `packages/core/src/named-team.ts`; the cases are in `packages/core/src/named-team-approvals.test.ts`.

</details>
<!-- /steps -->

<details><summary>Source</summary>

`runNamedTeam` in `packages/core/src/named-team.ts` chooses between the final answer and the abort snapshot. `namedTeamLead`, `planTeamJoin` and `composeTeamAnswer` in `packages/core/src/named-team-lead.ts` choose the lead, who joins and the words for what is missing. The cancellation and recording cases are in `packages/core/src/named-team.test.ts`.

</details>

## Check that it works

From the repository root, replay `main` with the test's scripted replies. This command prints the successful run without running the assertions:

<!-- verified-by: examples/docs/how-to/multi-agent/give-a-team-work.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/give-a-team-work.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/give-a-team-work.test.ts --example -->
```text
status: completed
output: Release summary: Uploads retry temporary failures. Release note: upload retries are available.
researcher / research / 1: completed
writer / write / 1: completed
critic / $integration / 1: completed
trace recorded: true
```

To run the assertions instead, omit `--example` and put `--test` before the test file path. The replay checks that truncated and declined replies remain failed attempts and that cancelling the writer retains the finished research in `output`.

## If something goes wrong

- **Team not found:** check the host's project scope and returned snapshot id. An empty roster, duplicate ids or blank task also reject before members run.
- **Unexpected planner owner:** an out-of-roster assignee cannot reach `executeMember`; a planner's owner field is not permission to discover another runner.
- **The wrong member writes the answer:** set `integrator`.
- **Failed or cancelled attempt:** a returned string counts as completed; return `{ output, status }` to preserve a member-reported `failed` or `cancelled` outcome. A thrown error is recorded as `error`, or `cancelled` after abort. Throw an `Error`, or an object with a `message`, so the answer can say the reason. For an `output` that is not a string, see [what the others read](../../orchestration/handoffs-and-teams.md#the-lead-of-a-named-team).
- **Run stays waiting:** a member tool call needs a decision. Call `resumeNamedTeam` with its `approvalId`.
- **Cancelled trace sink fails:** `traceRecordError` reports the recording failure while the partial result is still available. This guarantee applies to the cancellation path.

<details><summary>Source</summary>

`RunOutput` in `packages/core/src/types.ts` defines `outputTruncation` and `decline`. `runNamedTeam` in `packages/core/src/named-team.ts` validates the roster and records each member outcome.

</details>

## Related

<!-- cards -->
- [Handoffs and teams](../../orchestration/handoffs-and-teams.md): `defineTeam` runs a fixed sequence, unlike this named-roster adapter.
- [Societies](../../orchestration/society.md): formation, planning and execution.
- [Review research with a society](review-research-with-a-society.md): a society with provider-backed members.
- [Store a named team](store-a-named-team.md): versioned team definitions.
<!-- /cards -->
