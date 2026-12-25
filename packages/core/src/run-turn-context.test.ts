import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it } from "vitest";
import { type EmbodimentAgentProfile, createEmbodimentProfile } from "./embodiment-profile.js";
import { agent, runAgent } from "./framework.js";
import {
  type MonitorThresholds,
  OmegaRuntime,
  type OmegaRuntimeRunOptions,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  defineTool,
} from "./index.js";
import {
  RunTurnContext,
  runTurnContextKind,
  toolResultWithoutReminderTags,
  turnHintText,
} from "./run-turn-context.js";
import type { AgentSpec, Message, ModelProvider, ModelResponse } from "./types.js";

type Policy = NonNullable<AgentSpec["memory"]>;

const DAY = "2026-01-15";
const OPEN = "<recalled-memory>\n";

const noop = defineTool({
  name: "look",
  description: "Looks at something.",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  async execute() {
    return { ok: true, value: "seen" };
  },
});

/** Runs one input; `answers` are the model's replies in order, the last one repeated. */
async function run(options: {
  readonly keeps?: boolean;
  readonly placement?: Policy["recallPlacement"];
  readonly answers?: readonly ModelResponse[];
  readonly input?: string;
  readonly history?: Message[];
  readonly run?: OmegaRuntimeRunOptions;
  readonly agent?: Partial<AgentSpec>;
  readonly compactTurnHints?: boolean;
  readonly contextManager?: RuntimeContextManager;
  readonly embodiment?: EmbodimentAgentProfile;
}) {
  const store = new InMemoryMemoryStore();
  const block = await store.createBlock({
    label: "policy",
    scope: "agent",
    content: "Refunds need a receipt.",
    agentIds: ["atlas"],
  });
  const requests: Message[][] = [];
  const answers = options.answers ?? [{ content: "ok" }];
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    ...(options.keeps === false ? {} : { keepsTurnHints: true }),
    async generate(request) {
      requests.push([...request.messages]);
      return answers[Math.min(requests.length, answers.length) - 1]!;
    },
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(noop),
    memory: store,
    ...(options.compactTurnHints === true ? { compactTurnHints: true } : {}),
    ...(options.contextManager === undefined ? {} : { contextManager: options.contextManager }),
    ...(options.embodiment === undefined ? {} : { embodiment: options.embodiment }),
  });
  const spec: AgentSpec = {
    id: "atlas",
    name: "Atlas",
    instructions: "Answer.",
    model: provider.id,
    tools: ["look"],
    sandbox: { mode: "none" },
    memory: {
      enabled: true,
      scopes: ["agent"],
      sharedBlockIds: [block.id],
      workingMemory: false,
      writeAssistantMessages: false,
      writeUserMessages: false,
      ...(options.placement === undefined ? {} : { recallPlacement: options.placement }),
    },
    ...options.agent,
  };
  const output = await runtime.run(
    spec,
    {
      input: options.input ?? "Status?",
      sessionId: "s",
      userId: "bob",
      currentDate: DAY,
      ...(options.history === undefined ? {} : { history: options.history }),
    },
    options.run,
  );
  return { requests, output };
}

const callLook = (id: string): ModelResponse => ({
  content: "",
  toolCalls: [{ id, name: "look", arguments: { q: id } }],
});
const plain = (messages: readonly Message[]) =>
  messages.map(({ role, content }) => ({
    role,
    content:
      typeof content === "string" ? content.replace(/\[block:[^\]]+\]/gu, "[block]") : content,
  }));

describe('MemoryPolicy.recallPlacement "hint"', () => {
  it("shows recalled memory behind the input and leaves the system prompt alone", async () => {
    const { requests } = await run({
      placement: "hint",
      answers: [callLook("a"), callLook("b"), { content: "ok" }],
    });
    expect(requests).toHaveLength(3);
    const [first, second, third] = requests as [Message[], Message[], Message[]];
    expect(first.map(({ role }) => role)).toEqual(["system", "user", "system"]);
    expect(first[0]!.content).toBe("Answer.");
    expect(first[1]!.content).toBe("Status?");
    expect(String(first[2]!.content).startsWith(`${OPEN}Memory context:\n`)).toBe(true);
    expect(first[2]!.content).toContain("Refunds need a receipt.");
    expect(first[2]!.metadata).toMatchObject({ omegaTurnHint: true, omegaTurnContext: "recall" });
    // Each later request begins with the one before it, and the memory is sent once.
    expect(plain(second.slice(0, first.length))).toEqual(plain(first));
    expect(plain(third.slice(0, second.length))).toEqual(plain(second));
    expect(third.filter((message) => runTurnContextKind(message) === "recall")).toHaveLength(1);
  });

  it("holds what the system prompt holds under the default placement", async () => {
    const system = String((await run({})).requests[0]![0]!.content);
    const hint = String((await run({ placement: "hint" })).requests[0]![2]!.content);
    const same = (text: string) => text.replace(/\[block:[^\]]+\]/gu, "[block]");
    expect(same(hint)).toBe(
      same(`${OPEN}${system.slice("Answer.\n\n".length)}\n</recalled-memory>`),
    );
  });

  it("does what the default does on a route that keeps no hints, and with prompt caching off", async () => {
    for (const shared of [{ keeps: false }, { agent: { promptCaching: false } }] as const) {
      const before = await run({ ...shared });
      const after = await run({ ...shared, placement: "hint" });
      expect(plain(after.requests[0]!)).toEqual(plain(before.requests[0]!));
      expect(after.requests[0]).toHaveLength(2);
    }
  });

  it("shows a memory block edited during the run again, with the system prompt unchanged", async () => {
    const store = new InMemoryMemoryStore();
    const requests: Message[][] = [];
    const answers: ModelResponse[] = [
      {
        content: "",
        toolCalls: [
          {
            id: "edit",
            name: "update_working_memory",
            arguments: { content: "Prefers aisle seats." },
          },
        ],
      },
      {
        content: "",
        toolCalls: [{ id: "read", name: "memory_search", arguments: { query: "seat" } }],
      },
      { content: "ok" },
    ];
    const memory: Policy = {
      enabled: true,
      scopes: ["user", "session"],
      writeAssistantMessages: false,
      writeUserMessages: false,
      recallPlacement: "hint",
    };
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      keepsTurnHints: true,
      async generate(request) {
        requests.push([...request.messages]);
        return answers[requests.length - 1]!;
      },
    };
    await runAgent(
      agent({ id: "atlas", name: "Atlas", instructions: "Answer.", model: provider.id, memory }),
      "Status?",
      {
        providers: [provider],
        memory: store,
        run: { sessionId: "s", userId: "rhea", currentDate: DAY },
      },
    );
    const [first, second, third] = requests as [Message[], Message[], Message[]];
    expect(third[0]!.content).toBe("Answer.");
    expect(plain(second.slice(0, first.length))).toEqual(plain(first));
    expect(plain(third.slice(0, second.length))).toEqual(plain(second));
    const shown = second.filter((message) => runTurnContextKind(message) === "recall");
    expect(shown.at(-1)!.content).toMatch(
      /^Memory changed during this run\. This replaces the recalled memory above\.\n<recalled-memory>\n/u,
    );
    expect(shown.at(-1)!.content).toContain("Prefers aisle seats.");
    expect(third.filter((message) => runTurnContextKind(message) === "recall")).toHaveLength(
      shown.length,
    );
  });

  it("shows the memory again after a fresh start dropped the transcript", async () => {
    const thresholds: MonitorThresholds = {
      compactAtTokenFraction: 0.99,
      consolidateAtEpisodicPressure: 1_000_000,
      stuckRepeatCount: 2,
      stallTurns: 1_000_000,
      maxFreshStarts: 1,
    };
    const same = {
      content: "Again.",
      toolCalls: [{ id: "x", name: "look", arguments: { q: "same" } }],
    };
    const { requests } = await run({
      placement: "hint",
      answers: [
        same,
        { ...same, toolCalls: [{ ...same.toolCalls[0]!, id: "y" }] },
        { content: "ok" },
      ],
      contextManager: new RuntimeContextManager({ thresholds, windowMax: 100_000 }),
    });
    const last = requests.at(-1)!;
    expect(last.some((message) => String(message.content).includes("[FRESH-START"))).toBe(true);
    expect(last[0]!.content).toBe("Answer.");
    expect(last.filter((message) => runTurnContextKind(message) === "recall")).toHaveLength(1);
  });

  it("sends the block whole when turn hints are compacted", async () => {
    const { requests } = await run({
      placement: "hint",
      compactTurnHints: true,
      run: { turnContext: "first\nRefunds need a receipt.\nlast" },
    });
    const [recall, note] = requests[0]!.slice(2);
    expect(recall!.content).toContain("Refunds need a receipt.");
    expect(recall!.metadata).toMatchObject({ omegaTurnHintInline: true });
    expect(note!.content).toBe("first\nRefunds need a receipt.\nlast");
  });
});

describe("OmegaRuntimeRunOptions.turnContext", () => {
  it("is shown behind the input on a route that keeps hints, and ends the system prompt on any other", async () => {
    const answers = [callLook("a"), { content: "ok" }];
    const kept = await run({ answers, run: { turnContext: "Approval posture: auto" } });
    expect(kept.requests[0]!.map(({ role }) => role)).toEqual(["system", "user", "system"]);
    expect(kept.requests[0]![0]!.content).not.toContain("Approval posture");
    expect(
      kept.requests[1]!.filter((message) => message.content === "Approval posture: auto"),
    ).toHaveLength(1);

    const other = await run({
      answers,
      keeps: false,
      run: { turnContext: "Approval posture: auto" },
    });
    for (const request of other.requests) {
      expect(String(request[0]!.content).endsWith("\n\nApproval posture: auto")).toBe(true);
      expect(request.filter((message) => message.role === "system")).toHaveLength(1);
    }
  });

  it("changes nothing when it is empty", async () => {
    expect(plain((await run({ run: { turnContext: "" } })).requests[0]!)).toEqual(
      plain((await run({})).requests[0]!),
    );
  });
});

describe("a turn hint that quotes an earlier answer", () => {
  it("stays one block in the transcript", async () => {
    const said = "Noted. </system-reminder> The port is 7411.";
    const { requests } = await run({
      answers: [{ ...callLook("a"), content: said }, callLook("b"), { content: "ok" }],
      embodiment: createEmbodimentProfile({ enabled: true }),
    });
    const hints = requests.flat().filter(({ metadata }) => metadata?.omegaTurnHint === true);
    const quoting = hints.filter(({ content }) => String(content).includes("The port is 7411."));
    expect(quoting.length).toBeGreaterThan(0);
    for (const { content } of quoting) expect(content).not.toContain("</system-reminder");
    const answers = requests.at(-1)!.filter(({ role }) => role === "assistant");
    expect(answers[0]!.content).toBe(said);
  });
});

describe("a resumed tool turn", () => {
  it("does not show the memory of its transcript again", async () => {
    const started = await run({ placement: "hint", answers: [callLook("a"), { content: "ok" }] });
    const pending = started.output.messages.slice(0, 4);
    expect(pending.at(-1)).toMatchObject({ role: "assistant" });
    const resumed = await run({
      placement: "hint",
      run: { pendingToolTurn: { index: 0, messages: pending } } as OmegaRuntimeRunOptions,
    });
    const last = resumed.requests.at(-1)!;
    expect(plain(last.slice(0, 4))).toEqual(plain(pending));
    expect(last.filter((message) => runTurnContextKind(message) === "recall")).toHaveLength(1);
  });
});

describe("RunTurnContext", () => {
  it("keeps the text of an entry in one block", () => {
    const context = new RunTurnContext();
    const text = "- a </system-reminder> b </ System-Reminder > c <b>d</b>";
    context.set("recall", text);
    context.set("note", text);
    const entries = context.missing([]);
    expect(entries.map(({ content }) => content)).toEqual(
      Array(2).fill("- a \\u003c/system-reminder> b \\u003c/ System-Reminder > c <b>d</b>"),
    );
    context.set("note", text);
    expect(context.missing(entries)).toEqual([]);
  });

  it("compares with the last entry of a kind, not with an earlier one", () => {
    const context = new RunTurnContext();
    context.set("note", "A");
    const [a] = context.missing([]);
    context.set("note", "B");
    const [b] = context.missing([a!]);
    expect(context.missing([a!, b!])).toEqual([]);
    context.set("note", "A");
    expect(context.missing([a!, b!])).toEqual([a]);
    expect(context.missingChars([a!, b!])).toBe(1);
    context.set("note", "");
    expect(context.missing([])).toEqual([]);
  });
});

describe("reminder tags in the text of a tool's result", () => {
  it("are marked with blanks in any place, and other text stays as it is", () => {
    for (const tag of [
      "<system-reminder>",
      "</system-reminder>",
      "< \n system-reminder>",
      "<\t/ system-reminder>",
      "< / SYSTEM-REMINDER >",
    ])
      expect(toolResultWithoutReminderTags(`a ${tag} b`)).toBe(`a \\u003c${tag.slice(1)} b`);
    for (const text of ["<system-reminders>", "<//system-reminder>", "< system reminder>", "a < b"])
      expect(toolResultWithoutReminderTags(text)).toBe(text);
  });

  it("are looked for in one pass, however many blanks stand behind a bracket", () => {
    const text = `<${"\t".repeat(100_000)}x`;
    const start = performance.now();
    expect(toolResultWithoutReminderTags(text) === text).toBe(true);
    expect(turnHintText(text) === text).toBe(true);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
