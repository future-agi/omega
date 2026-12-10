// A weekly feedback digest as a workflow: summarize each note (three at a time), write the digest, and
// check that it cites every note. With no key a scripted model plays the summarizer and the writer.
import { agentStep, createOmega, defineWorkflow, inputStep, mapStep, outputStep, runAgent, tool, toolStep } from "@omega/core";
import { liveOrScripted } from "@omega/core/testing";

export interface Feedback { readonly id: string; readonly text: string }
export interface ItemSummary { id: string; sentiment: string; topics: string[]; summary: string; urgent: boolean }

export const FEEDBACK: readonly Feedback[] = [
  { id: "fb-01", text: "The new dark mode is great for my late shifts." },
  { id: "fb-02", text: "CSV export stops at 1,000 rows, so I split my reports by hand." },
  { id: "fb-03", text: "Since Tuesday's update two of our projects show zero tasks, for everyone on the team. We had about 300 tasks in them." },
  { id: "fb-04", text: "I set up a workspace in ten minutes thanks to the onboarding checklist." },
  { id: "fb-05", text: "Search takes about 8 seconds on our largest project." },
  { id: "fb-06", text: "Could you add keyboard shortcuts to move tasks between columns?" },
  { id: "fb-07", text: "You charged us twice for the March invoice. Please refund one." },
  { id: "fb-08", text: "The mobile app finally works offline and syncs when I reconnect." },
  { id: "fb-09", text: "Due dates show a day early for our team in Sydney." },
  { id: "fb-10", text: "The redesign looks cleaner, but I cannot find the archive button." }
];

/** What a careful model says about each note: sentiment, topics, one line, urgent or not. */
const SUMMARIES: Record<string, Omit<ItemSummary, "id">> = {
  "fb-01": { sentiment: "positive", topics: ["dark mode"], summary: "Likes the new dark mode for late shifts.", urgent: false },
  "fb-02": { sentiment: "negative", topics: ["export"], summary: "CSV export stops at 1,000 rows, so reports are split by hand.", urgent: false },
  "fb-03": { sentiment: "negative", topics: ["data loss", "update"], summary: "Two projects lost all their tasks after Tuesday's update.", urgent: true },
  "fb-04": { sentiment: "positive", topics: ["onboarding"], summary: "Set up a workspace in ten minutes with the onboarding checklist.", urgent: false },
  "fb-05": { sentiment: "negative", topics: ["search"], summary: "Search takes about 8 seconds on large projects.", urgent: false },
  "fb-06": { sentiment: "neutral", topics: ["shortcuts"], summary: "Asks for keyboard shortcuts to move tasks between columns.", urgent: false },
  "fb-07": { sentiment: "negative", topics: ["billing"], summary: "Charged twice for the March invoice; wants one refunded.", urgent: true },
  "fb-08": { sentiment: "positive", topics: ["mobile", "offline"], summary: "The mobile app now works offline and syncs on reconnect.", urgent: false },
  "fb-09": { sentiment: "negative", topics: ["time zones"], summary: "Due dates show a day early for the team in Sydney.", urgent: false },
  "fb-10": { sentiment: "neutral", topics: ["navigation"], summary: "Finds the redesign cleaner but cannot find the archive button.", urgent: false }
};
const DIGEST = [
  "Act now: two projects lost all their tasks after Tuesday's update [fb-03], and a customer was charged twice for March [fb-07].",
  "Slow or limited: search takes about 8 seconds [fb-05], and CSV export stops at 1,000 rows [fb-02].",
  "Bugs: due dates show a day early in Sydney [fb-09].",
  "Asked for: shortcuts [fb-06], and an easier archive button [fb-10].",
  "Liked: dark mode [fb-01], ten-minute onboarding [fb-04] and offline mobile [fb-08]."
].join("\n");

const userText = (request: { messages: { role: string; content: unknown }[] }) => String(request.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");

export function createModel() {
  const tried = new Set<string>();
  const respond = (request: { messages: { role: string; content: unknown }[] }) => {
    const text = userText(request);
    if (text.startsWith("This week's feedback summaries")) return { content: DIGEST };
    const note = FEEDBACK.find((entry) => text.includes(entry.text));
    if (!note) return { content: "{}" };
    const first = !tried.has(note.id);
    tried.add(note.id);
    // fb-03's first reply is a summary over 120 characters; the repair turn fixes it.
    if (note.id === "fb-03" && first) return { content: JSON.stringify({ ...SUMMARIES["fb-03"], summary: "Since Tuesday's update, two of the customer's projects show zero tasks for everyone on the team, although they held about 300 tasks between them before the update." }) };
    return { content: JSON.stringify(SUMMARIES[note.id]) };
  };
  return liveOrScripted({ maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 30), scripted: { id: "scripted-feedback", turns: Array.from({ length: 60 }, () => respond) } });
}

/** The problems with a summary, or none. */
export function validate(value: any): string[] {
  const problems: string[] = [];
  if (!["positive", "neutral", "negative"].includes(value?.sentiment)) problems.push("sentiment must be positive, neutral or negative");
  if (!Array.isArray(value?.topics) || value.topics.length < 1 || value.topics.length > 3) problems.push("topics must list one to three items");
  if (typeof value?.summary !== "string" || value.summary.length > 120) problems.push("summary must be a string of at most 120 characters");
  if (typeof value?.urgent !== "boolean") problems.push("urgent must be true or false");
  return problems;
}

export const repairs: string[] = [];

export function summarizeTool(model: ReturnType<typeof createModel>) {
  return tool({
    name: "summarize_feedback",
    description: "Summarize one feedback note as JSON: sentiment, topics, summary, urgent.",
    inputSchema: { id: "string", text: "string" },
    execute: async ({ id, text }: { id: string; text: string }): Promise<any> => {
      const summarizer = { id: "summarizer", name: "Feedback summarizer", instructions: "Summarize one piece of customer feedback as JSON with sentiment, topics (1 to 3), summary (at most 120 characters) and urgent. Mark urgent only when the customer lost data or money.", model: model.id, tools: [] };
      let input = text;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const parsed = (await createOmega({ providers: [model], agents: [summarizer] }).runJson<any>("summarizer", input)).value;
        const problems = validate(parsed);
        if (problems.length === 0) return { id, ...parsed };
        repairs.push(`${id}: ${problems.join("; ")}`);
        input = `${text}\n\nYour last reply broke these rules: ${problems.join("; ")}. Reply again with JSON that follows them.`;
      }
      throw new Error(`${id}: the summary still broke the rules after one repair.`);
    }
  });
}

export const summarizeOne = defineWorkflow({
  name: "Summarize one item",
  outputNodeId: "result",
  steps: [inputStep(), toolStep("summarize", "summarize_feedback", { arguments: { id: "{{input.id}}", text: "{{input.text}}" } }), outputStep("result", { inputFrom: "nodes.summarize.content" })]
});

export function weeklyDigest(modelId: string) {
  return defineWorkflow({
    name: "Weekly feedback digest",
    outputNodeId: "result",
    steps: [
      inputStep(),
      mapStep("summaries", summarizeOne, { inputFrom: "input.items", maxConcurrency: 3 }),
      agentStep("digest", { id: "digest-writer", name: "Digest writer", instructions: "Write the team's weekly digest from the item summaries: at most five lines, urgent items first. Group related notes on one line, and make sure every note is cited: each line ends with the ids of its items in brackets, such as [fb-03, fb-07].", model: modelId, tools: [] }, { input: "This week's feedback summaries: {{nodes.summaries}}", inline: true }),
      outputStep("result", { input: { summaries: "{{nodes.summaries}}", digest: "{{nodes.digest.content}}" } })
    ]
  });
}

/** The ids the digest cites that name no note, and the notes it leaves out. */
export function checkCitations(summaries: ItemSummary[], digest: string) {
  const cited = new Set([...digest.matchAll(/fb-\d+/g)].map((match) => match[0]));
  const known = new Set(summaries.map((entry) => entry.id));
  return { unknown: [...cited].filter((id) => !known.has(id)), missing: [...known].filter((id) => !cited.has(id)) };
}

/** The exit code of a run: 0 when the digest cites every note and no unknown one, else 1 (the hub contract). */
export const exitCodeFor = (citations: { readonly unknown: readonly string[]; readonly missing: readonly string[] }): number =>
  citations.unknown.length === 0 && citations.missing.length === 0 ? 0 : 1;

export async function run(items: readonly Feedback[] = FEEDBACK) {
  const model = createModel();
  const app = createOmega({ providers: [model], tools: [summarizeTool(model)] });
  const result = await app.runWorkflow(weeklyDigest(model.id), { items: items.map((item) => ({ ...item })) });
  if (result.status !== "succeeded") throw new Error(`The workflow ended ${result.status}: ${JSON.stringify(result.output)}`);
  const { summaries, digest } = result.output as unknown as { summaries: ItemSummary[]; digest: string };
  return { summaries, digest, citations: checkCitations(summaries, digest) };
}

if (process.argv[1] === import.meta.filename) {
  const { summaries, digest, citations } = await run();
  for (const item of summaries) console.log(`${item.id} ${item.sentiment.padEnd(8)} ${item.urgent ? "URGENT " : ""}${item.summary}`);
  for (const problem of repairs) console.log(`repaired: ${problem}`);
  console.log("digest:");
  console.log(digest);
  console.log(`cites an unknown note: ${citations.unknown.length}; leaves a note out: ${citations.missing.length}`);
  process.exitCode = exitCodeFor(citations);
}
