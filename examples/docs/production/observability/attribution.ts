// Save a run's output with its trace events, the file `omega attribute --trace` reads.
import { writeFile } from "node:fs/promises";
import { InMemoryMemoryStore, InMemoryTraceSink, runAgent } from "@omega/core";

const profileDesk = {
  id: "profile-desk",
  name: "Profile desk",
  instructions: "Answer briefly.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["session" as const], writeUserMessages: true }
};

export async function main(outFile = "run-output.json") {
  const trace = new InMemoryTraceSink();
  const memory = new InMemoryMemoryStore();
  const sessionId = "profile-1";
  await runAgent(profileDesk, { input: "My home city is Lisbon.", sessionId }, { trace, memory });
  const question = { input: "Which city do I live in?", sessionId };
  const output = await runAgent(profileDesk, question, { trace, memory });

  const traceEvents = await trace.list(output.traceId); // (1)
  await writeFile(outFile, JSON.stringify({ ...output, traceEvents }, null, 2)); // (2)
  return output;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
