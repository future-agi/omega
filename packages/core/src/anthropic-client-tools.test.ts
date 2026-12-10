import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import {
  AnthropicMessagesProvider,
  createBaselineBashTools,
  createOmega,
  type AgentSpec,
  type AnthropicMessagesOptions,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelToolSchema
} from "./index.js";

// Anthropic's client-side bash tool on Anthropic Messages. Wire shapes follow the Claude docs "Bash tool": the tool is
// `{ "type": "bash_20250124", "name": "bash" }` with no input_schema and no beta header; Claude replies with a
// `tool_use` named `bash` whose input is `command` (required unless using `restart`) and optional `restart`; the client
// runs it and returns the output in a `tool_result`. `clientTools` is opt-in: it maps an Omega tool name to that type, so
// the call still runs as the Omega tool, through the same approval, permission and sandbox path.

const tool = (name: string): ModelToolSchema => ({ name, description: `The ${name} tool.`, inputSchema: { type: "object", properties: {} } });

const shell: ModelToolSchema = {
  name: "shell",
  description: "Run a bash command line.",
  inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false }
};
const notes: ModelToolSchema = { name: "notes.save", description: "Save a note.", inputSchema: { type: "object", properties: { id: { type: "string" } } } };

function request(tools: readonly ModelToolSchema[], messages?: Message[]): ModelRequest {
  return {
    agent: { id: "a", name: "A", instructions: "Help.", model: "test" },
    messages: messages ?? [{ role: "user", content: "list files" }],
    modalities: ["text"],
    tools: [...tools]
  };
}

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function turnEvents(blocks: readonly Record<string, unknown>[], stopReason: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [{ type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } }];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } });
  events.push({ type: "message_stop" });
  return events;
}

/** A provider on a scripted fetch: each request gets the next scripted turn (the last one repeats). */
function anthropic(options: Record<string, unknown> = {}, turns: Record<string, unknown>[][] = [[{ type: "text", text: "done" }]]) {
  const bodies: Record<string, unknown>[] = [];
  const bytes: string[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const serialized = String(init?.body);
    bytes.push(serialized);
    const body = JSON.parse(serialized) as Record<string, unknown>;
    bodies.push(body);
    const content = turns[Math.min(bodies.length - 1, turns.length - 1)]!;
    const stopReason = content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
    if (body.stream) return sse(turnEvents(content, stopReason));
    return Response.json({ id: "msg_1", model: "test", role: "assistant", content, stop_reason: stopReason, usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, fineGrainedToolStreaming: false, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options } as AnthropicMessagesOptions);
  return { provider, bodies, bytes };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input)) if (event.kind === "model.stream.completed") response = event.response;
  return response!;
}

const wireTools = (body: Record<string, unknown> | undefined) => body?.tools as Record<string, unknown>[] | undefined;
const bashOn = { clientTools: { shell: "bash_20250124" } };
// The option's values are the supported types only, so a typo is a compile error.
// @ts-expect-error "bash_2025" is not a client tool type
const typo: AnthropicMessagesOptions["clientTools"] = { shell: "bash_2025" };
void typo;
const BASH_CALL = [{ type: "tool_use", id: "toolu_01", name: "bash", input: { command: "echo hi > out.txt" } }];

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`Anthropic ${mode} client tools`, () => {
    it("(control) without clientTools the shell tool is a JSON-schema tool and the bytes match an unset option", async () => {
      const plain = anthropic();
      const unset = anthropic({ clientTools: undefined });
      await invoke(plain.provider, request([shell, notes]), stream);
      await invoke(unset.provider, request([shell, notes]), stream);
      expect(unset.bytes[0]).toBe(plain.bytes[0]);
      expect(wireTools(plain.bodies[0])![0]).toEqual({ name: "shell", description: shell.description, input_schema: shell.inputSchema });
      expect(plain.bytes[0]).not.toMatch(/bash_2025/);
    });

    it("sends the mapped tool as the typed bash tool with no schema, in place, and leaves the others alone", async () => {
      const { provider, bodies } = anthropic(bashOn);
      await invoke(provider, request([notes, shell]), stream);
      expect(wireTools(bodies[0])).toEqual([
        { name: "notes_save", description: notes.description, input_schema: notes.inputSchema },
        // A first request that offers tools caches its prefix: the last tool carries the breakpoint.
        { type: "bash_20250124", name: "bash", cache_control: { type: "ephemeral" } }
      ]);
    });

    it("sends the typed tool only when the request has the Omega tool", async () => {
      const { provider, bodies } = anthropic(bashOn);
      await invoke(provider, request([notes]), stream);
      expect(wireTools(bodies[0])!.map((entry) => entry.name)).toEqual(["notes_save"]);
    });

    it("returns a bash call under the Omega tool name with the input adapted (command kept, restart: false dropped)", async () => {
      const { provider } = anthropic(bashOn, [[{ type: "tool_use", id: "toolu_01", name: "bash", input: { command: "ls -la", restart: false } }]]);
      const response = await invoke(provider, request([shell]), stream);
      expect(response.toolCalls).toEqual([{ id: "toolu_01", name: "shell", arguments: { command: "ls -la" } }]);
    });

    it("keeps restart: true in the arguments, so shell's own input check refuses it", async () => {
      const { provider } = anthropic(bashOn, [[{ type: "tool_use", id: "toolu_01", name: "bash", input: { restart: true } }]]);
      const response = await invoke(provider, request([shell]), stream);
      expect(response.toolCalls).toEqual([{ id: "toolu_01", name: "shell", arguments: { restart: true } }]);
    });

    it("replays the call as the typed tool_use and adapts the shell result to the command's output", async () => {
      const { provider, bodies } = anthropic(bashOn);
      const messages: Message[] = [
        { role: "user", content: "run it" },
        { role: "assistant", content: "", toolCalls: [{ id: "toolu_01", name: "shell", arguments: { command: "ls" } }] },
        { role: "tool", name: "shell", toolCallId: "toolu_01", content: JSON.stringify({ exitCode: 0, timedOut: false, stdout: "a.txt\n", stderr: "" }) }
      ];
      await invoke(provider, request([shell], messages), stream);
      const sent = bodies[0]!.messages as { role: string; content: Record<string, unknown>[] }[];
      expect(sent[1]!.content).toEqual([{ type: "tool_use", id: "toolu_01", name: "bash", input: { command: "ls" } }]);
      expect(sent[2]!.content).toMatchObject([{ type: "tool_result", tool_use_id: "toolu_01", content: "a.txt\n" }]);
    });

    it("a failing command's result carries stderr and the exit code; other tools' results and plain text stay as they were", async () => {
      const { provider, bodies } = anthropic(bashOn);
      const failed = JSON.stringify({ exitCode: 2, timedOut: false, stdout: "", stderr: "ls: nope: No such file\n" });
      const noteResult = JSON.stringify({ ok: true, stdout: "not a command" });
      const messages: Message[] = [
        { role: "user", content: "go" },
        { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "shell", arguments: { command: "ls nope" } }, { id: "t2", name: "notes.save", arguments: {} }, { id: "t3", name: "shell", arguments: { command: "x" } }] },
        { role: "tool", name: "shell", toolCallId: "t1", content: failed },
        { role: "tool", name: "notes.save", toolCallId: "t2", content: noteResult },
        { role: "tool", name: "shell", toolCallId: "t3", content: "denied by policy" }
      ];
      await invoke(provider, request([shell, notes], messages), stream);
      const results = (bodies[0]!.messages as { content: Record<string, unknown>[] }[]).slice(2).map((m) => m.content[0]!.content);
      expect(results).toEqual(["ls: nope: No such file\n\n[exit code 2]", noteResult, "denied by policy"]);
    });

    it("refuses a request whose other tool would take the typed tool's wire name, naming both, before any request", async () => {
      const { provider, bodies } = anthropic(bashOn);
      const bash = tool("bash");
      await expect(invoke(provider, request([shell, bash]), stream)).rejects.toThrow(/"bash".*"shell".*wire name "bash"/s);
      expect(bodies).toHaveLength(0);
    });

    it("(control) a tool named bash is an ordinary tool without clientTools, and a mapped request without it is unchanged", async () => {
      const plain = anthropic();
      await invoke(plain.provider, request([shell, tool("bash")]), stream);
      expect(wireTools(plain.bodies[0])!.map((entry) => entry.name)).toEqual(["shell", "bash"]);
      const mapped = anthropic(bashOn);
      await invoke(mapped.provider, request([shell, notes]), stream);
      expect(wireTools(mapped.bodies[0])!.map((entry) => entry.name)).toEqual(["bash", "notes_save"]);
    });

    it("sends the command's output as the model would see a shell result: timeouts and network notes are kept, an unknown shape stays as it was", async () => {
      const { provider, bodies } = anthropic(bashOn);
      const timedOut = JSON.stringify({ exitCode: 1, timedOut: true, stdout: "partial\n", stderr: "", networkIsolation: { mode: "none" } });
      const other = JSON.stringify({ exitCode: 0, stdout: "x", stderr: "", redactions: 2 });
      const messages: Message[] = [
        { role: "user", content: "go" },
        { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "shell", arguments: { command: "sleep 9" } }, { id: "t2", name: "shell", arguments: { command: "y" } }] },
        { role: "tool", name: "shell", toolCallId: "t1", content: timedOut },
        { role: "tool", name: "shell", toolCallId: "t2", content: other }
      ];
      await invoke(provider, request([shell], messages), stream);
      const results = (bodies[0]!.messages as { content: Record<string, unknown>[] }[]).slice(2).map((m) => m.content[0]!.content);
      expect(results[0]).toBe('partial\n\n[timed out]\n[exit code 1]\n[network isolation: {"mode":"none"}]');
      expect(results[1]).toBe(other);
    });

    it("refuses a client tool type it does not know, and a non-object option", () => {
      expect(() => anthropic({ clientTools: { shell: "bash_19990101" } })).toThrow(/clientTools.*bash_20250124/);
      expect(() => anthropic({ clientTools: "bash" })).toThrow(/clientTools/);
    });
  });
}

describe("Anthropic client tools run through the Omega tool path", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omega-client-tools-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function runWith(approved: boolean) {
    const { provider, bodies } = anthropic(bashOn, [BASH_CALL, [{ type: "text", text: "done" }]]);
    const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "test", tools: ["shell"], sandbox: { mode: "local", root } };
    const approvals: string[] = [];
    const app = createOmega({
      providers: [provider], memory: new InMemoryMemoryStore(), tools: createBaselineBashTools(), agents: [agent], defaultAgent: "a",
      approveTool: (call) => { approvals.push(call.toolName); return { approved, reason: approved ? "ok" : "denied in test" }; }
    });
    await app.run("go");
    return { bodies, approvals };
  }

  it("a bash call is approved by the shell tool's own policy, then runs, and its output goes back as the tool_result", async () => {
    const { bodies, approvals } = await runWith(true);
    expect(approvals).toEqual(["shell"]);
    expect(existsSync(join(root, "out.txt"))).toBe(true);
    const sent = bodies[1]!.messages as { content: Record<string, unknown>[] }[];
    expect(sent.at(-1)!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_01" });
    expect(typeof sent.at(-1)!.content[0]!.content).toBe("string");
    // The model sees what a normal shell call shows it: the tool's own projection already dropped the evidence fields.
    expect(String(sent.at(-1)!.content[0]!.content)).not.toMatch(/commandLine|stdoutPreview|"exitCode"|evidence/);
  });

  it("a denied approval stays denied: the command does not run", async () => {
    const { bodies, approvals } = await runWith(false);
    expect(approvals).toEqual(["shell"]);
    expect(existsSync(join(root, "out.txt"))).toBe(false);
    const sent = bodies[1]!.messages as { content: Record<string, unknown>[] }[];
    expect(String(sent.at(-1)!.content[0]!.content)).not.toMatch(/exit code/);
  });
});
