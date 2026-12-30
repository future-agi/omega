/** What goes out with a plain question: a short fixed text and the tools that are needed often. The rest comes with the request that needs it. */
import { ALPHA_PARITY_COMPLETION_INSTRUCTIONS } from "@omega/agent-harness/agent";
import {
  createToolSearchTool,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type Message,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { chatAgent, chatTools } from "./agent-runtime.js";
import {
  shapeChatToolSurfaceRequest,
  SHORT_COMPLETION_GUIDANCE,
} from "./deferred-tools-provider.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import { resolveChatToolSurface } from "./tool-surface.js";

const provider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async () => ({ content: "ok" }),
};
const QUESTION: Message = { role: "user", content: "What is the capital of France?" };

/** A chat as it is put together for a person (`isTty`) or not, with the whole inventory. */
function chat(env: Record<string, string> = {}, isTty = true) {
  const own = chatTools(provider, { backgroundJobs: true });
  const extra = ["web_search", "web_fetch", "browser_open"].map((name) => ({
    ...own[0]!,
    name,
    description: `${name} tool`,
  }));
  const tools = [...own, ...extra];
  tools.push(createToolSearchTool(tools));
  const runtime = createChatOmegaRuntime({
    args: [],
    cfgArgs: [],
    provider,
    model: provider.id,
    tools,
    memory: new InMemoryMemoryStore(),
    approveTool: () => ({ approved: true }),
    sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(),
    isTty,
    json: !isTty,
    io: { env: {} },
  });
  const surface = resolveChatToolSurface({ env, tools, personAtTerminal: isTty });
  const { spec } = chatAgent(provider.id, tools, undefined, {
    cwd: "/tmp/workspace",
    platform: "linux-x64",
    model: provider.id,
    toolSurface: surface,
  });
  const instructions = runtime.composeAgentInstructions(spec.instructions);
  const request = (...messages: Message[]): ModelRequest => ({
    agent: { ...spec, instructions },
    tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    modalities: ["text"],
    messages: [{ role: "system", content: instructions }, ...messages],
  });
  const sent = (...messages: Message[]) =>
    shapeChatToolSurfaceRequest(request(...messages), surface);
  return { request, sent };
}
const names = ({ tools }: ModelRequest): readonly string[] => tools.map(({ name }) => name);
const system = ({ messages }: ModelRequest): string => String(messages[0]!.content);
const called = (name: string, args: Record<string, unknown>, content: unknown): Message[] => [
  { role: "assistant", content: "", toolCalls: [{ id: "c1", name, arguments: args as never }] },
  { role: "tool", name, toolCallId: "c1", content: JSON.stringify(content) } as Message,
];

describe("a plain question at the terminal", () => {
  it("carries the short rules on checking a change and those for a turn that a person watches", () => {
    const { request, sent } = chat();
    expect(system(request(QUESTION))).toContain(ALPHA_PARITY_COMPLETION_INSTRUCTIONS);
    const text = system(sent(QUESTION));
    expect(text).not.toContain(ALPHA_PARITY_COMPLETION_INSTRUCTIONS);
    expect(text).not.toMatch(/requirement-to-evidence|do not finish while any row/iu);
    expect(text.split(SHORT_COMPLETION_GUIDANCE)).toHaveLength(2);
    expect(text).toContain("# Interactive turns");
    expect(text).toContain("- Verify once:");
    expect(text).toContain("# Operating environment");
  });

  it("has a fixed text of less than 12,600 characters", () => {
    expect(system(chat().sent(QUESTION)).length).toBeLessThan(12_600);
  });

  it("has the same start for every request of a chat, whatever is loaded behind it", () => {
    const { sent } = chat();
    const plain = sent(QUESTION);
    const others = [
      sent(QUESTION, ...called("web_search", { query: "x" }, { results: [] })),
      sent(
        QUESTION,
        ...called(
          "shell",
          { command: "npm run dev", background: true },
          { background: true, jobId: "job_0123456789ab" },
        ),
      ),
      sent({ role: "user", content: "Fix the off-by-one in src/range.ts" }),
    ];
    for (const other of others) {
      expect(system(other)).toBe(system(plain));
      expect(names(other).slice(0, names(plain).length)).toEqual(names(plain));
    }
  });
});

describe("what comes with the request that needs it", () => {
  it.each<[string, readonly Message[]]>([
    [
      "a command that was started in the background",
      called("shell", { command: "npm run dev", background: true }, { ok: true }),
    ],
    [
      "a command that went on in the background by itself",
      called("shell", { command: "npm run dev" }, { background: true, jobId: "job_0123456789ab" }),
    ],
    [
      "Omega's list of commands that still run",
      [
        {
          role: "developer",
          content:
            "- running now: `npm run dev`. shell_output reads it; to stop it call shell_kill with this jobId.",
        },
      ],
    ],
  ])("the tools for background commands, after %s", (_when, before) => {
    const { sent } = chat();
    expect(names(sent(QUESTION))).toContain("shell");
    expect(names(sent(QUESTION))).not.toContain("shell_output");
    expect(names(sent(...before, QUESTION))).toEqual(
      expect.arrayContaining(["shell_output", "shell_kill"]),
    );
  });
});

describe("what stays as it was", () => {
  it("the full surface goes out untouched", () => {
    const { request, sent } = chat({ OMEGA_CHAT_TOOL_SURFACE: "full" });
    expect(sent(QUESTION)).toEqual(request(QUESTION));
    expect(system(sent(QUESTION))).toContain("reduce the request to a compact answer contract");
  });

  it("a prompt without the rules for a person keeps the others", () => {
    expect(system(chat({}, false).sent(QUESTION))).toContain(ALPHA_PARITY_COMPLETION_INSTRUCTIONS);
  });
});
