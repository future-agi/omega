import { describe, expect, it } from "vitest";
import {
  type AgentSpec,
  createEmbodimentProfile,
  defineTool,
  distillProceduralPlaybook,
  type EmbodimentAgentProfile,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  OmegaRuntime,
  ProviderRegistry,
  recordActionEpisode,
  renderPlaybookRecordContent,
  ToolRegistry,
} from "./index.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import { cutOffMemory, notInConversation, turnOfRequest } from "./turn-recall-query.js";

const said = (content: string): Message => ({ role: "user", content });
const answered = (content: string): Message => ({ role: "assistant", content });
const textOf = ({ content }: Message): string =>
  typeof content === "string" ? content : JSON.stringify(content);
/** How often `words` stand in a request. */
const times = (request: ModelRequest | undefined, words: string): number =>
  (request?.messages ?? []).reduce(
    (sum, message) => sum + textOf(message).split(words).length - 1,
    0,
  );

const agent: AgentSpec = {
  id: "says-it-once",
  name: "Says it once",
  instructions: "Answer.",
  model: "says-it-once",
  tools: ["look"],
  sandbox: { mode: "none" },
};

function chat(answers: readonly ModelResponse[], profile: EmbodimentAgentProfile) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "says-it-once",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      return answers[requests.length - 1] ?? { content: "Nothing more." };
    },
  };
  const look = defineTool({
    name: "look",
    description: "Looks at one thing.",
    inputSchema: { type: "object", properties: {} },
    execute: async () => ({ ok: true, seen: "a shelf" }),
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(look),
    trace: new InMemoryTraceSink(),
    embodiment: profile,
  });
  const run = (input: string, history: readonly Message[] = []) =>
    runtime.run(agent, { input, history: [...history], sessionId: "s" });
  return { requests, run };
}

const embodied = (options = {}): EmbodimentAgentProfile => {
  const profile = createEmbodimentProfile({ enabled: true, ...options });
  if (profile === undefined) throw new Error("no profile");
  return profile;
};

describe("what a run keeps of its turns", () => {
  const ANSWERS = ["onyx", "opal", "topaz", "beryl", "zircon", "garnet", "spinel"].map(
    (stone) => `The shelf for ${stone} is\nthe one beside the door of the ${stone} room.`,
  );

  it("is not given with a message while the answer stands there, and is given once it was cut", async () => {
    const { requests, run } = chat(
      ANSWERS.map((content) => ({ content })),
      embodied(),
    );
    const talk: Message[] = [];
    for (const [n, answer] of ANSWERS.entries()) {
      await run(`Where is shelf ${n}?`, talk);
      const request = requests.at(-1);
      for (const earlier of ANSWERS.slice(0, n)) expect(times(request, earlier)).toBe(1);
      expect(times(request, "MEMORY CONTEXT")).toBe(0);
      talk.push(said(`Where is shelf ${n}?`), answered(answer));
    }
    // Only the last answer stands there still: the five places go to those that do not.
    await run("And now?", talk.slice(-2));
    const cut = requests.at(-1);
    expect(times(cut, "beside the door")).toBe(6);
    expect(times(cut, "for spinel is")).toBe(1);
    expect(times(cut, "Turn 0 (terminal)")).toBe(5);
  });

  it("is not given for a step that stands in the same run, and is given to a later one without it", async () => {
    const step = (n: number): ModelResponse => ({
      content: `Let me look at shelf ${n}`,
      toolCalls: [{ id: `call-${n}`, name: "look", arguments: {} }],
    });
    const profile = embodied();
    const { requests, run } = chat([step(1), step(2), step(3), { content: "Seen." }], profile);
    await run("Look at the shelves.");
    expect(requests).toHaveLength(4);
    for (const n of [1, 2, 3]) expect(times(requests[3], `Let me look at shelf ${n}`)).toBe(1);
    expect(profile.memory.export().backendState.entries).toHaveLength(4);
    await run("What did you see?");
    expect(times(requests.at(-1), "Let me look at shelf 2")).toBe(1);
    expect(times(requests.at(-1), "Tools: look:ok")).toBe(3);
  });

  it("is given for a step without words only when something went wrong", async () => {
    const profile = embodied();
    const context = {
      query: "the shelf",
      signal: { novelty: 0.5, confidence: 0.5, risk: "low" as const },
    };
    for (const [n, tools] of ["look:ok, look:ok", "look:ok, move:fail"].entries())
      await profile.afterTurn(context, {
        episode: { content: `Turn ${n}: . Tools: ${tools}.`, tags: [], importance: 0.4 },
      });
    const { recallAddendum } = await profile.beforeTurn(turnOfRequest({ ...context }, []));
    expect(recallAddendum).toContain("move:fail");
    expect(recallAddendum).toContain("[1/1 |");
  });

  it.each([{}, { layeredMemory: { enabled: true } }])(
    "is all given when nobody says what the request has (%j)",
    async (options) => {
      const profile = embodied(options);
      const context = {
        query: "the shelf",
        signal: { novelty: 0.5, confidence: 0.5, risk: "low" as const },
      };
      for (const [n, answer] of ANSWERS.slice(0, 3).entries())
        await profile.afterTurn(context, {
          episode: { content: `Turn ${n} (terminal): ${answer}`, tags: [], importance: 0.3 },
        });
      const all = await profile.beforeTurn(context);
      for (const stone of ["onyx", "opal", "topaz"]) expect(all.recallAddendum).toContain(stone);
      const inRequest = [answered(ANSWERS[1] ?? ""), said(ANSWERS[2] ?? "")];
      const rest = await profile.beforeTurn(turnOfRequest({ ...context }, inRequest));
      expect(rest.recallAddendum).toContain("onyx");
      expect(rest.recallAddendum).not.toContain("opal");
      // A person who says the same words gave no answer.
      expect(rest.recallAddendum).toContain("topaz");
      // Another memory gives it in this request already.
      const pack = `Memory context:\n- [mem:1] ${JSON.stringify(ANSWERS[0])}`;
      const both = await profile.beforeTurn(
        turnOfRequest({ ...context }, [{ role: "system", content: pack }, ...inRequest]),
      );
      expect(both.recallAddendum).not.toContain("onyx");
      const none = await profile.beforeTurn(turnOfRequest({ ...context }, ANSWERS.map(answered)));
      expect(none.recallAddendum).toBe("");
    },
  );
});

const LONG = `Please move the shelf of the onyx room ${"to the other side of the door ".repeat(20)}`;
const DONE = `I moved the shelf ${"and swept the floor under it ".repeat(30)}`;

describe("a note on a turn", () => {
  const hit = (content: string, metadata: JsonObject = {}) => ({ record: { content, metadata } });
  type Turn = Partial<Parameters<typeof recordActionEpisode>[2]>;
  async function noteOf(more: Turn) {
    const { record } = await recordActionEpisode(
      new InMemoryMemoryStore({ embedder: null }),
      { scope: "workspace", workspaceId: "w", agentId: "a", strict: false },
      {
        goal: LONG.slice(0, 400),
        outcome: "success",
        actions: [{ tool: "move", status: "ok" }],
        errors: [],
        resolution: DONE.slice(0, 600),
        ...more,
      },
    );
    return hit(record.content, record.metadata);
  }
  const history = [said(LONG), answered(DONE)];

  it("goes when message and answer stand there, and stays when one of the two was cut", async () => {
    const note = await noteOf({});
    expect(note.record.content).toContain("onyx room");
    expect(notInConversation({ history }, [note])).toEqual([]);
    for (const left of [[], [said(LONG)], [answered(DONE)], [said("onyx"), answered(DONE)]])
      expect(notInConversation({ history: left }, [note])).toEqual([note]);
    // A short text is no beginning of a longer one.
    const short = await noteOf({ goal: "Please", resolution: "I moved" });
    expect(notInConversation({ history }, [short])).toEqual([short]);
  });

  it("comes back when a small window has no room for its messages, each record once and five at most", async () => {
    const note = await noteOf({});
    const held = [
      note,
      note,
      ...Array.from({ length: 8 }, (_, n) => hit(`Box ${n} of the shelf.`)),
    ];
    const said9 = held.map((one, n) => ({
      score: 1,
      record: { ...one.record, id: String(Math.max(0, n - 1)) },
    })) as unknown as Parameters<typeof cutOffMemory>[0];
    expect(cutOffMemory(said9.slice(0, 2), history, 9_000)).toBeUndefined();
    expect(cutOffMemory([], [], 9_000)).toBeUndefined();
    expect(cutOffMemory(said9, [], 400)).toBeUndefined();
    const again = cutOffMemory(said9, [said("Box 1 of the shelf.")], 9_000);
    const lines = textOf(again as Message).split("\n• ");
    expect(again?.role).toBe("system");
    expect(lines).toHaveLength(6);
    const few = textOf(cutOffMemory(said9.slice(0, 5), [], 9_000) as Message).split("\n• ");
    expect(few.filter((line) => line.includes("onyx room"))).toHaveLength(1);
    expect(textOf(again as Message)).not.toContain("Box 1 of");
    // The program quotes what it left out: that is not said again.
    const quote: Message = { role: "system", content: `Asked earlier: ${JSON.stringify(LONG)}` };
    const asked = [
      { score: 1, record: { ...hit(LONG).record, id: "q" } },
    ] as unknown as typeof said9;
    expect(cutOffMemory(asked, [quote], 9_000)).toBeUndefined();
    expect(cutOffMemory(asked, [], 9_000)).toBeDefined();
  });

  it("lets a message go first, before notes that only say what was asked", () => {
    const note = (n: number) => ({
      content: `Task [completed|verify:skipped]: What about box ${n} of the shelf? | tools=recall`,
      metadata: { via: "living-memory" },
    });
    const abstract = {
      content: `[Abstract of 4 related memories] ${note(9).content} [topics: episode, task-outcome]`,
      metadata: {},
    };
    const message = { content: LONG, metadata: {} };
    const held = [...Array.from({ length: 7 }, (_, n) => note(n)), abstract, message].map(
      (record, n) => ({ score: 1, record: { ...record, id: String(n) } }),
    ) as unknown as Parameters<typeof cutOffMemory>[0];
    const [, first, ...rest] = textOf(cutOffMemory(held, [], 9_000) as Message).split("\n• ");
    expect(first).toContain(LONG.slice(0, 60));
    expect(rest).toHaveLength(4);
  });

  it("is read in one pass, however long a record is", () => {
    const [topics, tools] = [" [topics: ".repeat(40_000), ". Tools: ".repeat(40_000)];
    const long = [
      `[Abstract of 2 related memories] ${topics}task-outcome`,
      `[Abstract of 2 related memories] ${topics}x]`,
      `Turn 1: ${tools}\n.`,
      `Task [completed|verify:skipped]: ${" | files".repeat(40_000)}`,
    ].map((content) => ({ record: { content, metadata: { via: "living-memory" } } }));
    const plainLong = long.map(({ record }) => ({ record: { ...record, metadata: {} } }));
    const startedAt = performance.now();
    for (const hits of [long, plainLong])
      expect(notInConversation({ history }, hits)).toEqual(hits);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it("still says what went wrong, which the messages do not", async () => {
    const failed = { message: "the shelf is nailed to the wall", tool: "move" };
    const note = await noteOf({
      actions: [{ tool: "move", status: "error", errorMessage: failed.message }],
      errors: [failed],
    });
    const [rest] = notInConversation({ history }, [note]);
    const content = rest?.record.content ?? "";
    expect(content).toContain(failed.message);
    expect(content).toContain("Please move the shelf of the onyx room");
    expect(content).not.toContain("swept the floor");
    expect(content.length).toBeLessThan(note.record.content.length / 3);
    expect(rest?.record.metadata).toBe(note.record.metadata);
  });

  it("still says what a step was done with, or to which file", async () => {
    const step = { tool: "move", status: "ok" as const };
    for (const more of [{ argsSummary: "onyx shelf" }, { touchedFiles: ["plan.md"] }]) {
      const note = await noteOf({ actions: [step, { ...step, ...more }] });
      const [rest] = notInConversation({ history }, [note]).map(({ record }) => record.content);
      expect(rest).toContain(Object.values(more).flat()[0]);
      expect(rest).not.toContain("swept the floor");
    }
    const two = await noteOf({ actions: [step, step] });
    expect(notInConversation({ history }, [two])).toEqual([]);
  });

  it("goes too when it stands for several, or when a playbook was made of it", async () => {
    const note = await noteOf({});
    const abstract = (content: string, topics = "omega:action-episode, outcome:success") =>
      hit(`[Abstract of 2 related memories] ${content} [topics: ${topics}]`);
    const one = abstract(note.record.content);
    expect(notInConversation({ history }, [one])).toEqual([]);
    expect(notInConversation({ history: [said(LONG)] }, [one])).toEqual([one]);
    const other = abstract(note.record.content, "conversation");
    expect(notInConversation({ history }, [other])).toEqual([other]);

    const errors = [{ message: "the shelf is nailed to the wall", tool: "move" }];
    for (const more of [{}, { errors }]) {
      const { episode } = await recordActionEpisode(
        new InMemoryMemoryStore({ embedder: null }),
        { scope: "workspace", workspaceId: "w", agentId: "a", strict: false },
        {
          ...{ goal: LONG.slice(0, 400), resolution: DONE.slice(0, 600), outcome: "success" },
          ...{ actions: [{ tool: "move", status: "ok" }], ...more },
        },
      );
      const playbook = distillProceduralPlaybook([episode]);
      if (playbook === undefined) throw new Error("no playbook");
      const living = { kind: "procedural_playbook", playbook };
      const made = hit(renderPlaybookRecordContent(playbook), {
        ingest: { omegaLiving: living },
      } as unknown as JsonObject);
      expect(notInConversation({ history: [answered(DONE)] }, [made])).toEqual([made]);
      const left = notInConversation({ history }, [made]).map(({ record }) => record.content);
      if (!("errors" in more)) expect(left).toEqual([]);
      else {
        expect(left).toHaveLength(1);
        expect(left[0]).toContain("nailed to the wall");
        expect(left[0]).not.toContain("swept the floor");
      }
    }
  });

  it("goes in its short form too, unless it names files or a lesson", () => {
    const via = { via: "living-memory" };
    const short = (more: string) =>
      hit(`Task [completed|verify:skipped]: ${LONG.slice(0, 160)}${more}`, via);
    const tools = short(" | tools=move");
    const files = short(" | files=shelf.md | tools=move");
    const lesson = short(" | tools=move | lesson: take the nails out first");
    const start = `Task [completed|verify:skipped]: ${LONG.slice(0, 60).trimEnd()}…`;
    const left = notInConversation({ history }, [tools, files, lesson]);
    expect(left.map(({ record }) => record.content)).toEqual([
      `${start} | files=shelf.md | tools=move`,
      `${start} | tools=move | lesson: take the nails out first`,
    ]);
    expect(notInConversation({ history: [] }, [files, lesson])).toEqual([files, lesson]);
    expect(notInConversation({ history: [] }, [tools])).toEqual([tools]);
    // What a person writes in that form is no note.
    const own = hit(tools.record.content);
    expect(notInConversation({ history }, [own])).toEqual([own]);
  });
});

describe("a conversation that outgrows a small window", () => {
  const STONES = ["onyx", "opal", "topaz", "beryl", "zircon", "garnet", "spinel", "agate"];
  const about = (stone: string) =>
    `The ${stone} shelf holds the ${stone} boxes of Ada. ${`It stands in room ${stone.length}. `.repeat(60)}`;
  const talk = STONES.flatMap((stone) => [said(about(stone)), answered(`Noted: ${stone}.`)]);

  async function requestFor(question: string, windowMax?: number): Promise<ModelRequest> {
    const memory = new InMemoryMemoryStore({ embedder: null });
    for (const stone of STONES)
      await memory.put({
        ...{ scope: "session", sessionId: "s", agentId: agent.id, tags: ["conversation"] },
        ...{ content: about(stone), importance: 0.5, metadata: {} },
      });
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "says-it-once",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        return { content: "It is in the first box." };
      },
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      memory,
      trace: new InMemoryTraceSink(),
      contextManager: new RuntimeContextManager({
        ...(windowMax === undefined ? {} : { windowMax }),
        thresholds: { warn: 0.6, compact: 0.75, critical: 0.9 } as never,
      }),
    });
    await runtime.run(
      { ...agent, tools: [], memory: { enabled: true, scopes: ["session"] } },
      { input: question, history: [...talk], sessionId: "s" },
    );
    return requests[0] as ModelRequest;
  }
  const isThere = (request: ModelRequest, stone: string): boolean =>
    request.messages.some((message) => message.role === "user" && textOf(message) === about(stone));

  it("gets the message that the question is about out of memory once it was left out", async () => {
    const whole = await requestFor("What does the topaz shelf hold?");
    const small = await requestFor("What does the topaz shelf hold?", 3_000);
    expect([isThere(whole, "topaz"), isThere(small, "topaz")]).toEqual([true, false]);
    expect(isThere(small, "agate")).toBe(true);
    for (const stone of ["topaz", "agate"]) {
      // The view names what it left out by its first lines: that is no message.
      const most = about(stone).slice(0, 400);
      expect([times(whole, most), times(small, most)]).toEqual([1, 1]);
    }
    // A tenth of the window at most, and what the view quotes as a whole is not said again.
    const again = small.messages.map(textOf).find((text) => text.startsWith("[MEMORY CONTEXT"));
    expect(again?.length).toBeLessThan(1_500);
    const first = await requestFor("What does the onyx shelf hold?", 4_000);
    expect(isThere(first, "onyx")).toBe(false);
    expect(times(first, about("onyx").slice(0, 1_000))).toBe(1);
  });
});

it("keeps a saved fact, also when the messages that it was made of stand there: it can say more", () => {
  const talk = [said("Hello."), answered("Hi."), said("My sister comes next Friday."), said("yes")];
  for (const content of [
    "The person's sister comes on Friday, 2 January 2027.",
    "Her sister comes.",
  ])
    for (const metadata of [{}, { via: "tui-remember", sessionId: "here" }]) {
      const fact = { record: { content, metadata } };
      expect(notInConversation({ history: talk }, [fact])).toEqual([fact]);
    }
});
