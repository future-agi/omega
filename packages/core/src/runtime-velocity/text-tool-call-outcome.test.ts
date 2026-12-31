import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, ProviderRegistry } from "../models.js";
import { OmegaRuntime } from "../runtime.js";
import { ToolRegistry } from "../tools.js";
import { InMemoryTraceSink } from "../tracing.js";
import type { JsonObject, Message } from "../types.js";
import { stateCapsuleOf } from "./compaction-controller.js";

const agent = { id: "a", name: "A", instructions: "Work.", model: "m", tools: ["file_write"] };
const CALL =
  '<tool_call>{"name":"file_write","arguments":{"path":"a.ts","content":"x"}}</tool_call>';

/** Runs the agent on scripted Chat Completions messages; the last one repeats. */
async function run(replies: readonly JsonObject[]) {
  let asked = 0;
  let transcript: readonly Message[] = [];
  const written: JsonObject[] = [];
  const answer = (async () => {
    asked += 1;
    const message = { role: "assistant", ...replies[Math.min(asked, replies.length) - 1]! };
    return Response.json({ choices: [{ index: 0, message, finish_reason: "stop" }] });
  }) as typeof fetch;
  const tools = new ToolRegistry();
  tools.register({
    name: "file_write",
    description: "Writes a file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
    execute: (input) => {
      written.push(input);
      return { ok: true };
    },
  });
  const trace = new InMemoryTraceSink();
  const provider = new ChatCompletionsCompatibleProvider({
    id: "m",
    model: "m",
    baseUrl: "https://proxy.invalid/v1",
    apiKey: "test-key",
    fetch: answer,
  });
  const providers = new ProviderRegistry().register(provider);
  const runtime = new OmegaRuntime({ providers, tools, trace, maxTurns: 12, streaming: "off" });
  const output = await runtime
    .run(agent, { input: "Go." }, { onTurnCommitted: (turn) => void (transcript = turn.messages) })
    .catch((error: unknown) => error);
  const end = trace.events.find(({ kind }) => kind === "run.finished" || kind === "run.failed");
  return { asked, written, output, end, transcript };
}

describe("a run whose model writes its calls as text says how it ended", () => {
  it("fails as an empty reply when only markup came back after both corrections", async () => {
    const { output, end, written } = await run([{ content: CALL }]);
    expect(output).toBeInstanceOf(Error);
    expect(end).toMatchObject({ kind: "run.failed", data: { terminalOutcome: "empty_reply" } });
    expect(written).toEqual([]);
  });

  it("ends as an answer when words stood beside the markup", async () => {
    const { output, asked } = await run([{ content: `The file is fine.\n\n${CALL}` }]);
    expect(asked).toBe(3);
    expect(output).toMatchObject({ metadata: { terminalOutcome: "completed_with_output" } });
  });

  it("keeps a file written under another argument name in the record of the work", async () => {
    const args = JSON.stringify({ file_path: "src/a.ts", contents: "x" });
    const call = { id: "c1", type: "function", function: { name: "file_write", arguments: args } };
    const { written, transcript } = await run([
      { content: null, tool_calls: [call] },
      { content: "Done." },
    ]);
    expect(written).toMatchObject([{ path: "src/a.ts", content: "x" }]);
    expect(written[0]).not.toHaveProperty("file_path");
    expect(stateCapsuleOf("Go.", transcript).filesChanged).toEqual(["src/a.ts"]);
  });
});
