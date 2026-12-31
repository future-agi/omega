import { describe, expect, it } from "vitest";
import { filterChatCompletionsOutput } from "./chat-completions-output-filter.js";
import { ChatCompletionsCompatibleProvider, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import {
  TEXT_TOOL_CALL_CORRECTION,
  TEXT_TOOL_CALL_METADATA,
  isTextToolCall,
  isTextToolCallResponse,
} from "./text-tool-call.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject } from "./types.js";

const TOOLS = ["shell", "terminal.exec"];
const CALL = '{"name":"shell","arguments":{"command":"ls"}}';

describe("isTextToolCall", () => {
  it("finds a call written as text", () => {
    for (const text of [
      `<tool_call>\n${CALL}\n</tool_call>`,
      `<tool_call>${CALL.slice(0, -1)}`,
      "<tool_call>shell\n<arg_key>command</arg_key><arg_value>ls</arg_value></tool_call>",
      "<function=shell>\n<parameter=command>\nls\n</parameter>\n</function>",
      '<function_calls><invoke name="other"><parameter name="a">b</parameter></invoke>',
      `[TOOL_CALLS][${CALL}]`,
      '[TOOL_CALLS]shell[ARGS]{"command":"ls"}',
      '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>shell\n```json\n{"command":"ls"}\n```',
      '<｜tool▁call▁begin｜>shell<｜tool▁sep｜>{"command":"ls"}',
      CALL,
      '{"name":"terminal_exec","parameters":{"command":"ls"}}',
      '{"type":"function","function":{"name":"shell","arguments":"{}"}}',
      `[${CALL}]`,
      'Now:\n```json\n{"name":"shell","arguments":{"command":"ls",}}\n```',
    ])
      expect(isTextToolCall(text, TOOLS), text).toBe(true);
  });

  it("finds a call in the middle of a line and in DeepSeek's own tags", () => {
    for (const text of [
      `Let me check. <tool_call>${CALL}</tool_call>`,
      `I will run <tool_call>${CALL}</tool_call> and then report.`,
      '<｜DSML｜function_calls>\n<｜DSML｜invoke name="shell">\n<｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>',
      'On it. <|DSML|tool_calls><|DSML|invoke name="shell"><|DSML|parameter name="command">ls</|DSML|parameter></|DSML|invoke>',
    ])
      expect(isTextToolCall(text, TOOLS), text).toBe(true);
  });

  it("leaves an answer alone", () => {
    for (const text of [
      "The <tool_call> tag opens a call.",
      "<tool_call> opens a call, and </tool_call> closes it.",
      "<invoke> names the tool.",
      'Write <invoke name="shell"> to start a command, then its parameters.',
      "<function=shell> is how Qwen starts a shell call.",
      "<｜DSML｜invoke> is DeepSeek's tag.",
      "[TOOL_CALLS] comes before Mistral's calls.",
      '<tool_call> then {"name": "x"} in the docs.',
      `Use \`<tool_call>${CALL}</tool_call>\` as the format.`,
      `\`\`\`\n<tool_call>\n${CALL}\n</tool_call>\n\`\`\``,
      '{"name":"Ada","arguments":[]}',
      '{"name":"shell"}',
      `${CALL}\nis what the log shows.`,
      '```json\n{"name":"shell","arguments":{}}\n```\nThat is the format.',
      "",
      "Done.",
    ])
      expect(isTextToolCall(text, TOOLS), text).toBe(false);
  });

  it("needs arguments after a name in the tag", () => {
    for (const text of [
      "<function=shell>",
      "Checking.\n  <function=shell>\n",
      "<function=shell></function>",
      "<function=shell>\n</function>",
      "<tool_call><function=shell></function></tool_call>",
      '<invoke name="shell">',
      '<invoke name="shell"></invoke>',
      '<function_calls><invoke name="shell">\n</invoke></function_calls>',
      '<｜DSML｜invoke name="shell"></｜DSML｜invoke>',
    ]) {
      expect(isTextToolCall(text, TOOLS), text).toBe(false);
      expect(filterChatCompletionsOutput(text), text).toMatchObject({
        content: text,
        hiddenToolCall: false,
      });
    }
    for (const text of [
      "<function=shell><parameter=command>ls</parameter></function>",
      '<function=shell>{"command":"ls"}</function>',
      "<function=shell>{}</function>",
      '<invoke name="shell"><parameter name="command">ls</parameter></invoke>',
    ])
      expect(isTextToolCall(text, TOOLS), text).toBe(true);
    for (const text of [
      "<function=shell><parameter=command>ls</parameter></function>",
      "<function=shell>ls</function>",
      "<tool_call><function=shell>ls</function></tool_call>",
    ])
      expect(filterChatCompletionsOutput(text).hiddenToolCall, text).toBe(true);
  });

  it("needs offered tools and text", () => {
    expect(isTextToolCall(`<tool_call>${CALL}`, [])).toBe(false);
    expect(isTextToolCall([{ type: "text", text: `<tool_call>${CALL}` }], TOOLS)).toBe(false);
  });

  it("reads only the reply's own mark", () => {
    expect(isTextToolCallResponse({ content: "", metadata: TEXT_TOOL_CALL_METADATA })).toBe(true);
    expect(isTextToolCallResponse({ content: "", metadata: {} })).toBe(false);
    expect(isTextToolCallResponse({ content: "" })).toBe(false);
  });
});

describe("tool-call markup in the output filter", () => {
  const SECTION =
    '<|tool_calls_section_begin|><|tool_call_begin|>functions.shell:0<|tool_call_argument_begin|>{"command":"ls"}<|tool_call_end|><|tool_calls_section_end|>';

  it("tells a call that follows answer text", () => {
    expect(filterChatCompletionsOutput(`Let me look.${SECTION}`).hiddenToolCall).toBe(true);
    expect(filterChatCompletionsOutput(SECTION)).toMatchObject({
      content: "",
      hiddenToolCall: true,
    });
  });

  it("keeps words around the same tokens and tags as an answer", () => {
    for (const text of [
      "A call opens with <|tool_calls_section_begin|> and then names the function.",
      "It is <|tool_call_begin|> functions.shell and the arguments.",
    ])
      expect(filterChatCompletionsOutput(text).hiddenToolCall, text).toBe(false);
    const prose = "<tool_call> and </tool_call> stand around a call.";
    expect(filterChatCompletionsOutput(prose)).toMatchObject({
      content: prose,
      hiddenToolCall: false,
    });
  });
});

describe("a run whose model writes a call as text", () => {
  const agent: AgentSpec = {
    id: "text-call-agent",
    name: "Text call",
    instructions: "Work.",
    model: "cc-model",
    tools: ["shell"],
    sandbox: { mode: "none" },
  };
  type Reply = {
    readonly text?: string;
    readonly call?: string;
    readonly finish?: string;
  };
  async function run(replies: readonly Reply[]) {
    const asked: JsonObject[] = [];
    const ran: string[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      asked.push(JSON.parse(String(init?.body)) as JsonObject);
      const reply = replies[Math.min(asked.length, replies.length) - 1]!;
      const message = {
        role: "assistant",
        content: reply.text ?? null,
        ...(reply.call === undefined
          ? {}
          : {
              tool_calls: [
                {
                  id: `c${asked.length}`,
                  type: "function",
                  function: { name: "shell", arguments: JSON.stringify({ command: reply.call }) },
                },
              ],
            }),
      };
      const finish = reply.finish ?? (reply.call === undefined ? "stop" : "tool_calls");
      return Response.json({ choices: [{ index: 0, message, finish_reason: finish }] });
    }) as typeof fetch;
    const tools = new ToolRegistry();
    tools.register({
      name: "shell",
      description: "Runs a command.",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
      execute: (input) => {
        ran.push(String(input["command"]));
        return "ok";
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        new ChatCompletionsCompatibleProvider({
          id: "cc-model",
          model: "cc-model",
          baseUrl: "https://proxy.invalid/v1",
          apiKey: "test-key",
          fetch: fetchImpl,
        }),
      ),
      tools,
      trace: new InMemoryTraceSink(),
      maxTurns: 20,
      streaming: "off",
    });
    const output = await runtime.run(agent, { input: "go" });
    const corrections =
      JSON.stringify(asked.at(-1)!["messages"]).split(TEXT_TOOL_CALL_CORRECTION.slice(0, 40))
        .length - 1;
    return { asked: asked.length, corrections, ran, content: String(output.content) };
  }
  const HIDDEN = `<tool_call>${CALL}</tool_call>`;

  it("asks again when the reply held nothing but the call", async () => {
    expect(await run([{ text: HIDDEN }, { call: "ls" }, { text: "Done." }])).toEqual({
      asked: 3,
      corrections: 1,
      ran: ["ls"],
      content: "Done.",
    });
  });

  it("does not ask again after a tag without arguments", async () => {
    for (const text of ["<function=shell>", "<function=shell></function>"])
      expect(await run([{ text }, { text: "Asked again." }]), text).toEqual({
        asked: 1,
        corrections: 0,
        ran: [],
        content: text,
      });
  });

  it("asks again when such a reply goes on with an answer that was cut", async () => {
    const result = await run([
      { text: "First part of the answer", finish: "length" },
      { text: HIDDEN },
      { call: "ls" },
      { text: "Done." },
    ]);
    expect(result).toEqual({ asked: 4, corrections: 1, ran: ["ls"], content: "Done." });
  });

  it("starts the count again after each proper call", async () => {
    const round: Reply[] = [{ text: HIDDEN }, { text: HIDDEN }, { call: "ls" }];
    const result = await run([...round, ...round, ...round, { text: "Done." }]);
    expect(result).toEqual({
      asked: 10,
      corrections: 6,
      ran: ["ls", "ls", "ls"],
      content: "Done.",
    });
  });
});
