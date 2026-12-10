// The runtime's `streaming` option decides how model calls are made: "auto" streams when the
// provider can, "off" never streams, "required" refuses a provider that cannot.
import { runAgent, type RuntimeStreamingMode } from "@omega/core";

export async function main(streaming: RuntimeStreamingMode, model = "openai:gpt-4o-mini") {
  const kinds: string[] = [];
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model },
    "What is the capital of Portugal?",
    {
      streaming, // (1)
      run: { onModelStreamEvent: (event) => { kinds.push(event.kind); } }
    }
  );
  return { content: result.content, kinds };
}

if (process.argv[1] === import.meta.filename) {
  console.log(await main((process.argv[2] ?? "auto") as RuntimeStreamingMode));
}
