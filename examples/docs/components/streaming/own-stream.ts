// A provider you write can stream: give it a stream() that yields delta events and ends with a
// completed event carrying the whole response. The runtime adds the started event.
import { messageToText, runAgent, type ModelProvider, type ModelRequest } from "@omega/core";

const reply = (request: ModelRequest) =>
  `You said: ${messageToText(request.messages.at(-1))}`;

export const typist: ModelProvider = {
  id: "typist",
  supports: ["text"],
  async generate(request) {
    return { content: reply(request) };
  },
  async *stream(request) { // (1)
    const words = reply(request).split(" ");
    for (const [index, word] of words.entries()) {
      yield { kind: "model.stream.delta", content: index === 0 ? word : ` ${word}` }; // (2)
    }
    yield { kind: "model.stream.completed", response: { content: words.join(" ") } }; // (3)
  }
};

export async function main(write: (text: string) => void = (text) => process.stdout.write(text)) {
  return runAgent(
    { name: "Echoer", instructions: "Repeat.", model: typist.id },
    "hello streaming world",
    {
      providers: [typist],
      run: {
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.delta") write(String(event.content));
        }
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
