// Keep a long conversation inside a token budget: before each run, fold the older turns of `history`
// into one summary message and keep the most recent turns verbatim.
import {
  agent,
  assembleOrganizedContext,
  createOmega,
  createProviderFromModel,
  estimateContextTokens,
  partitionForOrganizedCompaction,
  type Message
} from "@omega/core";

const BUDGET = 50; // estimated tokens of history to allow before compacting

export async function compact(
  history: Message[],
  summarize: (transcript: string) => Promise<string>
): Promise<Message[]> {
  const tokens = estimateContextTokens(history); // (1)
  if (tokens <= BUDGET) return history;
  const { priorSummary, toSummarize, recent } = partitionForOrganizedCompaction(history, 2); // (2)
  if (toSummarize.length === 0) return history;
  const transcript = [...(priorSummary ? [priorSummary] : []), ...toSummarize]
    .map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : "[media]"}`)
    .join("\n");
  const summary = await summarize(transcript); // (3)
  const compacted = assembleOrganizedContext({
    anchor: [],
    progressSummary: summary, // (4)
    recent
  });
  console.log(`compacted ${history.length} messages (${tokens} tokens) into ${compacted.length}`);
  return [...compacted];
}

export async function main() {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({ id: "helper", name: "Trip helper", instructions: "Answer in one sentence.", model }),
      agent({
        id: "summarizer",
        name: "Summarizer",
        instructions: "Summarise in one sentence.",
        model
      })
    ]
  });
  const chat = app.session({ id: "trip-4", agentId: "helper" });
  const summarize = async (text: string) => String((await app.run("summarizer", text)).content);

  let history: Message[] = [];
  const questions = [
    "My flight to Lisbon leaves at 07:40.",
    "I booked the Alfama hotel for three nights.",
    "When does my flight leave, and where am I staying?"
  ];
  for (const question of questions) {
    history = await compact(history, summarize);
    const result = await chat.run(question, { history });
    history = result.messages.filter((message) => message.role !== "system");
    console.log(`assistant: ${result.content}`);
  }
  return history;
}

if (process.argv[1] === import.meta.filename) await main();
