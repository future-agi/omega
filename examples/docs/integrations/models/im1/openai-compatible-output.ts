// The "What the server receives" block: starts a Chat Completions server on 127.0.0.1, runs
// openai-compatible.ts against it, and prints the request the server got and the answer.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { startChatServer } from "./local-server.ts";
import { main as example } from "./openai-compatible.ts";

export async function main(): Promise<string[]> {
  const server = await startChatServer([{ text: "Lisbon is the capital of Portugal." }]);
  const print = console.log;
  console.log = () => {};
  try {
    const result = await example(server.baseUrl);
    const lines = server.requests.flatMap((request) => {
      const messages = (request.body.messages as { role: string; content: string }[]).map((m) => `${m.role}: ${m.content}`);
      return [
        `POST ${request.path}`,
        `  authorization: ${request.headers.authorization ?? "(none)"}`,
        `  body: model ${request.body.model}, stream ${request.body.stream}, stream_options ${JSON.stringify(request.body.stream_options)}`,
        ...messages.map((message) => `  ${message}`)
      ];
    });
    return [...lines, `answer: ${result.content}`, `usage: ${result.usage?.inputTokens} input and ${result.usage?.outputTokens} output tokens`];
  } finally {
    console.log = print;
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
