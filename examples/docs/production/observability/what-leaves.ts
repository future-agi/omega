// What leaves the process: a memory recall records the user's question in the local trace; the
// OTLP export carries the recall as a span, without the question.
import {
  CompositeTraceSink,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OtelEgressSink,
  runAgent
} from "@omega/core";

const profileDesk = {
  id: "profile-desk",
  name: "Profile desk",
  instructions: "Answer briefly.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["session" as const], writeUserMessages: true }
};

export async function main(collector = "http://localhost:4318") {
  const egress = new OtelEgressSink({ endpoint: collector });
  const local = new InMemoryTraceSink();
  const trace = new CompositeTraceSink([local, egress]);
  const memory = new InMemoryMemoryStore();
  const sessionId = "profile-1";

  const first = { input: "My passport number is ZX-4471.", sessionId };
  await runAgent(profileDesk, first, { trace, memory }); // (1)
  const second = await runAgent(
    profileDesk,
    { input: "Which passport number did I give you, ZX-4471?", sessionId },
    { trace, memory }
  );
  await egress.flush();
  egress.close();

  const events = await local.list(second.traceId);
  const recalled = events.find((event) => event.kind === "memory.recalled"); // (2)
  const inLocal = JSON.stringify(recalled?.data ?? {}).includes("ZX-4471");
  console.log(`memory.recalled in the local trace holds the number: ${inLocal ? "yes" : "no"}`);
  return { egress, recalled };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
