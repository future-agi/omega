import { describe, expect, it } from "vitest";
import {
  agent,
  createOmega,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  type Message,
  type ModelRequest,
  tool,
} from "./index.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import {
  notInConversation,
  ownHitsFirst,
  ownRecallText,
  turnRecallQuery,
} from "./turn-recall-query.js";

const said = (content: string): Message => ({ role: "user", content });
const TASK = "Write the weekly files.";
const history: Message[] = [said(TASK), { role: "assistant", content: "Shall I go on with May?" }];

it.each([
  "Go on.",
  "Yes, please.",
  "ok",
  "Ja, mach weiter",
  "Sí, por favor",
  "继续",
  "はい、お願いします",
  "نعم من فضلك",
  "👍",
  "",
])("searches with the last message that says more when this one says %j", (asked) => {
  expect(turnRecallQuery({ input: asked, history })).toBe(`${TASK}\n${asked}`);
  expect(turnRecallQuery({ input: [{ type: "text", text: asked }], history })).toContain(TASK);
});

it("searches with the message itself when it says enough, or when nothing before it does", () => {
  for (const asked of [
    "What opens the monthly sheet?",
    "Internationalisation configuration",
    "请把五月的每周文件也写好,谢谢,并且检查格式是否正确",
  ])
    expect(turnRecallQuery({ input: asked, history })).toBe(asked);
  expect(turnRecallQuery({ input: "Go on." })).toBe("Go on.");
  expect(
    turnRecallQuery({
      input: "Go on.",
      history: [
        said("Hi"),
        { role: "assistant", content: "Which weekly files do you mean, please?" },
      ],
    }),
  ).toBe("Go on.");
});

it("looks past short messages, notes of the runtime, and what had been recalled for the message", () => {
  const long: Message[] = [
    said(`<recalled-memory>\nMemory context:\n- something kept\n</recalled-memory>\n\n${TASK}`),
    said("Yes."),
    {
      role: "user",
      content: "Continue the work from the last state of the run.",
      metadata: { runtimeContinuation: "task_check" },
    },
  ];
  expect(turnRecallQuery({ input: "Go on.", history: long })).toBe(`${TASK}\nGo on.`);
});

const RULE = "The weekly files start with three stars.";
/** An app whose model asks for one tool call that a person decides, with the rule in the user's memory. */
async function appWith(managed: boolean) {
  const requests: ModelRequest[] = [];
  const memory = new InMemoryMemoryStore();
  await memory.put({
    scope: "user",
    ownerId: "ada",
    content: RULE,
    tags: ["rule"],
    importance: 0.9,
  });
  let decide: () => boolean = () => true;
  const app = createOmega({
    providers: [
      {
        id: "scripted",
        supports: ["text"],
        generate: async (request) => {
          requests.push(request);
          const asks =
            JSON.stringify(request.messages).includes("carefully") &&
            !request.messages.some(({ role }) => role === "tool");
          return asks
            ? { content: "I write.", toolCalls: [{ id: "c1", name: "write", arguments: {} }] }
            : { content: "Done." };
        },
      },
    ],
    memory,
    autoTracing: false,
    trace: new InMemoryTraceSink(),
    ...(managed
      ? {
          contextManager: new RuntimeContextManager({
            thresholds: { warn: 0.6, compact: 0.75, critical: 0.9 } as never,
          }),
        }
      : {}),
    tools: [
      tool({
        name: "write",
        description: "Writes.",
        inputSchema: {},
        annotations: { risk: "high", approval: { mode: "always" } },
        execute: async () => ({ ok: true }),
      }),
    ],
    approveTool: async () => {
      if (!decide()) throw new Error("a person has to decide");
      return { approved: true };
    },
    agents: [
      agent({
        id: "desk",
        name: "Desk",
        instructions: "Write files.",
        model: "scripted",
        tools: ["write"],
        memory: { enabled: true, scopes: ["user"] },
      }),
    ],
  });
  return {
    app,
    requests,
    wait: () => (decide = () => false),
    decided: () => (decide = () => true),
  };
}
const system = (request: ModelRequest | undefined) =>
  String(request?.messages.find(({ role }) => role === "system")?.content);

it("a run on a short message has the memory of the task before it", async () => {
  const { app, requests } = await appWith(false);
  await app.run("Go on.", { agentId: "desk", userId: "ada", history });
  expect(system(requests[0])).toContain(RULE);
  // The model gets the message as it is.
  expect(requests[0]?.messages.at(-1)).toMatchObject({ role: "user", content: "Go on." });
});

it("a short message with a word of its own finds what has it, beside what counts for the task", async () => {
  const requests: ModelRequest[] = [];
  const memory = new InMemoryMemoryStore();
  const landlord = "My landlord is Mr Okafor.";
  for (let index = 0; index < 46; index += 1)
    await memory.put({
      scope: "user",
      ownerId: "ada",
      content: `The page of the weekly report number ${index} has a grid with blue borders and rounded corners.`,
      tags: ["rule"],
      importance: 0.9,
    });
  await memory.put({
    scope: "user",
    ownerId: "ada",
    content: landlord,
    tags: ["rule"],
    importance: 0.5,
  });
  const app = createOmega({
    providers: [
      {
        id: "scripted",
        supports: ["text"],
        generate: async (request) => {
          requests.push(request);
          return { content: "Done." };
        },
      },
    ],
    memory,
    autoTracing: false,
    trace: new InMemoryTraceSink(),
    agents: [
      agent({
        id: "desk",
        name: "Desk",
        instructions: "Answer.",
        model: "scripted",
        memory: { enabled: true, scopes: ["user"], retrieval: {} },
      }),
    ],
  });
  const long = said(
    "Please give the page of the weekly report a grid with blue borders and rounded corners.",
  );
  await app.run("Landlord name?", {
    agentId: "desk",
    userId: "ada",
    history: [long, { role: "assistant", content: "Done." }],
  });
  // A small call that picks among the memories can come before it.
  const answered = requests.findLast(
    ({ messages }) => messages.at(-1)?.content === "Landlord name?",
  );
  expect(system(answered)).toContain(landlord);
  expect(system(answered)).toContain("rounded corners");
});

it("a message that stands in the conversation is not given a second time out of memory", async () => {
  const requests: ModelRequest[] = [];
  const memory = new InMemoryMemoryStore();
  const first = "Write the weekly files with an onyx header for every part of the shop.";
  const answer = "The weekly files have an onyx header now, for every part of the shop.";
  for (const content of [first, answer])
    await memory.put({
      scope: "session",
      sessionId: "one",
      ownerId: "ada",
      agentId: "desk",
      content,
      tags: ["conversation"],
      importance: 0.3,
    });
  await memory.put({
    scope: "user",
    ownerId: "ada",
    content: RULE,
    tags: ["rule"],
    importance: 0.9,
  });
  const app = createOmega({
    providers: [
      {
        id: "scripted",
        supports: ["text"],
        generate: async (request) => {
          requests.push(request);
          return { content: "Done." };
        },
      },
    ],
    memory,
    autoTracing: false,
    trace: new InMemoryTraceSink(),
    agents: [
      agent({
        id: "desk",
        name: "Desk",
        instructions: "Write files.",
        model: "scripted",
        memory: { enabled: true, scopes: ["session", "user"], retrieval: {} },
      }),
    ],
  });
  const run = async (history: Message[]) => {
    const before = requests.length;
    await app.run("Go on.", { agentId: "desk", userId: "ada", sessionId: "one", history });
    return system(
      requests.slice(before).findLast(({ messages }) => messages.at(-1)?.content === "Go on."),
    );
  };
  const now = await run([said(first), { role: "assistant", content: answer }]);
  expect(now).toContain(RULE);
  expect(now).not.toContain("onyx");
  // What the conversation has no more, because it was cut, memory still gives.
  expect(await run([said("Write the weekly files of the shop, please, as before.")])).toContain(
    "onyx",
  );
});

describe("what stands in the conversation", () => {
  const LONG = `Please look at this text.\n${Array.from({ length: 60 }, (_, n) => `Line ${n} speaks of onyx and of the ${n}th shelf.`).join("\n")}`;
  const FACT = "The staging server is called heron-four";
  const ANSWER = "The text has sixty lines about onyx.";
  /** The front of the request that asks `asked` after `history`; memory has the long message, its answer, a fact and a port. */
  async function frontOf(asked: string, history: Message[]): Promise<string> {
    const requests: ModelRequest[] = [];
    const memory = new InMemoryMemoryStore();
    const place = { sessionId: "one", ownerId: "ada", agentId: "desk", importance: 0.3 };
    for (const content of [LONG, ANSWER, "The port of the shelf is 80"])
      await memory.put({ ...place, scope: "session", content, tags: ["conversation"] });
    await memory.put({
      scope: "user",
      ownerId: "ada",
      content: FACT,
      tags: ["user-fact"],
      importance: 0.9,
    });
    const app = createOmega({
      providers: [
        {
          ...{ id: "scripted", supports: ["text"] },
          generate: async (request) => {
            requests.push(request);
            return { content: "Done." };
          },
        },
      ],
      ...{ memory, autoTracing: false, trace: new InMemoryTraceSink() },
      agents: [
        agent({
          ...{ id: "desk", name: "Desk", instructions: "Read texts.", model: "scripted" },
          memory: { enabled: true, scopes: ["session", "user"], retrieval: {} },
        }),
      ],
    });
    await app.run(asked, { agentId: "desk", userId: "ada", sessionId: "one", history });
    return system(requests.at(-1));
  }
  const talk = [said(LONG), { role: "assistant", content: ANSWER } as Message];

  it.each([
    "What does the text say about onyx in its first line, please?",
    "thanks",
    "And which shelf is in line 5 of the text?",
    "Please look at the text about onyx again and say what is wrong with it.",
  ])("is not given a second time out of memory: %s", async (asked) => {
    expect(await frontOf(asked, talk)).not.toContain("onyx");
  });

  it("is given when it stands there no more, because it was cut, folded or never loaded", async () => {
    const asked = "What does the text say about onyx in its first line, please?";
    expect(await frontOf(asked, [])).toContain("Line 0 speaks of onyx");
    expect(await frontOf(asked, [said("Hello, please help me with a text.")])).toContain(
      "Line 0 speaks of onyx",
    );
  });

  it("is known also when it is so long that memory has only its beginning and its end", async () => {
    const lines = Array.from(
      { length: 900 },
      (_, n) => `Line ${n} speaks of onyx and of the ${n}th shelf.`,
    );
    const long = `Please look at this text.\n${lines.join("\n")}`;
    const kept = projectSemanticGoal(long);
    expect(kept.length).toBeLessThan(long.length);
    const hits = [{ record: { content: kept } }];
    expect(notInConversation({ history: [said(long)] }, hits)).toEqual([]);
    expect(notInConversation({ history: [said("Please look at this text.")] }, hits)).toEqual(hits);
  });

  it("does not take a memory away whose words only occur in a message", async () => {
    const question = `Is it true that ${FACT}?`;
    expect(await frontOf("Are you sure about the staging server?", [said(question)])).toContain(
      FACT,
    );
    expect(
      await frontOf("Which port has the shelf?", [
        said("The port of the shelf is 8080, or is it?"),
      ]),
    ).toContain("The port of the shelf is 80");
  });

  it("knows a message by its words, also with what had been recalled for it and with other line ends", () => {
    const hits = [LONG, ` ${LONG.replaceAll("\n", "  ")}`, FACT, ""].map((content) => ({
      record: { content },
    }));
    const recalled = said(`<recalled-memory>\nThings.\n</recalled-memory>\n\n${LONG}`);
    expect(
      notInConversation({ history: [recalled] }, hits).map(({ record }) => record.content),
    ).toEqual([FACT, ""]);
    expect(notInConversation({}, hits)).toHaveLength(4);
  });
});

it("knows a word that tells one memory from another, and leaves half of the places to the task", () => {
  for (const [asked, own] of [
    ["Landlord name?", true],
    ["房东是谁?", true],
    ["Go on.", false],
    ["ok", false],
    ["👍", false],
    ["What opens the monthly sheet?", false],
  ] as const)
    expect(ownRecallText({ input: asked, history }), asked).toBe(own ? asked : undefined);
  expect(ownRecallText({ input: "Landlord name?" })).toBeUndefined();
  const hit = (id: string, content: string) => ({ record: { id, content } });
  const wide = ["a", "b", "c", "d"].map((id) => hit(id, "grid"));
  const own = [
    hit("x", "Nothing of it"),
    hit("1", "my LANDLORD"),
    hit("b", "landlord, grid"),
    hit("2", "the landlord"),
    hit("3", "landlords"),
  ];
  expect(ownHitsFirst("Landlord name?", own, wide, 4).map(({ record }) => record.id)).toEqual([
    "1",
    "b",
    "a",
    "c",
    "d",
    "2",
  ]);
  expect(ownHitsFirst("房东是谁?", [hit("1", "我的房东是谁?奥卡福")], wide, 4)[0]?.record.id).toBe(
    "1",
  );
});
import { projectSemanticGoal } from "./semantic-goal.js";
