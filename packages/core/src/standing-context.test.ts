import { describe, expect, it } from "vitest";
import { estimateContextTokens } from "./context-budget.js";
import {
  ChatCompletionsCompatibleProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  defineTool,
  finishedCallsText,
  type ModelRequest,
} from "./index.js";
import {
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
} from "./provider-secret-mask.js";
import type { Message, ModelProvider } from "./types.js";

const thresholds = {
  compactAtTokenFraction: 0.7,
  consolidateAtEpisodicPressure: 10_000,
  stuckRepeatCount: 3,
  stallTurns: 10_000,
  maxFreshStarts: 3,
};
const PIN = `Pinned context:\n${Array.from({ length: 300 }, (_, i) => `line ${i} of the pinned file`).join("\n")}`;
const pin: Message = {
  role: "user",
  content: PIN,
  metadata: {
    omegaContextPinned: true,
    omegaStableCacheBreakpoint: true,
    omegaSyntheticTurn: "pinned-context",
  },
};
const system: Message = { role: "system", content: "Keep state" };
/** What a chat moves out of the system prompt for one turn, so that the files stand in front of it. */
const turnContext: Message = {
  role: "system",
  content: "Project memory blocks: ship the demo",
  metadata: { omegaTurnHint: true, omegaSyntheticTurn: "turn-context" },
};
const anchor = { systemPrompt: "Keep state", goal: "Continue", constraints: [] };
const conversation = (count: number): Message[] =>
  Array.from(
    { length: count },
    (_, i): Message => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `turn ${i}: ${"word ".repeat(240)}`,
    }),
  );
const manager = (windowMax: number, engageMinTokens?: number) =>
  new RuntimeContextManager({
    thresholds,
    windowMax,
    ...(engageMinTokens === undefined ? {} : { engageMinTokens }),
  });

describe("standing context (the pinned files of a chat)", () => {
  it("goes whole and right behind the system prompt, however full the window is", async () => {
    for (const count of [1, 9, 41]) {
      const { turnMessages } = await manager(12_000).assemble({
        turn: 1,
        anchor,
        messages: [system, pin, ...conversation(count)],
      });
      expect(turnMessages[0]!.role).toBe("system");
      expect(turnMessages[1]!.content).toBe(PIN);
      expect(turnMessages.filter((message) => message.content === PIN)).toHaveLength(1);
      expect(turnMessages.at(-1)!.content).toBe(conversation(count).at(-1)!.content);
    }
  });

  it("is counted, so older turns get only the room it leaves", async () => {
    // The files take more than half of the window, as several pinned files of a long chat do.
    const files = { ...pin, content: PIN.repeat(8) };
    const windowMax = Math.ceil(estimateContextTokens([files]) * 1.3);
    const result = await manager(windowMax, 1_000_000).assemble({
      turn: 1,
      anchor,
      messages: [system, files, ...conversation(41)],
    });
    expect(result.evictedCount).toBeGreaterThan(0);
    expect(result.turnMessages.some((message) => message.content === files.content)).toBe(true);
    expect(estimateContextTokens(result.turnMessages)).toBeLessThanOrEqual(windowMax);
    expect(result.estTokens).toBeGreaterThan(estimateContextTokens([files]));
  });

  it("leaves another pinned message, such as a compaction summary, where it was", async () => {
    const summary: Message = {
      role: "user",
      content: "[SUMMARY]\nEarlier work.",
      metadata: { omegaContextPinned: true, omegaStableCacheBreakpoint: true },
    };
    const { turnMessages } = await manager(100_000).assemble({
      turn: 1,
      anchor,
      messages: [system, ...conversation(3), summary, ...conversation(1)],
    });
    expect(turnMessages.slice(0, 3).map((message) => message.role)).toEqual([
      "system",
      "developer",
      "user",
    ]);
    expect(turnMessages[2]!.content).toBe(summary.content);
  });

  it("comes with the turn's context and recalled memory, also when the messages that carried them are cut", async () => {
    const recalled = `<recalled-memory>\nMemory context:\n${"The codename is heron.\n".repeat(200)}</recalled-memory>`;
    const request: Message = { role: "user", content: `${recalled}\n\nRead the ledgers.` };
    const work = (steps: number) =>
      Array.from({ length: steps }, (_, i): Message[] => [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: `c${i}`, name: "read", arguments: { part: i } }],
        },
        { role: "tool", content: `part ${i} ${"word ".repeat(300)}`, toolCallId: `c${i}` },
      ]).flat();
    const texts = (messages: readonly Message[]) =>
      messages.map((message) => String(message.content));
    for (const [steps, cut] of [
      [1, false],
      [40, true],
    ] as const) {
      const { turnMessages, evictedCount, estTokens } = await manager(16_000).assemble({
        turn: 1,
        anchor,
        messages: [system, pin, ...conversation(2), turnContext, request, ...work(steps)],
      });
      expect(evictedCount > 0).toBe(cut);
      expect(turnMessages.includes(request)).toBe(!cut);
      const sent = texts(turnMessages);
      expect(sent.filter((text) => text === turnContext.content)).toHaveLength(1);
      expect(sent.filter((text) => text.includes(recalled))).toHaveLength(1);
      if (!cut) continue;
      expect(estTokens).toBeGreaterThan(estimateContextTokens(turnMessages) * 0.95);
      expect(sent.slice(1, 4)).toEqual([PIN, turnContext.content, recalled]);
      // The record of what was dropped names the user's words, not the block in front of them.
      const record = sent.find((text) => text.startsWith("[EARLIER IN THIS TASK]"));
      expect(record).toContain("- Read the ledgers.");
      expect(record).not.toContain("recalled-memory");
    }
  });

  it("stays in place through the compactions of a run, and only the earlier summary is replaced", async () => {
    const recalled = "<recalled-memory>\nThe codename is heron.\n</recalled-memory>";
    const folded: string[] = [];
    const compacting = new RuntimeContextManager({
      thresholds,
      windowMax: 8_000,
      compactionKeepRecent: 2,
      transcriptSummarizer: async ({ transcript }) => `summary ${folded.push(transcript)}`,
    });
    const compact = async (messages: readonly Message[]): Promise<readonly Message[]> => {
      const { compactedMessages } = await compacting.reviewTurn({
        turn: 1,
        anchor,
        messages,
        estTokens: 100_000,
        rotSignals: [],
        repeatCount: 0,
        turnsSinceCoreProgress: 0,
        sandboxId: "s",
      });
      return compactedMessages!;
    };
    const request: Message = { role: "user", content: `${recalled}\n\nRead the ledgers.` };
    const once = await compact([
      system,
      pin,
      ...conversation(4),
      turnContext,
      request,
      ...conversation(4),
    ]);
    const twice = await compact([...once, ...conversation(4)]);
    for (const [round, messages] of [once, twice].entries()) {
      expect(messages.slice(0, 4).map(({ content }) => content)).toEqual([
        system.content,
        PIN,
        turnContext.content,
        recalled,
      ]);
      expect(messages).toHaveLength(7);
      expect(messages[4]!.content).toContain(`summary ${round + 1}`);
      expect(messages.slice(5)).toEqual(conversation(4).slice(2));
    }
    expect(folded).toHaveLength(2);
    expect(folded.join("\n")).not.toContain("of the pinned file");
    expect(folded[1]).toContain("summary 1");
  });

  it("stays as it is beside the finished steps, which stand with the summary through two compactions", async () => {
    const folded: string[] = [];
    const compacting = new RuntimeContextManager({
      thresholds,
      windowMax: 32_000,
      compactionKeepRecent: 2,
      transcriptSummarizer: async ({ transcript }) => `summary ${folded.push(transcript)}`,
    });
    const compact = async (messages: readonly Message[]): Promise<readonly Message[]> => {
      const { compactedMessages } = await compacting.reviewTurn({
        turn: 1,
        anchor,
        messages,
        estTokens: 100_000,
        rotSignals: [],
        repeatCount: 0,
        turnsSinceCoreProgress: 0,
        sandboxId: "s",
      });
      return compactedMessages!;
    };
    const mail = (name: string): Message[] => [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: name, name: "send_mail", arguments: { to: `${name}@shop.test` } }],
      },
      {
        role: "tool",
        name: "send_mail",
        toolCallId: name,
        content: JSON.stringify({ sent: true }),
      },
    ];
    const count = (messages: readonly Message[], part: string): number =>
      JSON.stringify(messages).split(part).length - 1;
    const once = await compact([system, pin, ...mail("ann"), ...conversation(6)]);
    const twice = await compact([...once, ...mail("bob"), ...conversation(6)]);
    for (const [round, messages] of [once, twice].entries()) {
      // The view that is sent has the same: nothing pinned is put back a second time.
      const { turnMessages } = await compacting.assemble({ turn: 2, anchor, messages });
      for (const rows of [messages, turnMessages]) {
        expect(rows.filter((row) => row.metadata?.omegaSyntheticTurn === "pinned-context")).toEqual(
          [pin],
        );
        expect(rows.findIndex((row) => row.content === PIN)).toBe(1);
        expect(count(rows, "[STEPS ALREADY DONE]")).toBe(1);
        expect(count(rows, "[PROGRESS SUMMARY")).toBe(1);
        expect(count(rows, "ann@shop.test")).toBe(1);
        expect(count(rows, "bob@shop.test")).toBe(round);
        const summary = rows.find((row) => String(row.content).includes(`summary ${round + 1}`))!;
        expect(summary.content).toContain("ann@shop.test");
      }
    }
    expect(folded).toHaveLength(2);
    expect(folded.join("\n")).not.toContain("of the pinned file");
  });

  it("holds no finished steps, whatever a file says at its end", () => {
    const list = finishedCallsText(
      [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "a", name: "send_mail", arguments: { to: "ann@shop.test" } }],
        },
        { role: "tool", name: "send_mail", toolCallId: "a", content: "Sent." },
      ],
      8_000,
    )!;
    expect(list).toContain("ann@shop.test");
    const { omegaSyntheticTurn: _file, ...summary } = pin.metadata!;
    const content = `Notes\n\n${list}`;
    expect(finishedCallsText([{ role: "user", content, metadata: summary }], 8_000)).toBe(list);
    expect(finishedCallsText([{ ...pin, content }], 8_000)).toBeUndefined();
  });

  it("keeps recalled memory once while the request that carries it is recent", async () => {
    const recalled = "<recalled-memory>\nThe codename is heron.\n</recalled-memory>";
    const compacting = new RuntimeContextManager({
      thresholds,
      windowMax: 8_000,
      compactionKeepRecent: 1,
      transcriptSummarizer: async () => "earlier work",
    });
    const request: Message = { role: "user", content: `${recalled}\n\nRead the ledgers.` };
    const { compactedMessages } = await compacting.reviewTurn({
      turn: 1,
      anchor,
      messages: [system, pin, ...conversation(4), turnContext, request],
      estTokens: 100_000,
      rotSignals: [],
      repeatCount: 0,
      turnsSinceCoreProgress: 0,
      sandboxId: "s",
    });
    expect(compactedMessages!.slice(0, 3)).toEqual([system, pin, turnContext]);
    expect(compactedMessages!.slice(4)).toEqual([request]);
  });

  it.each([
    ["a conversation", conversation(2)],
    ["one request", [] as Message[]],
  ])(
    "is still sent, with the turn's context, after a fresh start in %s",
    async (_name, earlier) => {
      const seen: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "spin-fixture",
        supports: ["text"],
        async generate(request) {
          seen.push({ ...request, messages: [...request.messages] });
          return seen.length <= 2
            ? {
                content: "Spinning.",
                toolCalls: [{ id: `spin_${seen.length}`, name: "spin", arguments: { q: "same" } }],
              }
            : { content: "Done." };
        },
      };
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(
          defineTool({
            name: "spin",
            description: "Does nothing.",
            inputSchema: { type: "object", properties: { q: { type: "string" } } },
            async execute() {
              return { ok: true, value: "constant" };
            },
          }),
        ),
        trace,
        maxTurns: 8,
        contextManager: new RuntimeContextManager({
          thresholds: {
            ...thresholds,
            compactAtTokenFraction: 0.99,
            stuckRepeatCount: 2,
            maxFreshStarts: 1,
          },
          windowMax: 100_000,
        }),
      });
      await runtime.run(
        {
          id: "atlas",
          name: "Atlas",
          instructions: "Answer.",
          model: provider.id,
          tools: ["spin"],
          sandbox: { mode: "none" },
        },
        { input: "Status?", history: [pin, ...earlier, turnContext] },
      );
      expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
      for (const request of seen) {
        expect(request.messages[0]!.role).toBe("system");
        expect(request.messages[1]!.content).toBe(PIN);
        expect(request.messages.filter((message) => message.content === PIN)).toHaveLength(1);
        expect(
          request.messages.filter((message) => message.content === turnContext.content),
        ).toHaveLength(1);
      }
    },
  );
});

describe("standing context over Chat Completions", () => {
  /** The messages of the request body the provider sends for `messages`. */
  async function onTheWire(messages: readonly Message[]) {
    let body: { messages: { role: string; content: unknown }[] } | undefined;
    const provider = new ChatCompletionsCompatibleProvider({
      id: "m",
      model: "m",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "k",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
      }) as unknown as typeof fetch,
    });
    await provider.generate({ model: "m", messages: [...messages] } as unknown as ModelRequest);
    return body!.messages;
  }
  const goal: Message = { role: "developer", content: "Goal: ship" };
  const note: Message = { role: "system", content: "Budget is low" };
  const step: Message[] = [
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", arguments: {} }] },
    { role: "tool", content: "part 1", toolCallId: "c1" },
  ];
  const reminder = (text: string) => `<system-reminder>\n${text}\n</system-reminder>`;

  it("sends one system message, then user messages that take in what stood between the turns", async () => {
    const wire = await onTheWire([
      system,
      pin,
      goal,
      { role: "user", content: "One?" },
      { role: "assistant", content: "Yes." },
      turnContext,
      { role: "user", content: "Two?" },
      ...step,
      note,
    ]);
    expect(wire.map(({ role }) => role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "tool",
    ]);
    expect(wire[1]!.content).toBe(`${PIN}\n\n${reminder("Goal: ship")}\n\nOne?`);
    expect(wire[3]!.content).toBe(`${reminder(String(turnContext.content))}\n\nTwo?`);
    expect(wire[5]!.content).toBe(`part 1\n\n${reminder("Budget is low")}`);
  });

  it("keeps the images of a question, which never change how the files are sent", async () => {
    const image: Message = {
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image", mimeType: "image/png", data: "AA==" },
      ],
    };
    const parts = [
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
    ];
    const about = reminder(String(turnContext.content));
    // The first question has the image; the next request holds it as text.
    const first = await onTheWire([system, pin, turnContext, image]);
    const text: Message = { role: "user", content: "What is this?" };
    const second = await onTheWire([
      system,
      pin,
      text,
      { role: "assistant", content: "A cat." },
      turnContext,
      image,
    ]);
    expect(first.slice(1)).toEqual([
      { role: "user", content: `${PIN}\n\n${about}` },
      { role: "user", content: parts },
    ]);
    const upToPinEnd = (wire: unknown) =>
      JSON.stringify(wire).split("line 299 of the pinned file")[0];
    expect(upToPinEnd(second)).toBe(upToPinEnd(first));
    expect(second).toHaveLength(4);
    expect(second[3]!.content).toEqual([{ type: "text", text: about }, ...parts]);
  });

  it("masks a key in what it moves, and withholds it when the known keys cannot be read", async () => {
    const key = "known-secret-value-0123456789";
    const turns = [system, pin, { ...turnContext, content: `Token ${key}` }, conversation(1)[0]!];
    let remove = registerKnownSecretValuesSource(() => [key]);
    try {
      expect((await onTheWire(turns))[1]!.content).toContain(reminder("Token [redacted]"));
      remove();
      remove = registerKnownSecretValuesSource(() => ({ values: [], complete: false }));
      const withheld = String((await onTheWire(turns))[1]!.content);
      expect(withheld).not.toContain("Token");
      expect(withheld).toContain("turn 0: ");
    } finally {
      remove();
      resetKnownSecretValuesSourcesForTests();
    }
  });

  it("leaves a conversation without it as it is, also with a pinned summary at a cache breakpoint", async () => {
    const summary: Message = {
      role: "user",
      content: "[SUMMARY]",
      metadata: { omegaContextPinned: true, omegaStableCacheBreakpoint: true },
    };
    const wire = await onTheWire([system, summary, note, { role: "user", content: "Next?" }, note]);
    expect(wire).toEqual([
      { role: "system", content: "Keep state" },
      { role: "user", content: "[SUMMARY]" },
      { role: "system", content: "Budget is low" },
      { role: "user", content: "Next?" },
      { role: "system", content: "Budget is low" },
    ]);
  });
});
