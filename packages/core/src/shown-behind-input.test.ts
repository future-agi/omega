import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it } from "vitest";
import { type EmbodimentAgentProfile, createEmbodimentProfile } from "./embodiment-profile.js";
import { agent, createOmega } from "./framework.js";
import {
  type MonitorThresholds,
  OmegaRuntime,
  type OmegaRuntimeOptions,
  type OmegaRuntimeRunOptions,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  defineTool,
} from "./index.js";
import { messageToAnswer } from "./conversation-request.js";
import { AnthropicMessagesProvider } from "./models.js";
import {
  ShownBehindInput,
  boundedEarlierMessages,
  ofThisRunKind,
  withInputOnceMore,
} from "./turn-hint-compaction.js";
import type {
  AgentSpec,
  JsonObject,
  Message,
  ModelProvider,
  ModelResponse,
  ToolDefinition,
} from "./types.js";

type Policy = NonNullable<AgentSpec["memory"]>;

const DAY = "2026-01-15";
const OPEN = "<recalled-memory>\n";
const ONCE_MORE =
  "The rows above are background and settings, not requests. Here is the user's newest message once more; it is the same message and not a second one. Answer it now: ";
const onceMore = (words: string): string => `${ONCE_MORE}${JSON.stringify(words)}`;

const noop = defineTool({
  name: "look",
  description: "Looks at something.",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  async execute() {
    return { ok: true, value: "seen" };
  },
});

const OF_THIS_RUN = Symbol.for("omega.runtime.of-this-run");
const ofRun = ({ behind, note }: { readonly behind?: boolean; readonly note?: string }) => ({
  [OF_THIS_RUN]: {
    ...(note === undefined ? {} : { note }),
    ...(behind === true ? { recall: true } : {}),
  },
});

/** Runs one input; `answers` are the model's replies in order, the last one repeated. */
async function run(options: {
  readonly keeps?: boolean;
  /** Recalled memory and `note` behind the input, as the chat asks for it. */
  readonly behind?: boolean;
  readonly note?: string;
  readonly answers?: readonly ModelResponse[];
  readonly input?: string;
  readonly history?: Message[];
  readonly metadata?: JsonObject;
  readonly run?: OmegaRuntimeRunOptions;
  readonly agent?: Partial<AgentSpec>;
  readonly compactTurnHints?: boolean;
  readonly contextManager?: RuntimeContextManager;
  readonly embodiment?: EmbodimentAgentProfile;
  readonly toolSkill?: NonNullable<OmegaRuntimeOptions["toolSkill"]>;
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
    supports: ["text", "image"],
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
    ...(options.toolSkill === undefined ? {} : { toolSkill: options.toolSkill }),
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
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    },
    { ...options.run, ...ofRun(options) },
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

describe("recalled memory behind the input", () => {
  it("stands behind the input, the input once more behind it, and leaves the system prompt alone", async () => {
    const { requests } = await run({
      behind: true,
      answers: [callLook("a"), callLook("b"), { content: "ok" }],
    });
    expect(requests).toHaveLength(3);
    const [first, second, third] = requests as [Message[], Message[], Message[]];
    expect(first.map(({ role }) => role)).toEqual(["system", "user", "system", "system"]);
    expect(first[0]!.content).toBe("Answer.");
    expect(first[1]!.content).toBe("Status?");
    expect(String(first[2]!.content).startsWith(`${OPEN}Memory context:\n`)).toBe(true);
    expect(first[2]!.content).toContain("Refunds need a receipt.");
    expect(first[2]!.metadata).toMatchObject({ omegaTurnHint: true, omegaOfThisRun: "recall" });
    expect(first[3]).toMatchObject({
      content: onceMore("Status?"),
      metadata: { omegaTurnHint: true },
    });
    // Behind a tool's result it is not said again.
    expect(second.at(-1)!.role).toBe("tool");
    expect(third.at(-1)!.role).toBe("tool");
    // Each later request begins with the one before it, and the memory is sent once.
    expect(plain(second.slice(0, first.length))).toEqual(plain(first));
    expect(plain(third.slice(0, second.length))).toEqual(plain(second));
    expect(third.filter((message) => ofThisRunKind(message) === "recall")).toHaveLength(1);
  });

  it("holds what the system prompt holds under the default placement", async () => {
    const system = String((await run({})).requests[0]![0]!.content);
    const hint = String((await run({ behind: true })).requests[0]![2]!.content);
    const same = (text: string) => text.replace(/\[block:[^\]]+\]/gu, "[block]");
    expect(same(hint)).toBe(
      same(`${OPEN}${system.slice("Answer.\n\n".length)}\n</recalled-memory>`),
    );
  });

  it("does what the default does on a route that keeps no hints, and with prompt caching off", async () => {
    for (const shared of [{ keeps: false }, { agent: { promptCaching: false } }] as const) {
      const before = await run({ ...shared });
      const after = await run({ ...shared, behind: true });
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
    const atlas = agent({
      id: "atlas",
      name: "Atlas",
      instructions: "Answer.",
      model: provider.id,
      memory,
    });
    const app = createOmega({ agents: [atlas], providers: [provider], memory: store });
    await app.runtime.run(
      atlas.spec,
      { input: "Status?", sessionId: "s", userId: "rhea", currentDate: DAY },
      ofRun({ behind: true }),
    );
    const [first, second, third] = requests as [Message[], Message[], Message[]];
    expect(third[0]!.content).toBe("Answer.");
    expect(plain(second.slice(0, first.length))).toEqual(plain(first));
    expect(plain(third.slice(0, second.length))).toEqual(plain(second));
    // The new text stands below the old one, and no memory behind a tool's result.
    expect(second.map(({ role }) => role).slice(-3)).toEqual(["system", "assistant", "tool"]);
    expect(third.map(({ role }) => role).slice(-2)).toEqual(["assistant", "tool"]);
    const shown = second.filter((message) => ofThisRunKind(message) === "recall");
    expect(shown.at(-1)!.content).toMatch(
      /^Memory changed during this run\. This replaces the recalled memory above\.\n<recalled-memory>\n/u,
    );
    expect(shown.at(-1)!.content).toContain("Prefers aisle seats.");
    expect(third.filter((message) => ofThisRunKind(message) === "recall")).toHaveLength(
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
      behind: true,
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
    expect(last.filter((message) => ofThisRunKind(message) === "recall")).toHaveLength(1);
  });

  it("sends the block whole when turn hints are compacted", async () => {
    const { requests } = await run({
      behind: true,
      compactTurnHints: true,
      note: "first\nRefunds need a receipt.\nlast",
    });
    const [recall, note, last] = requests[0]!.slice(2);
    expect(last).toMatchObject({
      content: onceMore("Status?"),
      metadata: { omegaTurnHintInline: true },
    });
    expect(recall!.content).toContain("Refunds need a receipt.");
    expect(recall!.metadata).toMatchObject({ omegaTurnHintInline: true });
    expect(note!.content).toBe("first\nRefunds need a receipt.\nlast");
  });
});

describe("the note of a run", () => {
  it("is shown behind the input on a route that keeps hints, and ends the system prompt on any other", async () => {
    const answers = [callLook("a"), { content: "ok" }];
    const kept = await run({ answers, note: "Approval posture: auto" });
    expect(kept.requests[0]!.map(({ role }) => role)).toEqual(["system", "user", "system"]);
    expect(kept.requests[0]![0]!.content).not.toContain("Approval posture");
    // A run that is not the chat's has the note there, and nothing is said once more.
    expect(kept.requests[0]!.at(-1)!.content).toBe("Approval posture: auto");
    const chat = await run({ answers, note: "Approval posture: auto", behind: true });
    expect(chat.requests[0]!.slice(-2).map(({ content }) => content)).toEqual([
      "Approval posture: auto",
      onceMore("Status?"),
    ]);
    expect(
      kept.requests[1]!.filter((message) => message.content === "Approval posture: auto"),
    ).toHaveLength(1);

    const other = await run({
      answers,
      keeps: false,
      note: "Approval posture: auto",
    });
    for (const request of other.requests) {
      expect(String(request[0]!.content).endsWith("\n\nApproval posture: auto")).toBe(true);
      expect(request.filter((message) => message.role === "system")).toHaveLength(1);
    }
  });

  it("changes nothing when it is empty", async () => {
    expect(plain((await run({ note: "" })).requests[0]!)).toEqual(
      plain((await run({})).requests[0]!),
    );
  });
});

describe("what the model reads last", () => {
  const LONG = `Minutes of the meeting. ${"The forklift waits in aisle five. ".repeat(300)}What is the most important point?`;

  it("is the person's message in ten messages in a row, with notes of earlier turns and old messages out of memory", async () => {
    const embodiment = createEmbodimentProfile({ enabled: true });
    const history: Message[] = [];
    const last: string[] = [];
    let before: Message[] = [];
    for (let turn = 1; turn <= 10; turn += 1) {
      const input = `Question ${turn}?`;
      const { requests } = await run({
        behind: true,
        note: `Turn ${turn}`,
        input,
        history: [...history],
        embodiment,
      });
      const [request] = requests as [Message[]];
      last.push(String(request.at(-1)!.content));
      // A vendor that keeps a beginning up to the newest message of the person's finds it again: it is the same up to and with the question before.
      const [now, then] = [plain(request), plain(before)].map((rows) =>
        rows.map((row) => JSON.stringify(row)),
      );
      const same = now!.findIndex((row, index) => row !== then![index]);
      if (turn > 1) expect(same).toBeGreaterThanOrEqual(history.length);
      expect(JSON.stringify(request).split(ONCE_MORE)).toHaveLength(2);
      before = request;
      history.push({ role: "user", content: input }, { role: "assistant", content: "ok" });
    }
    expect(last).toEqual(
      Array.from({ length: 10 }, (_, index) => onceMore(`Question ${index + 1}?`)),
    );
  });

  it("is the message, and behind it only what the run knows of its tools", async () => {
    const hint =
      '[TOOL-SKILL] "look" is RELIABLE (success ~99% over 9 calls). Reuse the working pattern.';
    const toolSkill = {
      recall: () => ({ hint, recalledFor: ["look"] }),
      observeToolOutcome: () => undefined,
    } as unknown as NonNullable<OmegaRuntimeOptions["toolSkill"]>;
    const { requests, output } = await run({
      behind: true,
      note: "Approval posture: auto",
      toolSkill,
    });
    const last = ["Approval posture: auto", onceMore("Status?"), hint];
    expect(requests[0]!.slice(-3).map(({ content }) => content)).toEqual(last);
    expect(output.messages.slice(3, 6).map(({ content }) => content)).toEqual(last);
  });

  it("is never recalled memory, also when a cut has left only a quote of the person's message", async () => {
    const thresholds: MonitorThresholds = {
      compactAtTokenFraction: 0.8,
      consolidateAtEpisodicPressure: 1_000_000,
      stuckRepeatCount: 1_000_000,
      stallTurns: 1_000_000,
      maxFreshStarts: 0,
    };
    const history = Array.from(
      { length: 12 },
      (_, index): Message => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `Earlier ${index}. ${"A long line of talk. ".repeat(60)}`,
      }),
    );
    const step = (id: string): ModelResponse => ({
      ...callLook(id),
      content: `Step ${id}. ${"What this step found. ".repeat(300)}`,
    });
    const { requests } = await run({
      behind: true,
      note: "Approval posture: auto",
      input: `Look at all of it. ${"With care. ".repeat(400)}`,
      history,
      answers: [step("a"), step("b"), step("c"), step("d"), { content: "ok" }],
      contextManager: new RuntimeContextManager({ thresholds, windowMax: 6_000 }),
    });
    const isCut = requests.some(
      (messages) => !messages.some(({ content }) => String(content).startsWith("Look at all")),
    );
    expect(isCut).toBe(true);
    for (const messages of requests) {
      const rows = messages.flatMap((message, index) =>
        ofThisRunKind(message) === undefined ? [] : [index],
      );
      expect(rows).toHaveLength(2);
      const result = messages.findIndex(({ role }) => role === "tool");
      if (result >= 0) expect(Math.max(...rows)).toBeLessThan(result);
      for (const index of rows)
        expect(messages[index]!.metadata).toMatchObject({ omegaTurnHint: true });
      // What the run answers is said once more behind its first message only.
      const copy = messages.findIndex(({ content }) => String(content).startsWith(ONCE_MORE));
      if (messages !== requests[0]) expect(messages.at(-1)!.role).toBe("tool");
      if (copy >= 0 && result >= 0) expect(copy).toBeLessThan(result);
      expect(messages[0]!.content).toBe("Answer.");
    }
  });

  it("is a message with a picture too", async () => {
    const picture = { type: "image", mimeType: "image/png", data: "aGk=" } as const;
    const { requests } = await run({
      behind: true,
      input: [{ type: "text", text: "What is this?" }, picture] as unknown as string,
    });
    expect(requests[0]![1]).toMatchObject({
      role: "user",
      content: [{ text: "What is this?" }, picture],
    });
    expect(requests[0]!.at(-1)!.content).toBe(onceMore("What is this?"));
  });

  it("has the beginning and the end of a long message, and nothing that the program added to it", async () => {
    const [long] = (await run({ behind: true, input: LONG })).requests as [Message[]];
    expect(long[1]!.content).toBe(LONG);
    const start = LONG.slice(0, 300);
    expect(long.at(-1)!.content).toBe(onceMore(`${start} … ${LONG.slice(-300)}`));
    const whole = "y".repeat(600);
    expect((await run({ behind: true, input: whole })).requests[0]!.at(-1)!.content).toBe(
      onceMore(whole),
    );
    const input = "FILE a.txt\nport 1\n\nWhich port?";
    const metadata = { omegaUserSpan: [19, 30, 30] };
    expect((await run({ behind: true, input, metadata })).requests[0]!.at(-1)!.content).toBe(
      onceMore("Which port?"),
    );
  });

  it("is the order to go on, when the runtime ends the request with one", () => {
    const rows: Message[] = [
      { role: "system", content: "note" },
      { role: "user", content: "Go on." },
    ];
    expect(withInputOnceMore(rows, { words: "Status?", isOfUser: true })).toEqual(rows);
    expect(withInputOnceMore([], { words: "Status?", isOfUser: true })).toEqual([]);
    expect(withInputOnceMore(rows.slice(0, 1), { words: "", isOfUser: true })).toEqual(
      rows.slice(0, 1),
    );
  });

  it("calls a message that nobody typed no message of the user's", async () => {
    const metadata = { omegaSyntheticTurn: "schedule" };
    const [request] = (await run({ behind: true, input: "Write the report.", metadata })).requests;
    expect(request!.at(-1)!.content).toBe(
      onceMore("Write the report.").replace("the user's newest", "the newest"),
    );
  });

  it("is a later message of the person's when one came during the run, and never a tool's result or another agent's note", () => {
    const talk: Message[] = [
      { role: "system", content: "Answer." },
      { role: "user", content: "Status?" },
    ];
    expect(messageToAnswer(talk)).toEqual({ words: "Status?", isOfUser: true });
    const worked: Message[] = [
      ...talk,
      { role: "tool", content: "seen", toolCallId: "a" } as Message,
    ];
    expect(messageToAnswer(worked)).toBeUndefined();
    const note = (content: string): Message[] => [...worked, { role: "user", content }];
    expect(messageToAnswer(note("[steer from user] And Berlin?"))?.isOfUser).toBe(true);
    expect(messageToAnswer(note("[steer from scout] Berlin is done."))).toBeUndefined();
  });

  it("is no old message: each is marked, and all together are bounded", () => {
    const entry = (content: string, tags = ["conversation"]) => ({ record: { content, tags } });
    // As the chat saves what it is asked to remember: with the tag of its messages as well.
    const tags = ["user-fact", "conversation"];
    const fact = entry(`A saved fact. ${"x".repeat(20_000)}`, tags);
    const given = [
      entry("Ines is away from 8 to 19 February."),
      ...Array.from({ length: 6 }, () => entry(LONG)),
      fact,
    ];
    const bounded = boundedEarlierMessages(given).map(({ record }) => record.content);
    expect(bounded[0]).toBe("Said earlier, not a request now: Ines is away from 8 to 19 February.");
    // The best long one goes along whole: what is asked for can stand in its middle.
    expect(bounded[1]).toBe(`Said earlier, not a request now: ${LONG}`);
    expect(bounded[2]).toMatch(
      /^Said earlier, not a request now: Minutes of the meeting\..* … .*important point\?$/u,
    );
    expect(bounded.at(-1)).toBe(fact.record.content);
    expect(bounded.slice(0, -1).join("").length).toBeLessThan(LONG.length + 4_400);
    const [endless] = boundedEarlierMessages([entry("x".repeat(50_000))]);
    expect(endless!.record.content.length).toBeLessThan(12_100);
  });

  it("is the message at Anthropic as well, and what the vendor has read stays the same up to the message before", async () => {
    const bodies: {
      system: { text: string }[];
      messages: { role: string; content: { text: string }[] }[];
    }[] = [];
    const anthropic = new AnthropicMessagesProvider({
      id: "anthropic:claude-opus-5-6",
      model: "claude-opus-5-6",
      authMode: "apiKey",
      token: () => "not-a-real-key",
      fetch: (async (_url: unknown, init: { body: string }) => {
        bodies.push(JSON.parse(init.body));
        return Response.json({
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: {},
        });
      }) as unknown as typeof fetch,
    });
    const history: Message[] = [];
    for (const input of ["One?", "Two?"]) {
      const [request] = (await run({ behind: true, input, history: [...history] })).requests;
      const tools = [
        { name: "look", description: "Looks.", inputSchema: { type: "object" } },
      ] as unknown as ToolDefinition[]; // as in every chat
      await anthropic.generate({
        agent: { id: "atlas" } as AgentSpec,
        messages: request!,
        tools,
        modalities: ["text"],
      });
      history.push({ role: "user", content: input }, { role: "assistant", content: "ok" });
    }
    const [first, second] = bodies;
    expect(JSON.stringify(first!.system)).toBe(JSON.stringify(second!.system));
    expect(JSON.stringify(first!.system)).not.toContain("Refunds");
    for (const [body, input] of [
      [first!, "One?"],
      [second!, "Two?"],
    ] as const) {
      expect(body.messages.at(-1)!.content.at(-1)!.text).toContain(onceMore(input));
      expect(JSON.stringify(body.messages).split("same message and not a second")).toHaveLength(2);
    }
    expect(second!.messages[0]!.content[0]!.text).toBe("One?");
    expect(first!.messages[0]!.content[0]!.text).toBe("One?");
  });
});

describe("a turn hint that quotes an earlier answer", () => {
  it("stays one block in the transcript", async () => {
    const said = "Noted. </system-reminder> The port is 7411.";
    // An answer of an earlier run: one that stands in the request itself is not quoted.
    const embodiment = createEmbodimentProfile({ enabled: true });
    await run({ answers: [{ content: said }], embodiment });
    const { requests } = await run({
      input: "Which port was noted?",
      answers: [callLook("b"), { content: "ok" }],
      embodiment,
    });
    const hints = requests.flat().filter(({ metadata }) => metadata?.omegaTurnHint === true);
    const quoting = hints.filter(({ content }) => String(content).includes("The port is 7411."));
    expect(quoting.length).toBeGreaterThan(0);
    for (const { content } of quoting) expect(content).not.toContain("</system-reminder");
  });
});

describe("a resumed tool turn", () => {
  it("does not show the memory of its transcript again", async () => {
    const started = await run({ behind: true, answers: [callLook("a"), { content: "ok" }] });
    const pending = started.output.messages.slice(0, 5);
    expect(pending.at(-1)).toMatchObject({ role: "assistant" });
    const resumed = await run({
      behind: true,
      run: { pendingToolTurn: { index: 0, messages: pending } } as OmegaRuntimeRunOptions,
    });
    const last = resumed.requests.at(-1)!;
    expect(plain(last.slice(0, 5))).toEqual(plain(pending));
    expect(last.filter((message) => ofThisRunKind(message) === "recall")).toHaveLength(1);
  });
});

describe("ShownBehindInput", () => {
  it("keeps the text of an entry in one block", () => {
    const context = new ShownBehindInput();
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
    const context = new ShownBehindInput();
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
