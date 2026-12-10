// Stream one model call without an agent: streamModelResponse yields the events, and
// collectModelStream folds them into one response, handing each event to onEvent on the way.
import {
  collectModelStream,
  createProviderFromModel,
  isStreamingModelProvider,
  modelStreamEventToJson,
  streamModelResponse,
  type ModelRequest
} from "@omega/core";

export async function main(log: (line: string) => void = console.log) {
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const request: ModelRequest = {
    agent: { id: "writer", name: "Writer", instructions: "", model: provider.id },
    messages: [
      { role: "system", content: "Answer in one sentence." },
      { role: "user", content: "What is the capital of Portugal?" }
    ],
    tools: [],
    modalities: ["text"]
  };
  log(`streams natively: ${isStreamingModelProvider(provider)}`); // (1)

  const response = await collectModelStream(streamModelResponse(provider, request), { // (2)
    onEvent: (event) => {
      if (event.kind === "model.stream.raw") return;
      const { metadata, ...summary } = modelStreamEventToJson(event); // (3)
      log(JSON.stringify(summary));
    }
  });
  log(`content: ${response.content}`); // (4)
  return response;
}

if (process.argv[1] === import.meta.filename) await main();
