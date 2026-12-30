// Tutorial "Summarize a week of feedback", step 1: a workflow that summarizes one feedback item.
// Its tool step calls runJson, which checks the reply against a Zod schema and repairs a bad one.
// Each step is a complete program that imports what the steps before it built.
import { readdir, readFile } from "node:fs/promises";
import {
  agent,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  structuredOutput,
  tool,
  toolStep,
  type AgentWorkflowRunOutput,
  type AgentWorkflowRunStatus,
  type ToolDefinition
} from "@future-agi/omega-core";
import { z } from "zod/v4";

/** The model every step uses: a `vendor:model` string, from the environment. */
export const MODEL = process.env.FEEDBACK_MODEL ?? "openai:gpt-6-luna";
/** The provider that serves MODEL, for every app the steps build. */
export const modelProvider = () => createProviderFromModel(MODEL);

/** One piece of feedback: its file name without `.txt`, and its text. */
export type Feedback = { id: string; text: string };

export async function readFeedback(dir = new URL("./feedback/", import.meta.url)) {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".txt")).sort();
  const read = async (name: string): Promise<Feedback> =>
    ({ id: name.slice(0, -4), text: (await readFile(new URL(name, dir), "utf8")).trim() });
  return Promise.all(names.map(read));
}

export const FeedbackSummary = z.object({
  sentiment: z.enum(["positive", "neutral", "negative"]),
  topics: z.array(z.string()).min(1).max(3),
  summary: z.string().max(120), // (1)
  urgent: z.boolean()
});
export type ItemSummary = z.infer<typeof FeedbackSummary> & { id: string };

export function summarizeTool(): ToolDefinition {
  const summarizer = agent({
    name: "Feedback summarizer",
    instructions:
      "Summarize one piece of customer feedback in one sentence. Mark it urgent only when the " +
      "customer has lost data or money, or cannot work.",
    model: MODEL,
    tools: []
  });
  const models = createOmega({ providers: [modelProvider()], agents: [summarizer] });
  const output = structuredOutput(FeedbackSummary, { jsonSchema: z.toJSONSchema(FeedbackSummary) });
  return tool({
    name: "summarize_feedback",
    description: "Summarize one feedback item as typed JSON.",
    inputSchema: { id: "string", text: "string" },
    execute: async ({ id, text }: Feedback): Promise<ItemSummary> => {
      const result = await models.runJson(text, { output }); // (2)
      return { id, ...result.value };
    }
  });
}

export const summarizeOne = defineWorkflow({
  name: "Summarize one item",
  outputNodeId: "result",
  steps: [
    inputStep(),
    toolStep("summarize", "summarize_feedback", { // (1)
      arguments: { id: "{{input.id}}", text: "{{input.text}}" }
    }),
    outputStep("result", { inputFrom: "nodes.summarize.content" })
  ]
});

/** The app every step runs its workflows on: the model, the summarize tool, and any other tools. */
export function feedbackApp(tools: readonly ToolDefinition[] = []) {
  return createOmega({
    providers: [modelProvider()],
    tools: [summarizeTool(), ...tools]
  });
}

/** Returns `run` if it ended one of `expected`; otherwise throws the run's own error. */
export function expectStatus(run: AgentWorkflowRunOutput, ...expected: AgentWorkflowRunStatus[]) {
  if (expected.includes(run.status)) return run;
  const error = (run.output as { error?: string } | null)?.error;
  if (error !== undefined) throw new Error(`The workflow run failed: ${error}`);
  throw new Error(`The workflow run ended ${run.status}, not ${expected.join(" or ")}.`);
}

export async function main(id = "fb-03") {
  const item = (await readFeedback()).find((feedback) => feedback.id === id)!;
  const run = await feedbackApp().runWorkflow(summarizeOne, item);
  const summary = expectStatus(run, "succeeded").output as ItemSummary; // (2)
  console.log(`${run.status}: ${summary.id} ${summary.sentiment}, urgent: ${summary.urgent}`);
  console.log(`topics: ${summary.topics.join(", ")}`);
  console.log(`summary: ${summary.summary}`);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
