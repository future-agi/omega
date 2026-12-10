// RunAgentOptions: `streaming`. "auto" streams when the provider can; "off" always makes one plain
// request per call, so stream callbacks receive nothing.
import { runAgent, type ModelStreamEvent } from "@omega/core";

export async function main() {
  const support = {
    name: "Support",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini"
  };
  const deltas: string[] = [];
  const onModelStreamEvent = (event: ModelStreamEvent) => {
    if (event.kind === "model.stream.delta" && typeof event.content === "string") {
      deltas.push(event.content);
    }
  };

  const question = "Where is order A-1042?";
  const streamed = await runAgent(support, question, { run: { onModelStreamEvent } }); // (1)
  const deltasWhenStreamed = deltas.splice(0);
  const plain = await runAgent(support, question, {
    streaming: "off", // (2)
    run: { onModelStreamEvent }
  });
  return { streamed, plain, deltasWhenStreamed, deltasWhenOff: deltas };
}

if (process.argv[1] === import.meta.filename) await main();
