// What an adapter accepts and how it answers, on integrations/models/bring-your-own-provider: images
// in the request and in tool results, and a streamed answer.
import { messageToText, runAgent, tool, type ModelRequest } from "@omega/core";
import { createOmegaModelProviderAdapter } from "@omega/model-provider-adapter";

/** The client SDK of a vision model service that can stream its answer. */
export interface VisionClient {
  answerStream(prompt: string, images: number): AsyncIterable<string>;
}

const images = (request: ModelRequest) =>
  request.messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content))
    .filter((part) => part.type === "image").length;

export function visionModel(client: VisionClient) {
  const prompt = (request: ModelRequest) => messageToText(request.messages.at(-1));
  return createOmegaModelProviderAdapter({
    id: "acme:vision-1",
    supports: ["text", "image"], // (1)
    toolResultMedia: ["image"], // (2)
    async generate({ request }) {
      let text = "";
      const chunks = client.answerStream(prompt(request), images(request));
      for await (const chunk of chunks) text += chunk;
      return { content: text };
    },
    async *stream({ request }) { // (3)
      let text = "";
      for await (const chunk of client.answerStream(prompt(request), images(request))) {
        text += chunk;
        yield { kind: "model.stream.delta", content: chunk };
      }
      yield { kind: "model.stream.completed", response: { content: text } };
    }
  });
}

export const screenshot = tool({
  name: "take_screenshot",
  description: "A screenshot of the status dashboard.",
  annotations: { resultMedia: ["image"] }, // (4)
  execute: () => ({ captured: true })
});

export async function main(client: VisionClient, onText: (text: string) => void) {
  const model = visionModel(client);
  return runAgent(
    {
      name: "Checker",
      instructions: "Describe the dashboard.",
      model: model.id,
      tools: [screenshot]
    },
    "Is the dashboard green?",
    {
      providers: [model],
      run: {
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.delta") onText(String(event.content));
        }
      }
    }
  );
}
