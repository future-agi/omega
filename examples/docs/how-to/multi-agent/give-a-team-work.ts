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
