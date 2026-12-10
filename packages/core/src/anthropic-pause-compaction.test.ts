import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest, type ModelToolSchema } from "./index.js";

// Compaction ("Compaction at a token threshold"): the `compaction` block of a turn goes back first and unchanged. A turn
// that stopped with pause_turn keeps its content under the paused key, so the compaction block must be found there too
// whenever the paused turn is not sent unchanged (mid-history, a dropped tail chain, or a turn with no text).

type Block = Record<string, unknown>;
const SUMMARY = "Summary of the earlier work.";
const COMPACTION: Block = { type: "compaction", content: SUMMARY };
const SEARCH_USE: Block = { type: "server_tool_use", id: "srvtoolu_01", name: "tool_search_tool_regex", input: { pattern: "archive" } };
const WEB_USE: Block = { type: "server_tool_use", id: "srvtoolu_02", name: "web_search", input: { query: "x" } };
const PAUSED: Block[] = [COMPACTION, { type: "text", text: "Let me search. " }, SEARCH_USE];
const OTHER: Block[] = [{ type: "text", text: "And the web. " }, WEB_USE];
const COMPACTION_ONLY: Block[] = [COMPACTION, SEARCH_USE];

const tools: ModelToolSchema[] = [
  { name: "records.lookup", description: "Look up a record.", inputSchema: { type: "object", properties: {} } },
  { name: "records.search", description: "Search records.", inputSchema: { type: "object", properties: {} }, deferLoading: true } as ModelToolSchema
];
const withMessages = (messages: ModelRequest["messages"]): ModelRequest => ({
  agent: { id: "pause", name: "Pause", instructions: "Find a records tool.", model: "test" },
  messages, modalities: ["text"], tools
});
const stripCache = (blocks: unknown) => (blocks as Block[]).map(({ cache_control: _ignored, ...block }) => block);

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
function anthropic(options: Partial<AnthropicMessagesOptions> = {}) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) {
      return sse([
        { type: "message_start", message: { id: "m", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ]);
    }
    return Response.json({ id: "m", model: "test", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", fetch, toolSearch: "regex", ...options } as AnthropicMessagesOptions);
  return { provider, bodies };
}
async function send(provider: AnthropicMessagesProvider, input: ModelRequest, stream: boolean): Promise<void> {
  if (!stream) { await provider.generate(input); return; }
  for await (const _event of provider.stream!(input)) { /* drain */ }
}
const sentMessages = (body: Record<string, unknown> | undefined) => (body?.messages ?? []) as { role: string; content: unknown }[];
const contentOf = (message: { content: unknown } | undefined): unknown => typeof message?.content === "string" ? message.content : stripCache(message?.content);

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";
  describe(`Anthropic pause_turn keeps compaction blocks (${mode})`, () => {
    it("a mid-history paused turn goes back as [compaction, text]", async () => {
      const { provider, bodies } = anthropic();
      await send(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: PAUSED as never } },
        { role: "assistant", content: "Found it." },
        { role: "user", content: "Thanks, next." }
      ]), stream);
      const sent = sentMessages(bodies[0]);
      expect(contentOf(sent[1])).toEqual([COMPACTION, { type: "text", text: "Let me search. " }]);
      expect(JSON.stringify(sent)).not.toContain("server_tool_use");
    });

    it("a dropped tail chain keeps the compaction block of its first turn", async () => {
      const { provider, bodies } = anthropic();
      await send(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: PAUSED as never } },
        { role: "assistant", content: "And the web. ", metadata: { omegaPausedTurn: OTHER as never } }
      ]), stream);
      const sent = sentMessages(bodies[0]);
      expect(JSON.stringify(sent)).not.toContain("server_tool_use");
      expect(contentOf(sent[1])).toEqual([COMPACTION, { type: "text", text: "Let me search. " }]);
      expect(JSON.stringify(sent.slice(2))).not.toContain("compaction");
    });

    it("a no-text paused turn holding compaction + server_tool_use goes back as [compaction], without an orphan server_tool_use", async () => {
      const { provider, bodies } = anthropic({ toolSearch: undefined });
      await send(provider, withMessages([
        { role: "user", content: "Go." },
        { role: "assistant", content: "", metadata: { omegaPausedTurn: COMPACTION_ONLY as never } }
      ]), stream);
      const sent = sentMessages(bodies[0]);
      expect(sent).toHaveLength(2);
      expect(contentOf(sent[1])).toEqual([COMPACTION]);
      expect(JSON.stringify(sent)).not.toContain("server_tool_use");
    });

    it("(control) a no-text paused turn with no compaction block is still left out", async () => {
      const { provider, bodies } = anthropic({ toolSearch: undefined });
      await send(provider, withMessages([
        { role: "user", content: "Go." },
        { role: "assistant", content: "", metadata: { omegaPausedTurn: [SEARCH_USE] as never } }
      ]), stream);
      expect(sentMessages(bodies[0])).toHaveLength(1);
    });

    it("(control) a kept tail chain is unchanged, with the compaction block once", async () => {
      const { provider, bodies } = anthropic();
      await send(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: PAUSED as never } }
      ]), stream);
      const last = sentMessages(bodies[0]).at(-1);
      expect(contentOf(last)).toEqual(PAUSED);
      expect(JSON.stringify(last).split("\"compaction\"").length - 1).toBe(1);
    });
  });
}
