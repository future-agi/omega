// Step 1: the release workflow. An agent drafts the release notes, the run stops for a release
// manager's sign-off, and only an approved release is tagged, published and announced.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  agentStep,
  approvalStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@future-agi/omega-core";

/** A release: plain JSON, because it is the workflow's input and is stored with the run. */
export type Release = { version: string; changes: string[] };

/** One thing a release tool did: a stand-in for a git tag, a registry upload or a chat post. */
export type Effect = Record<string, string | boolean>;

export function readEffects(dir: string): Effect[] {
  const file = join(dir, "effects.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Effect);
}

export function releaseTools(dir: string) {
  mkdirSync(dir, { recursive: true });
  const record = (effect: Effect) => {
    appendFileSync(join(dir, "effects.jsonl"), `${JSON.stringify(effect)}\n`);
    return effect;
  };
  const published = (version: string) =>
    readEffects(dir).some((effect) => effect.op === "publish" && effect.version === version);
  const step = (name: string, description: string, run: (version: string) => Effect) =>
    tool({
      name, // (1) no model calls these tools: the graph runs them after the approval step
      description,
      inputSchema: { version: "string" },
      execute: ({ version }: { version: string }) => run(version)
    });
  return [
    step("tag_release", "Tag the release in git.", (v) => record({ op: "tag", version: v })),
    step("publish_package", "Publish the package to the registry.", (v) => {
      if (published(v)) return { op: "publish", version: v, repeated: true }; // (2)
      return record({ op: "publish", version: v });
    }),
    step("announce_release", "Post the release in the team chat.", (v) =>
      record({ op: "announce", version: v })),
    step("hold_release", "Record that the release is on hold.", (v) =>
      record({ op: "hold", version: v }))
  ];
}

/** The model that drafts the notes: a `vendor:model` string, from the environment. */
export const MODEL = process.env.RELEASE_MODEL ?? "openai:gpt-6-luna";

export const writer = {
  id: "release-writer",
  name: "Release writer",
  instructions: "Write release notes: a heading with the version, then one bullet per change.",
  model: MODEL,
  tools: [] // (1)
};
const byVersion = { arguments: { version: "{{input.version}}" } };

export const releaseWorkflow = defineWorkflow({
  name: "Release",
  outputNodeId: "result",
  steps: [
    inputStep(),
    agentStep("draft", writer, { input: "Version {{input.version}}. Changes: {{input.changes}}" }),
    approvalStep("sign_off", {
      approvalId: "release-manager", // (2)
      reason: "Read the notes, then approve or reject the release.",
      inputFrom: "nodes.draft.content"
    }),
    toolStep("tag", "tag_release", byVersion),
    toolStep("publish", "publish_package", byVersion),
    toolStep("announce", "announce_release", byVersion),
    toolStep("hold", "hold_release", byVersion),
    outputStep("result", {
      input: { version: "{{input.version}}", approved: "{{nodes.sign_off.approved}}" }
    })
  ],
  edges: [
    workflowEdge("input", "draft"),
    workflowEdge("draft", "sign_off"),
    workflowEdge("sign_off", "tag", {
      kind: "branch",
      condition: { path: "output.approved", equals: true } // (3)
    }),
    workflowEdge("sign_off", "hold", { kind: "fallback" }),
    workflowEdge("tag", "publish"),
    workflowEdge("publish", "announce"),
    workflowEdge("announce", "result"),
    workflowEdge("hold", "result")
  ]
});

export const RELEASE: Release = {
  version: "2.4.0",
  changes: ["Faster cold start", "Fixes the login redirect loop"]
};

export async function main(dir = ".omega/releases", release = RELEASE) {
  const tools = releaseTools(dir);
  const app = createOmega({ providers: [createProviderFromModel(MODEL)], tools });
  const run = await app.runWorkflow(releaseWorkflow, release);
  const { waiting } = run.output as { waiting: { nodeId: string; reason: string; input: string } };
  console.log(`${run.status} at ${waiting.nodeId}: ${waiting.reason}`);
  console.log(waiting.input);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
