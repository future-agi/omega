// Step 1 of "Plan, execute and check": a planner, a writer and a checker in a fixed order. The
// checker's tool runs a real check, but a team runs each agent once and never acts on the verdict.
import {
  agent,
  createOmega,
  createProviderFromModel,
  defineTeam,
  tool,
  type ModelProvider
} from "@future-agi/omega-core";

/** The changes merged for release v2.4. */
export const CHANGES = [
  { id: "#401", kind: "feature", title: "Export a report as a CSV file" },
  { id: "#405", kind: "feature", title: "Dark mode for the dashboard" },
  { id: "#412", kind: "fix", title: "Uploads over 2 GB no longer fail" },
  { id: "#418", kind: "fix", title: "A webhook that times out is retried" },
  { id: "#420", kind: "fix", title: "The date picker starts the week on the user's first day" }
];
export const GOAL = `Release notes for v2.4: ${CHANGES.map((change) => change.id).join(", ")}`;

/** The change ids a text mentions, each once. */
export const idsIn = (text: string) => [...new Set(text.match(/#\d+/g) ?? [])];

/** What is wrong with notes that should cover exactly the `asked` ids. */
export function problemsIn(asked: readonly string[], notes: string): string[] {
  const written = idsIn(notes);
  return [
    ...asked.filter((id) => !written.includes(id)).map((id) => `${id} is missing`),
    ...written.filter((id) => !asked.includes(id)).map((id) => `${id} was not asked for`)
  ];
}

export const listChanges = tool({
  name: "list_changes",
  description: "The changes merged for release v2.4: id, kind (feature or fix) and title.",
  inputSchema: {},
  annotations: { readOnly: true, risk: "low" },
  execute: () => ({ changes: CHANGES })
});

export const checkNotes = tool({
  name: "check_notes",
  description: "Check release notes for v2.4: every change present, and no other change.",
  inputSchema: { notes: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ notes }: { notes: string }) => {
    const problems = problemsIn(idsIn(GOAL), notes); // (1)
    return { ok: problems.length === 0, problems };
  }
});

export const WRITER =
  "Write release notes for the changes you are given, one line per change: " +
  "'- #<id> <what changed for the user>'. Read them with list_changes first. " +
  "Write only the changes you are given.";

export function writerAgent(model: string) {
  return agent({ id: "writer", name: "Writer", instructions: WRITER, model, tools: [listChanges] });
}

export function releaseTeam(model: string) {
  const planner = agent({
    id: "planner",
    name: "Planner",
    instructions: "Plan the release notes in two numbered steps. Name every change id.",
    model,
    tools: []
  });
  const checker = agent({
    id: "checker",
    name: "Checker",
    instructions: "Check the notes with check_notes. Reply 'VERIFIED' or 'REJECTED: <problems>'.",
    model,
    tools: [checkNotes]
  });
  return [planner, writerAgent(model), checker]; // (1)
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const agents = releaseTeam(provider.id);
  const team = defineTeam({ name: "Release team", agents, handoff: "previous" }); // (1)
  const app = createOmega({ providers: [provider], agents });
  const run = await app.runWorkflow(team, GOAL);
  for (const step of run.steps.filter((item) => item.kind === "agent")) {
    const { agentId, content } = step.output as { agentId: string; content: string };
    console.log(`${agentId}: ${content.replaceAll("\n", "\n  ")}`);
  }
  console.log(`status: ${run.status}`); // (2)
  return run;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
