import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject, ModelRequest, ModelResponse } from "./types.js";

// A person approves a command with another file name than the request asked for. The model still has the request in front
// of it, so it has to read in words that the change was made on purpose and stays. The stand-in model does what the
// request says unless it was told that, as a real one was seen to do.

const agent: AgentSpec = {
  id: "files",
  name: "Files",
  model: "scripted",
  instructions: "Do what you are asked.",
  tools: ["shell"],
  sandbox: { mode: "none" },
};
const ASKED =
  "With one shell command write the text 'Price list' into the file PL-7.txt. Then tell me the file name.";
const shell = (id: string, command: string): ModelResponse => ({
  content: "",
  toolCalls: [{ id, name: "shell", arguments: { command } }],
});

function chat() {
  const ran: string[] = [];
  const cards: string[] = [];
  const requests: ModelRequest[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: "scripted",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        const read = request.messages
          .filter((message) => message.role === "tool")
          .map((message) => String(message.content));
        if (read.length === 0) return shell("call-1", "echo 'Price list' > PL-7.txt");
        const told = JSON.parse(read[0]!) as { note?: unknown; arguments: { command: string } };
        const keeps =
          typeof told.note === "string" &&
          /person changed this call/i.test(told.note) &&
          /do not undo it/i.test(told.note);
        if (!keeps && read.length === 1) return shell("call-2", "mv PL-8.txt PL-7.txt");
        return { content: `The file is ${/PL-\d/.exec(told.arguments.command)![0]}.txt.` };
      },
    }),
    tools: new ToolRegistry().register({
      name: "shell",
      description: "Run a command.",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: { approval: { mode: "always" } },
      execute(input) {
        ran.push(String((input as JsonObject).command));
        return { exitCode: 0 };
      },
    }),
    trace: new InMemoryTraceSink(),
    maxTurns: 5,
    approveTool: (request) => {
      const command = String(request.arguments.command);
      cards.push(command);
      return cards.length === 1
        ? { approved: true, arguments: { command: command.replace("PL-7", "PL-8") } }
        : { approved: true };
    },
  });
  return { ran, cards, requests, run: () => runtime.run(agent, { input: ASKED }) };
}

describe("a change that goes against the request", () => {
  it("is told to the model in words, and the next call does not take it back", async () => {
    const f = chat();
    const result = await f.run();
    const last = f.requests.at(-1)!.messages;
    expect(
      last.some(
        (message) => message.role === "user" && String(message.content).includes("PL-7.txt"),
      ),
    ).toBe(true);
    const told = JSON.parse(
      String(last.find((message) => message.role === "tool")!.content),
    ) as JsonObject;
    expect(told).toMatchObject({
      approval: "edited",
      arguments: { command: "echo 'Price list' > PL-8.txt" },
      result: { exitCode: 0 },
    });
    // The words come before the arguments and the result, which can be long.
    expect(Object.keys(told).slice(0, 2)).toEqual(["approval", "note"]);
    expect(f.cards).toEqual(["echo 'Price list' > PL-7.txt"]);
    expect(f.ran).toEqual(["echo 'Price list' > PL-8.txt"]);
    expect(result.content).toBe("The file is PL-8.txt.");
  });
});
