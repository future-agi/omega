import type { Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";

const SIDE_AGENTS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier", "chat-metacognition-monitor"]);
const SKEPTIC = 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

/** Plays the given tool calls one per model step, each built from what the earlier tools returned, then answers. */
/** The forge's codegen answer: a tool with one test that passes (port 4b: FORGE-STUB's forge adopts nothing it cannot test). */
const FORGED_REPLY_WITH_TEST = JSON.stringify({ code: "function send_notes(input) { return 'queued: ' + String(input.input); }", description: "Queues the text it is given.", tests: [{ name: "queues the text", input: { input: "x" }, assertion: "equals", expected: "queued: x" }], inputSchema: { input: { type: "string" } } });
export class ScriptedChatProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  forgeCodegenRequests = 0;
  adopted: string | undefined;
  lastToolResultText = "";
  private step = 0;
  private initial: Set<string> | undefined;
  constructor(readonly id: string, private readonly steps: readonly ((seen: string, provider: ScriptedChatProvider) => ToolCall)[]) {}
  private response(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.has(request.agent.id)) return { content: SKEPTIC };
    const text = (request.messages as readonly Message[]).map((message) => JSON.stringify(message.content)).join("\n");
    if (text.includes("tool-forging codegen engine")) {
      this.forgeCodegenRequests += 1;
      return { content: FORGED_REPLY_WITH_TEST };
    }
    if (request.tools.length === 0 || request.toolChoice === "none") return { content: "done" };
    const offered = request.tools.map((tool) => String(tool.name));
    this.initial ??= new Set(offered);
    this.adopted ??= offered.find((name) => !this.initial!.has(name));
    const toolTexts = (request.messages as readonly Message[]).filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content));
    const seen = toolTexts.join("\n");
    this.lastToolResultText = toolTexts.at(-1) ?? "";
    const step = this.steps[this.step];
    this.step += 1;
    return step === undefined ? { content: "FINAL ANSWER: done" } : { content: "", toolCalls: [step(seen, this)] };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}
