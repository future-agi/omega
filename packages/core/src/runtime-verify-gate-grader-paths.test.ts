// Deterministic runtime evidence for the strict verify gate's no-entry-point fallback against grader paths: a policy that
// found no entry point takes the any-successful-command fallback only while `graderPathsAbsent()` is true. A fake policy, a
// scripted provider and fixture tools only.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, VERIFY_GATE_NUDGE_TEXT,
  type AgentSpec, type JsonObject, type Message, type ModelRequest, type ModelResponse, type ToolCall, type ToolDefinition
} from "./index.js";

const done: ModelResponse = { content: "Done." };
const toolCall = (name: string, args: JsonObject = {}, id = name): ToolCall => ({ id, name, arguments: args });
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const tool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Fixture", inputSchema: { type: "object" }, execute, annotations: { approval: { mode: "never" } }
});

/** A change, a successful command that is not a project check, then finishes. */
const SCRIPT: readonly ModelResponse[] = [turn(toolCall("file_write")), turn(toolCall("shell")), done, done];

async function run(policy: Record<string, unknown>) {
  const requests: ModelRequest[] = [];
  const tools = new ToolRegistry({ validateInput: true });
  tools.register(tool("file_write", () => ({ written: true })));
  tools.register(tool("shell", () => ({ exitCode: 0, timedOut: false, stdout: "listed\n", stderr: "" })));
  const provider = { id: "gate-grader-script", supports: ["text"] as const, async generate(request: ModelRequest) {
    requests.push({ ...request, messages: [...request.messages] });
    const response = SCRIPT[requests.length - 1];
    if (response === undefined) throw new Error("Unexpected provider request");
    return response;
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace: new InMemoryTraceSink(), maxTurns: 16 });
  const spec: AgentSpec = { id: "gate-grader", name: "Gate", instructions: "Do the task", model: provider.id, tools: ["file_write", "shell"], sandbox: { mode: "none" } };
  const output = await runtime.run(spec, { input: "Do the task", sessionId: "gate-grader" }, { verifyGate: policy as never });
  const reminders = (requests.at(-1)?.messages ?? []).filter((message: Message) => message.role === "user" && message.content === VERIFY_GATE_NUDGE_TEXT);
  return { output, requests, reminders };
}

const noEntryPoint = { invokesEntryPoint: () => false, entryPointsFound: () => false, testsRan: () => true };

describe("strict verify gate: the no-entry-point fallback and grader paths", () => {
  it("with no entry point and a grader path present, a successful non-test command does not clear the gate: the finish is sent back", async () => {
    const { output, requests, reminders } = await run({ ...noEntryPoint, graderPathsAbsent: () => false });
    expect(requests).toHaveLength(4);
    expect(reminders).toHaveLength(1);
    expect(output.verifyGate).toMatchObject({ fallback: false, graderPathsAbsent: false, qualifyingChecks: 0, nudges: 1, overridden: 1 });
  });

  it("with no entry point and no grader path, a successful command clears the gate through the fallback", async () => {
    const { output, requests, reminders } = await run({ ...noEntryPoint, graderPathsAbsent: () => true });
    expect(requests).toHaveLength(3);
    expect(reminders).toHaveLength(0);
    expect(output.verifyGate).toMatchObject({ fallback: true, graderPathsAbsent: true, nudges: 0, overridden: 0 });
  });
});
