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
  type ToolApprovalRequest,
} from "@omega/core";
import { makeChatApproveTool, renderConfirmGate } from "./approval-gate.js";
import { CardFacts } from "./card-facts.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatConfirmRequest } from "./types.js";
import { answerToWeb } from "./web-yes.js";

let root: string;
let answers: SessionToolApprovals;
const cards: ChatConfirmRequest[] = [];
const state = { trusted: false, answer: "session" as "session" | "once", helper: false };
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-web-yes-")));
  answers = new SessionToolApprovals();
  cards.length = 0;
  Object.assign(state, { trusted: false, answer: "session", helper: false });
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
        return true;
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
    reason: "asks",
    annotations: tools[tool].annotations,
  };
  await approve(request as unknown as ToolApprovalRequest);
  return cards.length > before;
}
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
        again: "don't ask again for searches and public pages in this chat",
      },
    });
    expect(await page("https://two.example/b?id=1")).toBe(false);
    if (!trusted)
      expect(await asks("web_search", { query: "phones with a good camera" })).toBe(false);
  },
);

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
      expect(facts.objectionToPage(address, false), address).toContain("neither you nor a search");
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
