/** A fact that the host wrote into a run's input is sent once when the run recalls it as well (`factsInInput`). */
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  SkillRegistry,
  ToolRegistry,
  createTenantScopedMemoryStore,
  defineTool,
  factsInInputText,
  type AgentSpec,
  type FactsInInput,
  type MemoryPolicy,
  type Message,
  type ModelRequest,
  type OmegaRuntimeRunOptions,
  type RunInput,
  type ToolExecutionContext,
} from "./index.js";

const HEADING = "Known facts:";
const ASKED = "When does the boat Swift go into the water?";
const BOAT = "The boat is called Swift.";
const DATE = "The boat Swift goes into the water in April.";
const KNOTS = "Tie a bowline.";
const TERN = "The boat has the name Tern now.";

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

/** One run with both facts in the store; `write` makes the input and the option from the ids of the two records. */
async function run(
  write: (ids: { boat: string; date: string }) => {
    readonly given: FactsInInput;
    readonly input?: RunInput["input"];
    readonly options?: OmegaRuntimeRunOptions;
  },
  policy: Partial<MemoryPolicy> = {},
  keepsTurnHints = false,
) {
  const memory = new InMemoryMemoryStore();
  const put = async (content: string) =>
    (
      await memory.put({
        scope: "workspace",
        workspaceId: "w",
        content,
        tags: ["user-fact"],
        importance: 0.9,
      })
    ).id;
  const { given, input, options } = write({ boat: await put(BOAT), date: await put(DATE) });
  const sent: ModelRequest[] = [];
  const agent: AgentSpec = {
    id: "assistant",
    name: "Assistant",
    instructions: "Answer.",
    model: "scripted",
    memory: { enabled: true, scopes: ["workspace"], ...policy },
  };
  await new OmegaRuntime({
    memory,
    providers: new ProviderRegistry().register({
      id: "scripted",
      supports: ["text", "image"],
      ...(keepsTurnHints ? { keepsTurnHints } : {}),
      async generate(request) {
        sent.push({ ...request, messages: [...request.messages] });
        return { content: "In April." };
      },
    }),
  }).run(
    agent,
    { input: input ?? `Style: short.\n\n${factsInInputText(given)}${ASKED}`, workspaceId: "w" },
    options ?? { factsInInput: given },
  );
  const { messages } = sent[0]!;
  return {
    times: (fact: string) => messages.map(textOf).join("\n").split(fact).length - 1,
    asked: messages.filter((message) => message.role === "user").at(-1)!,
  };
}
const facts = (ids: { boat: string; date: string }): FactsInInput => ({
  heading: HEADING,
  facts: [
    { id: ids.boat, text: BOAT },
    { id: ids.date, text: DATE },
  ],
});

describe("facts in the input of a run", () => {
  it.each([
    ["system", false],
    ["turn", false],
    ["hint", true],
    ["hint", false],
  ] as const)(
    "are sent once with recall in the %s place (hints kept: %s)",
    async (recallPlacement, hints) => {
      const { times, asked } = await run(
        (ids) => ({ given: facts(ids) }),
        { recallPlacement },
        hints,
      );
      expect([times(BOAT), times(DATE), times(HEADING)]).toEqual([1, 1, 0]);
      expect(textOf(asked).endsWith(`Style: short.\n\n${ASKED}`)).toBe(true);
    },
  );

  it("are sent twice without the option", async () => {
    const { times } = await run((ids) => ({ given: facts(ids), options: {} }));
    expect([times(BOAT), times(DATE)]).toEqual([2, 2]);
  });

  it("stay in the input when the run does not recall them", async () => {
    for (const policy of [
      { enabled: false },
      { scopes: ["session"] },
    ] satisfies Partial<MemoryPolicy>[]) {
      const { times, asked } = await run((ids) => ({ given: facts(ids) }), policy);
      expect([times(BOAT), times(DATE)]).toEqual([1, 1]);
      expect(textOf(asked)).toContain(`${HEADING}\n- ${BOAT}\n- ${DATE}\n\n${ASKED}`);
    }
  });

  it("go one by one: another record's fact, and a text the recalled memory does not show, stay", async () => {
    const { times, asked } = await run(({ boat, date }) => ({
      given: {
        heading: HEADING,
        facts: [
          { id: boat, text: BOAT },
          { id: "another", text: DATE },
          { id: date, text: "It goes in on 3 April." },
        ],
      },
    }));
    expect(times(BOAT)).toBe(1);
    expect(textOf(asked)).toContain(`${HEADING}\n- ${DATE}\n- It goes in on 3 April.\n\n${ASKED}`);
  });

  it("are taken out of the text beside a picture", async () => {
    const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" } as const;
    const { times, asked } = await run((ids) => {
      const given = facts(ids);
      return {
        given,
        input: [{ type: "text", text: `${factsInInputText(given)}${ASKED}` }, image],
      };
    });
    expect([times(BOAT), times(DATE)]).toEqual([1, 1]);
    expect(asked.content).toEqual([{ type: "text", text: ASKED }, image]);
  });

  /**
   * A run with two facts and a skill that asks for the same tool three times in a row: the first two calls make it start
   * fresh, the third comes after that. Counts each text in each request.
   */
  async function stuckRun(
    policy: Partial<MemoryPolicy>,
    {
      keepsTurnHints = false,
      engageMinTokens,
      earlier = false,
      store = new InMemoryMemoryStore(),
      onLook = async () => undefined,
      signal,
      record = {},
      texts = [BOAT, DATE],
      input,
      pause,
    }: {
      readonly keepsTurnHints?: boolean;
      readonly engageMinTokens?: number | undefined;
      readonly earlier?: boolean;
      readonly store?: InMemoryMemoryStore;
      readonly signal?: AbortSignal;
      readonly record?: { readonly sessionId?: string; readonly orgId?: string };
      /** The two facts; `onLook` gets the id of the first one. */
      readonly texts?: readonly [string, string];
      readonly input?: string;
      /** The run is one that goes on from the first tool call of an earlier run; this happens in between. */
      readonly pause?: (boat: string) => Promise<void>;
      readonly onLook?: (
        look: number,
        boat: string,
        context: ToolExecutionContext,
      ) => Promise<void>;
    } = {},
  ) {
    const put = async (text: string) => ({
      text,
      id: (
        await store.put({
          scope: "workspace",
          workspaceId: "w",
          content: text,
          tags: ["user-fact"],
          importance: 0.9,
          ...record,
        })
      ).id,
    });
    const given: FactsInInput = {
      heading: HEADING,
      facts: [await put(texts[0]), await put(texts[1])],
    };
    const search = vi.spyOn(store, "search");
    const sent: string[] = [];
    const systems: string[] = [];
    let looks = 0;
    let calls = pause === undefined ? 3 : 1;
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      memory: store,
      trace,
      maxTurns: 8,
      skills: new SkillRegistry().register({
        name: "knots",
        version: "1.0.0",
        description: "Knots.",
        instructions: KNOTS,
      }),
      providers: new ProviderRegistry().register({
        id: "scripted",
        supports: ["text"],
        ...(keepsTurnHints ? { keepsTurnHints } : {}),
        async generate(request) {
          // With more records than places a recall first asks the model which to take; the ranked list serves here.
          if (request.tools.length === 0) return { content: "" };
          sent.push(request.messages.map(textOf).join("\n"));
          systems.push(textOf(request.messages[0]!));
          // Some providers refuse a request with an empty message of the user.
          const said = request.messages.filter(({ role }) => role === "user").map(textOf);
          expect(said.every((text) => text.trim().length > 0)).toBe(true);
          return sent.length > calls
            ? { content: "In April." }
            : {
                content: "Looking.",
                toolCalls: [{ id: `look_${sent.length}`, name: "look", arguments: {} }],
              };
        },
      }),
      tools: new ToolRegistry().register(
        defineTool({
          name: "look",
          description: "Looks at the harbour.",
          inputSchema: { type: "object", properties: {} },
          async execute(_input, context) {
            looks += 1;
            await onLook(looks, given.facts[0]!.id, context);
            return { ok: true, value: "fog" };
          },
        }),
      ),
      contextManager: new RuntimeContextManager({
        windowMax: 100_000,
        ...(engageMinTokens === undefined ? {} : { engageMinTokens }),
        thresholds: {
          compactAtTokenFraction: 0.99,
          consolidateAtEpisodicPressure: 1_000_000,
          stuckRepeatCount: 2,
          stallTurns: 1_000_000,
          maxFreshStarts: 1,
        },
      }),
    });
    const agent: AgentSpec = {
      id: "assistant",
      name: "Assistant",
      instructions: "Answer.",
      model: "scripted",
      tools: ["look"],
      skills: ["knots"],
      sandbox: { mode: "none" },
      memory: { enabled: true, scopes: ["workspace"], ...policy },
    };
    const start = (more: OmegaRuntimeRunOptions = {}) =>
      runtime.run(
        agent,
        {
          input: input ?? `${factsInInputText(given)}${ASKED}`,
          workspaceId: "w",
          ...(record.orgId === undefined ? {} : { orgId: record.orgId }),
          ...(earlier
            ? {
                history: [
                  { role: "user", content: "Is the harbour open?" },
                  { role: "assistant", content: "Yes." },
                ],
              }
            : {}),
        },
        {
          factsInInput: given,
          goalInput: ASKED,
          ...(signal === undefined ? {} : { signal }),
          ...more,
        },
      );
    if (pause === undefined) await start();
    else {
      const { messages } = await start();
      const pending = messages.slice(0, messages.findIndex(({ toolCalls }) => toolCalls) + 1);
      await pause(given.facts[0]!.id);
      sent.length = 0;
      calls = 3;
      await start({ pendingToolTurn: { index: 0, messages: pending } });
    }
    expect(trace.events.filter(({ kind }) => kind === "context.fresh_start")).toHaveLength(1);
    const fresh = sent.findIndex((text) => text.includes("[FRESH-START"));
    if (pause === undefined) expect(fresh).toBe(2);
    // A run reports its recall once, whatever a fresh start has to look up again.
    expect(trace.events.filter(({ kind }) => kind === "memory.recalled")).toHaveLength(
      pause === undefined ? 1 : 2,
    );
    return {
      times: (part: string) => sent.map((text) => text.split(part).length - 1),
      searches: search.mock.calls.length,
      asked: search.mock.calls.map(([{ text }]) => text),
      systems,
      fresh,
    };
  }
  const erase =
    (store: InMemoryMemoryStore) =>
    async (look: number, boat: string): Promise<void> => {
      if (look === 1) await store.delete(boat);
    };

  describe.each([
    ["system", false],
    ["turn", false],
    ["hint", true],
    ["hint", false],
  ] as const)(
    "with recall in the %s place (hints kept: %s), when a stuck run starts fresh",
    (recallPlacement, keepsTurnHints) => {
      it.each([
        [8_000, true],
        [8_000, false],
        [undefined, true],
        [undefined, false],
      ])(
        "are in the fresh request once, as the skill is (context manager from %s tokens on, earlier turns: %s)",
        async (engageMinTokens, earlier) => {
          const options = { keepsTurnHints, engageMinTokens, earlier };
          const { times, searches, systems } = await stuckRun({ recallPlacement }, options);
          expect(searches).toBe(1);
          expect(systems[2]).toBe(systems[0]); // a prompt cache still fits
          for (const text of [BOAT, DATE, KNOTS]) expect(times(text)).toEqual([1, 1, 1, 1]);

          // One of them is erased during the first attempt: it does not come back, and the rest stays.
          const store = new InMemoryMemoryStore();
          const after = await stuckRun(
            { recallPlacement },
            { ...options, store, onLook: erase(store) },
          );
          expect(after.times(BOAT)).toEqual([1, 1, 0, 0]);
          for (const text of [DATE, KNOTS]) expect(after.times(text)).toEqual([1, 1, 1, 1]);
          expect(after.searches).toBe(2); // memory is searched again only then
        },
      );
    },
  );

  it("are looked up one by one in a store that only gets a record by its id", async () => {
    for (const gone of [undefined, null]) {
      for (const erased of [false, true]) {
        const store = new InMemoryMemoryStore();
        const get = store.get.bind(store);
        Object.defineProperty(store, Symbol.for("omega.memory.findLive"), { value: undefined });
        Object.defineProperty(store, "get", {
          value: async (id: string) => (await get(id)) ?? gone,
        });
        const { times, searches } = await stuckRun(
          {},
          { store, ...(erased ? { onLook: erase(store) } : {}) },
        );
        expect(times(BOAT)).toEqual(erased ? [1, 1, 0, 0] : [1, 1, 1, 1]);
        expect(times(DATE)).toEqual([1, 1, 1, 1]);
        expect(searches).toBe(erased ? 2 : 1);
      }
    }
  });

  describe.each([
    ["system", false],
    ["turn", false],
    ["hint", true],
    ["hint", false],
  ] as const)(
    "when a fresh start recalls other records than the run began with (%s place, hints kept: %s)",
    (recallPlacement, keepsTurnHints) => {
      it.each([true, false])("are there once (earlier turns: %s)", async (earlier) => {
        // Room for one record: the date is recalled and the boat's name stands in the message, until the date is erased.
        const store = new InMemoryMemoryStore();
        const first = await stuckRun(
          { recallPlacement, topK: 1 },
          { keepsTurnHints, earlier, store, texts: [DATE, BOAT], onLook: erase(store) },
        );
        expect(first.searches).toBe(2);
        expect(first.times(DATE)).toEqual([1, 1, 0, 0]);
        expect(first.times(BOAT)).toEqual([1, 1, 1, 1]);
        expect(first.times(HEADING)).toEqual([1, 1, 0, 0]);
        // Neither the search nor a request that has the model select records holds the erased one again.
        expect(first.asked.map((text) => text.includes(DATE))).toEqual([true, false]);
        expect(first.asked.at(-1)).toContain(BOAT);

        // Room for both: they are recalled, until the date is erased and a second recall leaves the name out.
        const full = new InMemoryMemoryStore();
        const second = await stuckRun(
          { recallPlacement },
          {
            keepsTurnHints,
            earlier,
            store: full,
            texts: [DATE, BOAT],
            onLook: async (look, date) => {
              await erase(full)(look, date);
              vi.mocked(full.search).mockResolvedValue([]);
            },
          },
        );
        expect(second.searches).toBe(2);
        expect(second.times(DATE)).toEqual([1, 1, 0, 0]);
        expect(second.times(BOAT)).toEqual([1, 1, 1, 1]);
        expect(second.times(HEADING)).toEqual([0, 0, 1, 1]);
      });
    },
  );

  it("are not added by a fresh start to an input that did not hold them", async () => {
    const record = { sessionId: "another-conversation" };
    const { times } = await stuckRun({}, { record, input: ASKED });
    for (const text of [BOAT, DATE]) expect(times(text)).toEqual([0, 0, 0, 0]);
  });

  it.each([
    ["cannot look a record up by its id", undefined],
    [
      "fails to look a record up",
      async () => {
        throw new Error("The store is closed.");
      },
    ],
  ])("do not come back after an erase from a store that %s", async (_what, lookUp) => {
    const store = new InMemoryMemoryStore();
    const hidden = { value: lookUp, configurable: true };
    Object.defineProperty(store, "get", hidden);
    Object.defineProperty(store, Symbol.for("omega.memory.findLive"), hidden);
    const { times } = await stuckRun({}, { store, onLook: erase(store) });
    expect(times(BOAT)).toEqual([1, 1, 0, 0]);
    expect(times(DATE)).toEqual([1, 1, 1, 1]);
  });

  it.each([
    ["system", false],
    ["turn", false],
    ["hint", true],
    ["hint", false],
  ] as const)(
    "do not come back after an erase when memory cannot be recalled again (%s place, hints kept: %s)",
    async (recallPlacement, keepsTurnHints) => {
      for (const [failing, shared] of [
        ["search", true],
        ["listBlocks", true],
        ["search", false],
        ["listBlocks", false],
      ] as const) {
        const store = new InMemoryMemoryStore();
        const block = await store.createBlock({
          label: "log",
          scope: "agent",
          content: "Fog at noon.",
          agentIds: ["assistant"],
        });
        const { times } = await stuckRun(
          { recallPlacement, sharedBlockIds: [shared ? block.id : "no-such-block"] },
          {
            keepsTurnHints,
            store,
            onLook: async (look, boat) => {
              await erase(store)(look, boat);
              const fail = async () => Promise.reject(new Error("The store is closed."));
              if (failing === "search") vi.spyOn(store, "search").mockImplementation(fail);
              else {
                vi.spyOn(store, "listBlocks").mockImplementation(fail);
                vi.spyOn(store, "getBlock").mockImplementation(fail);
              }
            },
          },
        );
        expect(times(BOAT)).toEqual([1, 1, 0, 0]);
        // The fact that is still stored goes with the message then, as one that the run did not recall.
        for (const text of [DATE, KNOTS]) expect(times(text)).toEqual([1, 1, 1, 1]);
        expect(times("Fog at noon.")).toEqual(shared ? [1, 1, 1, 1] : [0, 0, 0, 0]);
      }
    },
  );

  // A run does not recall what another conversation saved, so these facts reach it in the input only.
  it.each([true, false])(
    "do not come back in the user's message, when the run did not recall them (earlier turns: %s)",
    async (earlier) => {
      const record = { sessionId: "another-conversation" };
      const kept = await stuckRun({}, { record, earlier });
      for (const text of [BOAT, DATE, KNOTS]) expect(kept.times(text)).toEqual([1, 1, 1, 1]);
      const store = new InMemoryMemoryStore();
      const after = await stuckRun({}, { store, record, earlier, onLook: erase(store) });
      expect(after.times(BOAT)).toEqual([1, 1, 0, 0]);
      for (const text of [DATE, KNOTS]) expect(after.times(text)).toEqual([1, 1, 1, 1]);
      expect(after.searches).toBe(1);
    },
  );

  it("are looked up in a tenant view of the store", async () => {
    for (const erased of [false, true]) {
      const inner = new InMemoryMemoryStore();
      const store = createTenantScopedMemoryStore(inner, {
        orgId: "harbour",
        workspaceId: "w",
      }) as InMemoryMemoryStore;
      const { times, searches } = await stuckRun(
        {},
        { store, record: { orgId: "harbour" }, ...(erased ? { onLook: erase(store) } : {}) },
      );
      expect(times(BOAT)).toEqual(erased ? [1, 1, 0, 0] : [1, 1, 1, 1]);
      expect(times(DATE)).toEqual([1, 1, 1, 1]);
      expect(searches).toBe(erased ? 2 : 1);
    }
  });

  it("do not hold up a cancel while the store looks them up", async () => {
    const store = new InMemoryMemoryStore();
    const cancel = new AbortController();
    Object.defineProperty(store, Symbol.for("omega.memory.findLive"), {
      value: () => {
        setTimeout(() => cancel.abort(new Error("Cancelled.")), 10);
        return new Promise(() => undefined);
      },
    });
    await expect(stuckRun({}, { store, signal: cancel.signal })).rejects.toThrow("Cancelled.");
  }, 5_000);

  it("do not hold up a cancel while memory is recalled again", async () => {
    const store = new InMemoryMemoryStore();
    const cancel = new AbortController();
    const onLook = async (look: number, boat: string) => {
      await erase(store)(look, boat);
      vi.mocked(store.search).mockImplementation(() => {
        setTimeout(() => cancel.abort(new Error("Cancelled.")), 10);
        return new Promise(() => undefined);
      });
    };
    const run = stuckRun({}, { store, onLook, signal: cancel.signal });
    await expect(run).rejects.toThrow("Cancelled.");
  }, 5_000);

  it.each([
    ["system", false],
    ["turn", false],
    ["hint", true],
    ["hint", false],
  ] as const)(
    "come back as they were corrected during the first attempt (%s place, hints kept: %s)",
    async (recallPlacement, keepsTurnHints) => {
      const store = new InMemoryMemoryStore();
      const corrected = await stuckRun(
        { recallPlacement },
        {
          keepsTurnHints,
          store,
          onLook: async (look, boat) => {
            if (look === 1) await store.update(boat, { content: TERN });
          },
        },
      );
      expect(corrected.times(BOAT)).toEqual([1, 1, 0, 0]);
      expect(corrected.times(TERN)).toEqual([0, 0, 1, 1]);
      expect(corrected.times(DATE)).toEqual([1, 1, 1, 1]);
    },
  );

  it.each([
    ["system", false],
    ["turn", false],
    ["hint", true],
    ["hint", false],
  ] as const)(
    "do not come back from the transcript of a resumed run (%s place, hints kept: %s)",
    async (recallPlacement, keepsTurnHints) => {
      // Erased while the run was paused: the transcript it goes on with has the memory of before.
      const paused = new InMemoryMemoryStore();
      const resumed = await stuckRun(
        { recallPlacement },
        { keepsTurnHints, store: paused, pause: async (boat) => void (await paused.delete(boat)) },
      );
      expect(resumed.fresh).toBeGreaterThan(0);
      for (const [text, count] of [
        [BOAT, 0],
        [DATE, 1],
        [KNOTS, 1],
      ] as const)
        expect(resumed.times(text).slice(resumed.fresh)).toEqual(
          resumed
            .times(text)
            .slice(resumed.fresh)
            .map(() => count),
        );
    },
  );

  it("are told from a word of the question", async () => {
    // Not recalled, and the brief of a single-shot run has the word in its goal.
    const record = { sessionId: "another-conversation" };
    const { times } = await stuckRun({}, { record, texts: ["Swift", DATE] });
    expect(times("- Swift\n")).toEqual([1, 1, 1, 1]);
  });

  it("do not come back when a memory block is edited in the fresh attempt", async () => {
    const store = new InMemoryMemoryStore();
    const block = await store.createBlock({
      label: "log",
      scope: "agent",
      content: "Fog at noon.",
      agentIds: ["assistant"],
    });
    const { times } = await stuckRun(
      { sharedBlockIds: [block.id] },
      {
        store,
        onLook: async (look, boat, context) => {
          await erase(store)(look, boat);
          if (look !== 3) return;
          await context.screenMemoryBlockWrite!("Fog at three.", "agent");
          await store.updateBlock(block.id, { content: "Fog at three." });
        },
      },
    );
    expect(times("Fog at three.")).toEqual([0, 0, 0, 1]);
    expect(times(BOAT)).toEqual([1, 1, 0, 0]);
    expect(times(DATE)).toEqual([1, 1, 1, 1]);
  });

  it("are there once after a fresh start, when a memory block was edited before it", async () => {
    // In the "turn" place the edited memory is in the system prompt until then, beside the block of the input.
    for (const [recallPlacement, edited] of [
      ["system", [1, 1, 1, 1]],
      ["turn", [1, 2, 1, 1]],
      ["hint", [1, 1, 1, 1]],
    ] as const) {
      const store = new InMemoryMemoryStore();
      const block = await store.createBlock({
        label: "log",
        scope: "agent",
        content: "Fog at noon.",
        agentIds: ["assistant"],
      });
      const { times } = await stuckRun(
        { recallPlacement, sharedBlockIds: [block.id] },
        {
          store,
          onLook: async (look, _boat, context) => {
            if (look !== 1) return;
            await context.screenMemoryBlockWrite!("Fog at three.", "agent");
            await store.updateBlock(block.id, { content: "Fog at three." });
          },
        },
      );
      for (const text of [BOAT, DATE]) expect(times(text)).toEqual(edited);
      expect(times("Fog at noon.").slice(2)).toEqual([0, 0]);
      expect(times("Fog at three.")).toEqual([0, 1, 1, 1]);
    }
  });

  it("leave an input alone that holds the same words in another form", async () => {
    const { asked } = await run((ids) => ({ given: facts(ids), input: `- ${BOAT}\n${ASKED}` }));
    expect(textOf(asked)).toBe(`- ${BOAT}\n${ASKED}`);
  });
});
