// AttributeRunInput: attributeRun ranks what a bad answer depended on. The candidates come from the
// memory reads, skill adapter uses and route decisions you pass; the output only adds its recalls.
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  attributeRun,
  extractMemoryReadsFromTrace,
  runAgent,
  type AgentSpec
} from "@omega/core";

const spec: AgentSpec = {
  id: "profile-desk",
  name: "Profile desk",
  instructions: "Answer briefly.",
  model: "echo",
  memory: { enabled: true, scopes: ["session"], writeUserMessages: true }
};

export async function main() {
  const trace = new InMemoryTraceSink();
  const memory = new InMemoryMemoryStore();
  const sessionId = "profile-1";
  await runAgent(spec, { input: "My home city is Lisbon.", sessionId }, { trace, memory });
  const question = { input: "Which city do I live in?", sessionId };
  const bad = await runAgent(spec, question, { trace, memory });
  const traceEvents = await trace.list(bad.traceId);

  const attribution = attributeRun({
    output: bad, // (1)
    attributedAt: "2026-09-25T06:00:00.000Z", // (2)
    memoryReads: extractMemoryReadsFromTrace(traceEvents), // (3)
    skillAdapterUses: [{ eventId: "evt-7", name: "geo-lookup", version: "3", errorResult: true }],
    routeDecisions: [
      { eventId: "evt-8", routeId: "cheap-route", selectedModel: "small", priorModelRef: "large" }
    ],
    metadata: { ticket: "SUP-88" } // (4)
  });
  const bare = attributeRun({ output: bad, traceEvents }); // (5)
  return { bad, attribution, bare };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
