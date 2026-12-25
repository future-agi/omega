// A turn with pinned files (/add, /read-only) puts them where a provider can reuse its cache: every request starts with
// the bytes of the one before it up to the end of the pinned files, and all that the chat rewrites from turn to turn
// comes after them. Read from the request bodies a real provider class sends, in both chat modes and both wire forms.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./tui/types.js";
import { layOutPinnedTurn } from "./pinned-turn.js";

// Large enough that the chat manages its context window, as it does with a real file.
const FILE = Array.from(
  { length: 200 },
  (_, line) => `pinned line ${line} ${"text ".repeat(20)}`,
).join("\n");
const WIRES = ["chat-completions", "anthropic-messages"] as const;
type Wire = (typeof WIRES)[number];
/** Chat Completions with a prompt composed for every turn, and both wires with one prompt for the whole chat (stable-prompt.ts). */
const ROUTES = [
  { wire: WIRES[0], prompt: "a prompt for each turn", keeps: false },
  ...WIRES.map((wire) => ({ wire, prompt: "one prompt", keeps: true })),
];

/**
 * A real provider class over a scripted fetch. `bodies` holds the chat model's request bodies as sent, each as the text
 * a provider matches against its cache: the tools, then the system prompt, then the messages.
 */
function wired(
  wire: Wire,
  keepsTurnHints: boolean,
): { readonly provider: ModelProvider; readonly bodies: string[] } {
  const bodies: string[] = [];
  const sse = (events: readonly object[]) =>
    new Response(
      events
        .map(
          (event) =>
            `event: ${(event as { type?: string }).type ?? "message"}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join("") + (wire === "chat-completions" ? "data: [DONE]\n\n" : ""),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  const fetchFake = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      tools?: unknown[];
      system?: unknown;
      messages?: unknown;
    };
    if ((body.tools?.length ?? 0) > 0)
      bodies.push(JSON.stringify([body.tools, body.system ?? null, body.messages]));
    if (wire === "chat-completions") {
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      return body.stream === true
        ? sse([
            { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
          ])
        : Response.json({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage,
          });
    }
    const usage = { input_tokens: 1, output_tokens: 1 };
    const message = { id: "m", type: "message", role: "assistant", model: "claude-sonnet-4-5" };
    return body.stream === true
      ? sse([
          { type: "message_start", message: { ...message, content: [], usage } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 1 },
          },
          { type: "message_stop" },
        ])
      : Response.json({
          ...message,
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage,
        });
  }) as unknown as typeof fetch;
  return {
    bodies,
    provider:
      wire === "chat-completions"
        ? new ChatCompletionsCompatibleProvider({
            id: "gpt-4o",
            model: "gpt-4o",
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: "k",
            fetch: fetchFake,
            keepsTurnHints,
          } as never)
        : new AnthropicMessagesProvider({
            id: "claude-sonnet-4-5",
            model: "claude-sonnet-4-5",
            authMode: "apiKey",
            token: () => "k",
            fetch: fetchFake,
          }),
  };
}

type Chat = (steps: readonly (string | (() => Promise<void>))[]) => Promise<void>;

describe.each(ROUTES)("pinned files over $wire, $prompt", ({ wire, keeps }) => {
  let workspace: string;
  let controller: ChatTuiController | undefined;
  let sent: ReturnType<typeof wired>;
  let memory: InMemoryMemoryStore;
  let lean: boolean;
  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "omega-pinned-turn-"));
    sent = wired(wire, keeps);
    memory = new InMemoryMemoryStore();
    lean = false;
  });
  afterEach(async () => {
    if (controller !== undefined)
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
    controller = undefined;
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  const args = () => [
    "--model",
    sent.provider.id,
    "--session",
    "dana-1",
    "--project",
    "dana",
    "--max-retries",
    "0",
    ...(lean ? ["--lean"] : []),
  ];
  const lineMode: Chat = async (steps) => {
    async function* stdin(): AsyncIterable<string> {
      for (const step of steps)
        if (typeof step === "string") yield step;
        else await step();
      yield "/exit";
    }
    await chatCommand(["--no-tui", ...args()], {
      stdout: { write: () => true },
      provider: sent.provider,
      isTty: false,
      workspace,
      memory,
      sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace },
      stdin: stdin(),
    });
  };
  const fullScreen: Chat = async (steps) => {
    const live = createLiveTuiController({
      io: {
        provider: sent.provider,
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace,
        env: { OMEGA_HOME: workspace },
      },
      args: [...args(), "--no-society-auto"],
      workspaceRoot: workspace,
    });
    controller = live;
    const messages: string[] = [];
    let settled = 0;
    const events: TuiEventHandlers = {
      onMessage: (message) => {
        messages.push(message.text);
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (next: Partial<TuiStatus>) => {
        if (next.busy === false && next.settledTurn === true) settled += 1;
      },
      onApproval: (request) => {
        live.resolveApproval(request.id, "deny");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    await live.start(events);
    live.setWorkflowMode?.("direct");
    for (const step of steps) {
      if (typeof step !== "string") {
        await step();
        continue;
      }
      const [saidBefore, settledBefore] = [messages.length, settled];
      if (step.startsWith("/")) live.dispatchSlash!(step);
      else live.submit(step);
      await vi.waitFor(
        () => {
          if (step.startsWith("/") ? messages.length === saidBefore : settled === settledBefore)
            throw new Error(`no answer to ${step}`);
        },
        { timeout: 30_000 },
      );
    }
  };

  /** The request up to the end of the pinned file, whose whole text it must hold exactly once. */
  function upToPinEnd(body: string, file: string): string {
    const text = JSON.stringify(file).slice(1, -1);
    const at = body.indexOf(text);
    expect(at, "the pinned file is in the request, whole").toBeGreaterThan(0);
    expect(body.indexOf(text, at + 1), "the pinned file is in the request once").toBe(-1);
    return body.slice(0, at + text.length);
  }

  it.each([
    ["line mode", lineMode],
    ["the full-screen chat", fullScreen],
  ] as const)(
    "%s: a request starts with the one before it up to the end of the pinned files",
    async (_mode, chat) => {
      await writeFile(path.join(workspace, "notes.txt"), FILE);
      const block = (label: string, content: string) => async () => {
        await memory.createBlock({
          label,
          content,
          scope: "workspace",
          workspaceId: "dana",
          limit: 96,
        });
      };
      await chat([
        "/add notes.txt",
        "The deploy codename is heron.",
        block("goal", "BLOCK_ONE"),
        "What is the deploy codename?",
        block("next", "BLOCK_TWO"),
        "Say the deploy codename again.",
      ]);
      expect(sent.bodies).toHaveLength(3);
      const [first, second, third] = sent.bodies as [string, string, string];
      expect(upToPinEnd(second, FILE)).toBe(upToPinEnd(first, FILE));
      expect(upToPinEnd(third, FILE)).toBe(upToPinEnd(first, FILE));
      // What changes from turn to turn is still sent, behind the file.
      const behind = (body: string) => body.slice(upToPinEnd(body, FILE).length);
      expect(behind(second)).toContain("BLOCK_ONE");
      expect(behind(third)).toContain("BLOCK_TWO");
      for (const body of [first, second, third])
        expect(behind(body).includes("# Omega TUI Self-Awareness")).toBe(!keeps);
      // Anthropic caches up to a mark, so the file ends at one.
      if (wire === "anthropic-messages")
        expect(behind(third)).toMatch(/^(?:\\n)*<\/pinned-file>","cache_control":/u);
    },
    90_000,
  );

  it.each([
    ["line mode", lineMode],
    ["the full-screen chat", fullScreen],
  ] as const)(
    "%s: a changed file is sent anew, and a dropped one leaves nothing behind",
    async (_mode, chat) => {
      const file = path.join(workspace, "notes.txt");
      await writeFile(file, FILE);
      const changed = FILE.replace("pinned line 7 ", "pinned line seven ");
      await chat([
        "/add notes.txt",
        "first question",
        () => writeFile(file, changed),
        "second question",
        "/drop notes.txt",
        "third question",
      ]);
      expect(sent.bodies).toHaveLength(3);
      const [first, second, third] = sent.bodies as [string, string, string];
      upToPinEnd(first, FILE);
      upToPinEnd(second, changed);
      expect(second).not.toContain("pinned line 7 ");
      expect(third).not.toContain("pinned line");
    },
    90_000,
  );

  // Mistral refuses a system message behind an answer, many chat templates one that is not first or two user messages
  // in a row. Anthropic and Responses take what changes per turn where it stands.
  it.runIf(wire === "chat-completions").each([
    { mode: "line mode", chat: lineMode, flag: false },
    { mode: "line mode, --lean", chat: lineMode, flag: true },
    { mode: "the full-screen chat", chat: fullScreen, flag: false },
    { mode: "the full-screen chat, --lean", chat: fullScreen, flag: true },
  ])(
    "$mode: no system message follows the first user message, and user and assistant alternate",
    async ({ chat, flag }) => {
      lean = flag;
      await writeFile(path.join(workspace, "notes.txt"), FILE);
      await chat(["question one", "/add notes.txt", "question two", "question three"]);
      expect(sent.bodies).toHaveLength(3);
      type Sent = { role: string; content: string }[];
      const [, second, third] = sent.bodies.map((body) => JSON.parse(body)[2] as Sent) as [
        Sent,
        Sent,
        Sent,
      ];
      expect(second.map(({ role }) => role)).toEqual(["system", "user", "assistant", "user"]);
      expect(third.map(({ role }) => role)).toEqual([
        "system",
        "user",
        "assistant",
        "user",
        "assistant",
        "user",
      ]);
      for (const [turn, question] of [
        [second, "question two"],
        [third, "question three"],
      ] as const) {
        expect(turn[1]!.content).toMatch(/^Pinned context:/u);
        expect(turn[1]!.content).toContain("question one");
        // What the chat says anew each turn is still sent, in front of the question it belongs to.
        const last = turn.at(-1)!.content;
        expect(last).toContain(question);
        if (keeps) continue;
        expect(last).toMatch(/^<system-reminder>\n# Omega TUI Self-Awareness/u);
        expect(turn[0]!.content).not.toContain("# Omega TUI Self-Awareness");
      }
    },
    90_000,
  );
});

describe("layOutPinnedTurn", () => {
  const awareness = "# Omega TUI Self-Awareness\n- Memory: 3 runs";
  const spec: AgentSpec = {
    id: "a",
    name: "A",
    model: "m",
    instructions: `Base.\n\n${awareness}\n\nRules.\n\nBLOCKS`,
    memory: { enabled: true, scopes: ["workspace"] },
  };
  const pinned = "\n\nPinned context:\nFILE";
  const history = [
    { role: "user" as const, content: "earlier" },
    { role: "assistant" as const, content: "answer" },
  ];

  it("returns a turn without pinned files as it came", () => {
    const input = { input: "question", history };
    const laidOut = layOutPinnedTurn(spec, input, "", ["BLOCKS"]);
    expect(laidOut.spec).toBe(spec);
    expect(laidOut.input).toBe(input);
  });

  it("puts the files first and what changes per turn last", () => {
    const laidOut = layOutPinnedTurn(spec, { input: `question${pinned}`, history }, pinned, [
      "BLOCKS",
      undefined,
      "",
    ]);
    expect(laidOut.spec.instructions).toBe("Base.\n\nRules.");
    expect(laidOut.spec.memory).toEqual({ ...spec.memory, recallPlacement: "turn" });
    expect(laidOut.input.input).toBe("question");
    expect(laidOut.input.history!.map(({ role, content }) => [role, content])).toEqual([
      ["user", "Pinned context:\nFILE"],
      ["user", "earlier"],
      ["assistant", "answer"],
      ["system", `${awareness}\n\nBLOCKS`],
    ]);
    // Core keeps a message with this mark when it cuts older turns or starts a stuck run afresh.
    expect(laidOut.input.history!.at(-1)!.metadata?.omegaSyntheticTurn).toBe("turn-context");
  });

  it("moves only the files when the chat keeps one prompt", () => {
    const laidOut = layOutPinnedTurn(
      spec,
      { input: `question${pinned}`, history },
      pinned,
      undefined,
    );
    expect(laidOut.spec).toEqual(spec);
    expect(laidOut.input.input).toBe("question");
    expect(laidOut.input.history!.map(({ content }) => content)).toEqual([
      "Pinned context:\nFILE",
      "earlier",
      "answer",
    ]);
  });

  it("keeps the images of the prompt", () => {
    const image = {
      type: "image" as const,
      image: { data: "AA==", mimeType: "image/png" },
    } as never;
    const laidOut = layOutPinnedTurn(
      spec,
      { input: [{ type: "text", text: `question${pinned}` }, image] },
      pinned,
      [],
    );
    expect(laidOut.input.input).toEqual([{ type: "text", text: "question" }, image]);
  });
});
