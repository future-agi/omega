import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type Message, type ModelRequest } from "./index.js";

// With prompt caching on, a turn's hints (the runtime's per-turn system messages, marked `metadata.omegaTurnHint`) are
// sent where they sit in the conversation, never in the top-level system prompt, so the system prompt and the history
// stay the same from one request to the next:
//   - on a model with mid-conversation system messages, as one `{ role: "system", content: [text blocks] }` entry with
//     no other keys, consecutive hints joined into one entry;
//   - on a model without them, as a separate `<system-reminder>` text block after the tool results of the user turn
//     before it;
//   - an unmarked system message (the agent's instructions, a governance or approval instruction) stays in `system`;
//   - the message breakpoint is never on a hint;
//   - with caching off, every system message is in `system`, as before, marked or not.
// The provider declares `keepsTurnHints`, which tells the runtime to keep a shown hint in the transcript.

const TOOLS = [{ name: "file_read", description: "Read a file.", inputSchema: { type: "object", properties: {} } }] as unknown as ModelRequest["tools"];
const REPLY = { id: "msg_hints", model: "claude-test", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 2 } };
const APPROVAL = "The user declined the last tool call. Continue without it.";
const BUDGET = "[BUDGET] 2 turns remain in this run.";
const CURIOSITY = "[CURIOSITY] The tests folder is unexplored.";

const hint = (content: string): Message => ({ role: "system", content, metadata: { omegaTurnHint: true } });

function request(tail: readonly Message[]): ModelRequest {
  return {
    agent: { id: "tester", instructions: "test" },
    messages: [
      { role: "system", content: "You are the coding agent." },
      { role: "user", content: "Fix the bug." },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "file_read", arguments: {} }] },
      { role: "tool", name: "file_read", toolCallId: "t1", content: "file text" },
      ...tail
    ],
    tools: TOOLS,
    modalities: ["text"]
  } as unknown as ModelRequest;
}

function provider(model: string, options: { promptCaching?: boolean } = {}) {
  const sent: any[] = [];
  const instance = new AnthropicMessagesProvider({
    id: `anthropic:${model}`, model, authMode: "apiKey", token: () => "sk-ant-api03-x", ...options,
    fetch: (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(REPLY), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch
  });
  return { instance, sent };
}

const systemText = (body: any): string => (body.system as { text: string }[]).map((block) => block.text).join("\n");
const marked = (value: unknown): boolean => JSON.stringify(value).includes("cache_control");

describe("Anthropic prompt caching keeps a turn's hints out of the system prompt", () => {
  it("declares keepsTurnHints with caching on, and not with caching off", () => {
    expect(provider("claude-opus-5-5").instance.keepsTurnHints).toBe(true);
    expect(provider("claude-opus-5-5", { promptCaching: false }).instance.keepsTurnHints).toBe(false);
  });

  it.each(["claude-opus-5-5", "claude-sonnet-5-6"])("sends hints in place as one system entry on %s, a model with mid-conversation system messages; an approval instruction stays in system", async (model) => {
    const { instance, sent } = provider(model);
    await instance.generate(request([{ role: "system", content: APPROVAL }, hint(BUDGET), hint(CURIOSITY)]));
    const body = sent[0];
    expect(systemText(body)).toContain("You are the coding agent.");
    expect(systemText(body)).toContain(APPROVAL);
    expect(systemText(body)).not.toContain(BUDGET);
    expect(systemText(body)).not.toContain(CURIOSITY);
    const last = body.messages[body.messages.length - 1];
    expect(last).toEqual({ role: "system", content: [{ type: "text", text: BUDGET }, { type: "text", text: CURIOSITY }] });
    // The breakpoint is on the tool result before the hints, never on the hint entry.
    expect(marked(last)).toBe(false);
    expect(marked(body.messages[body.messages.length - 2])).toBe(true);
    expect(JSON.stringify(body.messages)).not.toContain(APPROVAL);
  });

  it("keeps an earlier hint in place, followed by the assistant turn, on the next request", async () => {
    const { instance, sent } = provider("claude-opus-5-5");
    await instance.generate(request([
      hint(BUDGET),
      { role: "assistant", content: "", toolCalls: [{ id: "t2", name: "file_read", arguments: {} }] },
      { role: "tool", name: "file_read", toolCallId: "t2", content: "more text" },
      hint(CURIOSITY)
    ]));
    const roles = (sent[0].messages as { role: string }[]).map((message) => message.role);
    expect(roles).toEqual(["user", "assistant", "user", "system", "assistant", "user", "system"]);
    expect(sent[0].messages[3]).toEqual({ role: "system", content: [{ type: "text", text: BUDGET }] });
  });

  it("sends hints as a separate system-reminder text block after the tool results on a model without mid-conversation system messages", async () => {
    const { instance, sent } = provider("claude-sonnet-5");
    await instance.generate(request([hint(BUDGET)]));
    const body = sent[0];
    expect(systemText(body)).not.toContain(BUDGET);
    const last = body.messages[body.messages.length - 1];
    expect(last.role).toBe("user");
    expect(last.content[0].type).toBe("tool_result");
    expect(last.content[last.content.length - 1]).toEqual({ type: "text", text: `<system-reminder>\n${BUDGET}\n</system-reminder>` });
    expect(body.messages.some((message: { role: string }) => message.role === "system")).toBe(false);
  });

  it("on the fallback the breakpoint is on the tool result, never on the reminder block", async () => {
    const { instance, sent } = provider("claude-sonnet-5");
    await instance.generate(request([hint(BUDGET)]));
    const last = sent[0].messages[sent[0].messages.length - 1];
    expect(marked(last.content[0])).toBe(true);
    expect(marked(last.content[last.content.length - 1])).toBe(false);
  });

  it("a hint after an assistant turn is a user turn of its own holding the reminder block, not the system prompt", async () => {
    const { instance, sent } = provider("claude-opus-5-5");
    await instance.generate(request([{ role: "assistant", content: "Here is a first answer." }, hint(BUDGET)]));
    const body = sent[0];
    expect(systemText(body)).not.toContain(BUDGET);
    const last = body.messages[body.messages.length - 1];
    expect(last).toEqual({ role: "user", content: [{ type: "text", text: `<system-reminder>\n${BUDGET}\n</system-reminder>` }] });
    expect(body.messages[body.messages.length - 2].role).toBe("assistant");
  });

  it("with caching off puts every system message in system, marked or not", async () => {
    const { instance, sent } = provider("claude-opus-5-5", { promptCaching: false });
    await instance.generate(request([{ role: "system", content: APPROVAL }, hint(BUDGET)]));
    const body = sent[0];
    expect(systemText(body)).toContain(BUDGET);
    expect(systemText(body)).toContain(APPROVAL);
    expect(body.messages.some((message: { role: string }) => message.role === "system")).toBe(false);
    expect(marked(body)).toBe(false);
  });
});
