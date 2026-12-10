import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest, type ModelToolSchema } from "./index.js";

// A typed client tool (bash, text editor) is loaded by Anthropic itself, so a tool marked deferLoading is always sent as
// a plain tool that tool search can find, never as a typed tool and never with a typed `type` next to defer_loading.

const tool = (name: string, properties: Record<string, unknown>, deferLoading?: boolean): ModelToolSchema => ({
  name,
  description: `The ${name} tool.`,
  inputSchema: { type: "object", properties },
  ...(deferLoading === undefined ? {} : { deferLoading })
});
const shell = (deferLoading?: boolean) => tool("shell", { command: { type: "string" } }, deferLoading);
const editFile = (deferLoading?: boolean) => tool("edit_file", { path: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" } }, deferLoading);
const other = tool("notes_save", { id: { type: "string" } }, true);

async function wireTools(tools: ModelToolSchema[], options: Record<string, unknown> = {}, stream = false): Promise<Record<string, unknown>[]> {
  let body: Record<string, unknown> | undefined;
  const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (stream) {
      const events = [
        { type: "message_start", message: { id: "m", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ id: "m", model: "m", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const provider = new AnthropicMessagesProvider({ id: "anthropic", model: "claude-sonnet-4-5-20250929", authMode: "apiKey", token: () => "unused", fetch, fineGrainedToolStreaming: false, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options } as AnthropicMessagesOptions);
  const request = { agent: { id: "a", name: "A", instructions: "Help.", model: "test" }, messages: [{ role: "user", content: "go" }], modalities: ["text"], tools } as ModelRequest;
  if (stream) for await (const event of provider.stream!(request)) void event;
  else await provider.generate(request);
  return body!.tools as Record<string, unknown>[];
}

const plainDeferred = (name: string) => ({ name, description: `The ${name} tool.`, input_schema: expect.any(Object), defer_loading: true });
const SEARCH = { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" };

function expectInvariants(wire: Record<string, unknown>[]): void {
  expect(wire.filter((entry) => entry.type === SEARCH.type)).toHaveLength(1);
  expect(wire.filter((entry) => entry.defer_loading === true && typeof entry.type === "string")).toEqual([]);
  expect(new Set(wire.map((entry) => entry.name)).size).toBe(wire.length);
}

// A first request that offers tools caches its prefix: the last tool loaded up front (never a deferred one) carries the breakpoint.
for (const stream of [false, true]) {
  describe(`Anthropic ${stream ? "stream" : "generate"} typed client tools skip deferred tools`, () => {
    it("a deferred shell goes out as a plain deferred tool, with no bash tool", async () => {
      const wire = await wireTools([shell(true), editFile(), other], {}, stream);
      expect(wire).toEqual([plainDeferred("shell"), { type: "text_editor_20250728", name: "str_replace_based_edit_tool", cache_control: { type: "ephemeral" } }, plainDeferred("notes_save"), SEARCH]);
      expectInvariants(wire);
    });

    it("a deferred edit_file goes out as a plain deferred tool, with no text editor tool", async () => {
      const wire = await wireTools([shell(), editFile(true)], {}, stream);
      expect(wire).toEqual([{ type: "bash_20250124", name: "bash", cache_control: { type: "ephemeral" } }, plainDeferred("edit_file"), SEARCH]);
      expectInvariants(wire);
    });

    it("an explicit clientTools entry for a deferred shell is also sent plain", async () => {
      const wire = await wireTools([shell(true), editFile()], { clientTools: { shell: "bash_20250124" } }, stream);
      expect(wire[0]).toEqual(plainDeferred("shell"));
      expectInvariants(wire);
    });

    it("tools that are not deferred stay typed, and an explicit deferLoading:false is not deferred", async () => {
      const wire = await wireTools([shell(false), editFile(), other], {}, stream);
      expect(wire).toEqual([{ type: "bash_20250124", name: "bash" }, { type: "text_editor_20250728", name: "str_replace_based_edit_tool", cache_control: { type: "ephemeral" } }, plainDeferred("notes_save"), SEARCH]);
      expectInvariants(wire);
    });
  });
}
