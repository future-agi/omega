import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agent, createOmega, runAgent, tool, AnthropicMessagesProvider,
  compileAgentBlueprint, createAgentBlueprintFromSpec, parseAgentBlueprint, parseAgentSpec,
  type AgentSpec, type Message, type ModelRequest
} from "./index.js";
import {
  registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests, secretValueSpellingsOf
} from "./provider-secret-mask.js";

// Synthetic fixtures and an injected fetch only; never collect the host's credential environment.
let savedEnvironment: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnvironment = process.env;
  process.env = Object.create(null) as NodeJS.ProcessEnv;
  resetKnownSecretValuesSourcesForTests();
});
afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
  process.env = savedEnvironment;
});

const READ_FILE = tool({
  name: "read_file",
  description: "Read the fixture file.",
  execute: () => ({ text: "fixture file text" })
});
const REPLY = {
  id: "msg_cache_optout", type: "message", role: "assistant", model: "claude-sonnet-5",
  content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 2 }
};
const STREAM_FRAMES = [
  { type: "message_start", message: { ...REPLY, content: [], stop_reason: null } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" }
];
// The runtime streams: a tool-first conversation needs the first streamed reply to be a tool call too.
const TOOL_STREAM_FRAMES = [
  { type: "message_start", message: { ...REPLY, content: [], stop_reason: null } },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "read_file", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } },
  { type: "message_stop" }
];

function provider(toolFirst = false, promptCaching?: boolean) {
  const sent: any[] = [];
  const serialized: string[] = [];
  const instance = new AnthropicMessagesProvider({
    id: "anthropic-cache-optout", model: "claude-sonnet-5",
    ...(promptCaching === undefined ? {} : { promptCaching }),
    baseUrl: "https://provider.example.invalid", authMode: "apiKey", token: () => "synthetic-auth-placeholder",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const raw = String(init?.body);
      const body = JSON.parse(raw);
      serialized.push(raw);
      sent.push(body);
      if (body.stream) {
        const frames = toolFirst && sent.length === 1 ? TOOL_STREAM_FRAMES : STREAM_FRAMES;
        return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
          status: 200, headers: { "content-type": "text/event-stream" }
        });
      }
      const reply = toolFirst && sent.length === 1
        ? { ...REPLY, content: [{ type: "tool_use", id: "t1", name: READ_FILE.name, input: {} }], stop_reason: "tool_use" }
        : REPLY;
      return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch
  });
  return { instance, sent, serialized };
}

const markers = (body: unknown): number => (JSON.stringify(body).match(/"cache_control"/g) ?? []).length;

describe("Anthropic caching through the public agent runtime", () => {
  it.each(["agent()", "blueprint round-trip", "blueprint compile independently"] as const)(
    "%s ignores Object.prototype.promptCaching and keeps second-request cache markers",
    async (path) => {
      const { instance, sent } = provider(true, true);
      const spec: AgentSpec = {
        id: "own-cache", name: "Own cache", instructions: "Read the file, then answer.",
        model: instance.id, tools: [READ_FILE.name]
      };
      // Prepare compile-only input BEFORE installing the inherited field, so a faulty
      // createAgentBlueprintFromSpec cannot mask an independent compile read regression.
      const cleanBlueprint = createAgentBlueprintFromSpec(spec);
      const previous = Object.getOwnPropertyDescriptor(Object.prototype, "promptCaching");
      Object.defineProperty(Object.prototype, "promptCaching", { configurable: true, writable: true, value: false });
      try {
        let runnable: AgentSpec;
        if (path === "agent()") {
          runnable = agent({
            name: spec.name, instructions: spec.instructions, model: instance.id, tools: [READ_FILE]
          }).spec;
        } else {
          const blueprint = path === "blueprint round-trip"
            ? parseAgentBlueprint(JSON.parse(JSON.stringify(createAgentBlueprintFromSpec(spec))))
            : cleanBlueprint;
          expect.soft(Object.hasOwn(blueprint.nodes.find((node) => node.kind === "agent")!.config!, "promptCaching")).toBe(false);
          const compiled = compileAgentBlueprint(blueprint);
          expect(compiled.issues.filter((issue) => issue.severity === "error")).toEqual([]);
          const { sandbox: _sandbox, ...withoutSandbox } = parseAgentSpec(compiled.agent);
          runnable = withoutSandbox as AgentSpec;
        }
        const result = await runAgent(runnable, "go", { providers: [instance], tools: [READ_FILE], maxTurns: 2 });
        expect(result.content).toBe("ok");
        expect(sent).toHaveLength(2);
        expect.soft(markers(sent[1])).toBe(3);
        expect(Object.hasOwn(runnable, "promptCaching")).toBe(false);
      } finally {
        if (previous === undefined) Reflect.deleteProperty(Object.prototype, "promptCaching");
        else Object.defineProperty(Object.prototype, "promptCaching", previous);
      }
    }
  );

  it("agent({ promptCaching: false }) sends no cache markers on the second runtime request", async () => {
    const { instance, sent } = provider(true);
    const defined = agent({
      name: "Cache opt-out", instructions: "Read the file, then answer.", model: instance.id,
      tools: [READ_FILE], promptCaching: false
    });
    const result = await createOmega({ providers: [instance], agents: [defined], maxTurns: 2 }).run("go");
    expect(result.content).toBe("ok");
    expect(sent).toHaveLength(2);
    expect(markers(sent[0])).toBe(0);
    expect(markers(sent[1])).toBe(0);
    expect(defined.spec.promptCaching).toBe(false);
  });

  it("runAgent(spec) preserves promptCaching: false on the second runtime request", async () => {
    const { instance, sent } = provider(true);
    const spec: AgentSpec = {
      id: "cache-optout", name: "Cache opt-out", instructions: "Read the file, then answer.",
      model: instance.id, tools: [READ_FILE.name], promptCaching: false
    };
    const result = await runAgent(spec, "go", { providers: [instance], tools: [READ_FILE], maxTurns: 2 });
    expect(result.content).toBe("ok");
    expect(sent).toHaveLength(2);
    expect(markers(sent[0])).toBe(0);
    expect(markers(sent[1])).toBe(0);
    expect(spec.promptCaching).toBe(false);
  });

  it("blueprint round-trip preserves promptCaching: false and sends no cache markers on the second runtime request", async () => {
    const { instance, sent } = provider(true);
    const spec: AgentSpec = {
      id: "blueprint-cache-optout", name: "Blueprint cache opt-out", instructions: "Read the file, then answer.",
      model: instance.id, tools: [READ_FILE.name], promptCaching: false
    };
    const blueprint = parseAgentBlueprint(JSON.parse(JSON.stringify(createAgentBlueprintFromSpec(spec))));
    expect(blueprint.nodes.find((node) => node.kind === "agent")?.config?.promptCaching).toBe(false);
    const compiled = compileAgentBlueprint(blueprint);
    expect(compiled.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    const roundTripped = parseAgentSpec(compiled.agent);
    expect(roundTripped.promptCaching).toBe(false);

    // The compiled blueprint carries a default sandbox; this test is about promptCaching, so run without it (no Docker here).
    const { sandbox: _sandbox, ...runnable } = roundTripped as AgentSpec & { sandbox?: unknown };
    const result = await runAgent(runnable as AgentSpec, "go", { providers: [instance], tools: [READ_FILE], maxTurns: 2 });
    expect(result.content).toBe("ok");
    expect(sent).toHaveLength(2);
    expect(markers(sent[0])).toBe(0);
    expect(markers(sent[1])).toBe(0);
  });

  it("blueprint round-trip leaves absent promptCaching absent and retains default caching", async () => {
    const { instance, sent } = provider(true);
    const spec: AgentSpec = {
      id: "blueprint-default-cache", name: "Blueprint default cache", instructions: "Read the file, then answer.",
      model: instance.id, tools: [READ_FILE.name]
    };
    const blueprint = createAgentBlueprintFromSpec(spec);
    const agentConfig = blueprint.nodes.find((node) => node.kind === "agent")!.config!;
    expect(Object.hasOwn(agentConfig, "promptCaching")).toBe(false);
    const parsed = parseAgentBlueprint(JSON.parse(JSON.stringify(blueprint)));
    expect(Object.hasOwn(parsed.nodes.find((node) => node.kind === "agent")!.config!, "promptCaching")).toBe(false);
    const compiled = compileAgentBlueprint(parsed);
    expect(compiled.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(Object.hasOwn(compiled.agent!, "promptCaching")).toBe(false);
    const roundTripped = parseAgentSpec(compiled.agent);
    expect(Object.hasOwn(roundTripped, "promptCaching")).toBe(false);

    // The compiled blueprint carries a default sandbox; this test is about promptCaching, so run without it (no Docker here).
    const { sandbox: _sandbox, ...runnable } = roundTripped as AgentSpec & { sandbox?: unknown };
    const result = await runAgent(runnable as AgentSpec, "go", { providers: [instance], tools: [READ_FILE], maxTurns: 2 });
    expect(result.content).toBe("ok");
    expect(sent).toHaveLength(2);
    // The first request offers tools (an agent loop), so it is marked too.
    expect(markers(sent[0])).toBe(3);
    expect(markers(sent[1])).toBe(3);
  });

  it("agent() without promptCaching still marks the second runtime request", async () => {
    const { instance, sent } = provider(true);
    const defined = agent({
      name: "Default cache", instructions: "Read the file, then answer.", model: instance.id, tools: [READ_FILE]
    });
    const result = await createOmega({ providers: [instance], agents: [defined], maxTurns: 2 }).run("go");
    expect(result.content).toBe("ok");
    expect(sent).toHaveLength(2);
    // The first request offers tools (an agent loop), so it is marked too.
    expect(markers(sent[0])).toBe(3);
    expect(markers(sent[1])).toBe(3);
    expect(Object.hasOwn(defined.spec, "promptCaching")).toBe(false);
  });
});

const hint = (content: Message["content"], role: "system" | "developer" = "system"): Message =>
  ({ role, content, metadata: { omegaTurnHint: true } });

function hintRequest(hints: readonly Message[]): ModelRequest {
  return {
    agent: { id: "hint-agent", name: "Hint agent", instructions: "test", model: "anthropic-cache-optout" },
    messages: [
      { role: "system", content: "Read the fixture file." },
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: READ_FILE.name, arguments: {} }] },
      { role: "tool", name: READ_FILE.name, toolCallId: "t1", content: "fixture file text" },
      ...hints
    ],
    tools: [READ_FILE], modalities: ["text"]
  };
}

async function dispatch(instance: AnthropicMessagesProvider, request: ModelRequest, mode: "generate" | "stream") {
  if (mode === "generate") {
    expect((await instance.generate(request)).content).toBe("ok");
  } else {
    const events = [];
    for await (const event of instance.stream(request)) events.push(event);
    expect(events.at(-1)).toMatchObject({ kind: "model.stream.completed", response: { content: "ok" } });
  }
}

// Sonnet 5 uses the fallback reminder rather than mid-conversation system entries.
describe("Anthropic fallback reminder composition masking", () => {
  it.each(["generate", "stream"] as const)("masks a spelling formed by consecutive kept hints using the bound snapshot in %s", async (mode) => {
    const pieces = ["synthetic-hint-left", "synthetic-hint-right"];
    const spelling = pieces.join("\n\n");
    let reads = 0;
    registerKnownSecretValuesSource(() => ++reads === 1 ? [spelling] : []);
    const request = hintRequest([hint(pieces[0]!), hint(pieces[1]!, "developer")]);
    const { instance, sent, serialized } = provider();
    await dispatch(instance, request, mode);
    expect(sent).toHaveLength(1);
    expect(reads).toBe(1);
    const reminder = sent[0].messages.at(-1).content.at(-1);
    expect(reminder).toEqual({ type: "text", text: "<system-reminder>\n[redacted]\n</system-reminder>" });
    for (const variant of secretValueSpellingsOf(spelling)) {
      expect(serialized[0]).not.toContain(variant);
      expect(reminder.text).not.toContain(variant);
    }
    expect(request.messages.slice(-2).map((message) => message.content)).toEqual(pieces);
  });

  it.each(["generate", "stream"] as const)("masks a spelling formed with the fallback reminder wrapper in %s", async (mode) => {
    const left = "ordinary hint";
    const right = "synthetic-wrapper-tail";
    const spelling = `${right}\n</system-reminder>`;
    registerKnownSecretValuesSource(() => [spelling]);
    const { instance, sent, serialized } = provider();
    await dispatch(instance, hintRequest([hint(left), hint(right)]), mode);
    expect(sent).toHaveLength(1);
    const reminder = sent[0].messages.at(-1).content.at(-1);
    expect(reminder).toEqual({ type: "text", text: `<system-reminder>\n${left}\n\n[redacted]` });
    for (const variant of secretValueSpellingsOf(spelling)) {
      expect(serialized[0]).not.toContain(variant);
      expect(reminder.text).not.toContain(variant);
    }
  });

  it.each(["generate", "stream"] as const)("preserves event schema-key exclusions when composing fallback hints in %s", async (mode) => {
    const key = ["synthetic", "hint", "schema", "key"].join("-");
    registerKnownSecretValuesSource(() => [key]);
    const { instance, sent } = provider();
    await dispatch(instance, hintRequest([
      hint([{ type: "event", name: "hint-event", payload: { [key]: 17 } }]),
      hint(`literal key: ${key}`, "developer")
    ]), mode);
    expect(sent).toHaveLength(1);
    expect(sent[0].messages.at(-1).content.at(-1)).toEqual({
      type: "text", text: `<system-reminder>\nhint-event: {"${key}":17}\n\nliteral key: [redacted]\n</system-reminder>`
    });
  });
});
