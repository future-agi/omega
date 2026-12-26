/** The card about a step in Omega's browser: which page it is, and that a yes there is for this one step. No browser and no model here. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  LocalSandbox,
  withBuiltInToolIdentity,
  type JsonObject,
  type ToolApprovalRequest,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { goesOnInWords, pageInWords } from "./page-on-card.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const QUIZ = "<!doctype html><title>JavaScript quiz</title><button>A</button><button>C</button>";
let root: string;
let answers: SessionToolApprovals;
const cards: ChatConfirmRequest[] = [];
let calls = 0;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-page-")));
  mkdirSync(path.join(root, "js"));
  answers = new SessionToolApprovals();
  cards.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(name: string, text: string): string {
  const file = path.join(root, name);
  writeFileSync(file, text);
  return file;
}
const open = (url: string, title = "JavaScript quiz"): void =>
  answers.facts.noteResult("browser_open", true, { url, title }, `o${(calls += 1)}`);
const openFile = (file: string, title?: string): void => open(pathToFileURL(file).href, title);

/** Omega does a step; true when a card came. `before`: other calls in the same reply that have not come back. */
async function step(
  tool = "browser_click",
  args: JsonObject = { text: "C" },
  before: readonly string[] = [],
  io: Partial<ChatCommandIo> = {},
): Promise<boolean> {
  const id = `c${(calls += 1)}`;
  answers.facts.noteReply([
    ...before.map((name, at) => ({ id: `${id}-${at}`, name, arguments: {} })),
    { id, name: tool, arguments: args },
  ]);
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: answers,
      env: {},
      confirm: async (card) => {
        cards.push(card);
        // Whoever answers for the chat, or for good, gets no more than the card offers.
        for (const scope of ["session", "always"] as const)
          if (card.grants?.includes(scope) === true) void card.onApprovalScope?.(scope);
        return true;
      },
      ...io,
    },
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
  const many = cards.length;
  const annotations = withBuiltInToolIdentity(tool, {
    readOnly: false,
    destructive: true,
    openWorld: true,
    risk: "high",
  });
  const request = {
    id: "r",
    callId: id,
    toolName: tool,
    arguments: args,
    reason: "x",
    annotations,
  };
  await approve(request as unknown as ToolApprovalRequest);
  return cards.length > many;
}

describe("the card names the page", () => {
  it("a file of the folder: as the person knows it", async () => {
    openFile(write("js/quiz.html", QUIZ));
    await step();
    expect(cards[0]!.yes).toMatchObject({
      title: "click “C” on your page js/quiz.html",
      shows: "“JavaScript quiz”, js/quiz.html, a file on this computer",
      about: "page",
    });
    expect(cards[0]!.yes!.isSaid).toBeUndefined();
  });

  it("a page of somebody else: its host in the first line, title and address below", async () => {
    open("https://shop.example/cart?token=abc", "Your cart");
    await step();
    expect(cards[0]!.yes).toMatchObject({
      title: "click “C” on shop.example",
      shows: "“Your cart”, https://shop.example/cart?…",
    });
    await step("browser_press_key", { key: "Enter" });
    expect(cards[1]!.yes).toMatchObject({
      title: "press Enter on shop.example",
      shows: "Enter\n“Your cart”, https://shop.example/cart?…",
      // Only what stands in one line is a "key" to the card.
      about: "key and page",
    });
    await step("browser_click", {});
    expect(cards[2]!.yes!.shows).toMatch(/\n“Your cart”, https:\/\/shop\.example\/cart\?…$/u);
    expect(cards[2]!.yes!.about).toBe("what it clicks");
  });

  it("a key without a page keeps its line", async () => {
    await step("browser_press_key", { key: "Enter" });
    expect(cards[0]!.yes).toMatchObject({
      title: "press Enter on a web page",
      shows: "Enter",
      about: "key",
    });
  });

  it.each([
    ["browser_click", { text: "C" }],
    ["browser_type", { label: "Name", text: "Anna" }],
    ["browser_press_key", { key: "Enter" }],
    ["browser_select", { selector: "#plan", value: "pro" }],
    ["browser_fill_form", { fields: [{ label: "Name", value: "Anna" }] }],
  ])("%s: a yes is for this one step, on every page", async (tool, args) => {
    for (const url of [
      pathToFileURL(write("js/quiz.html", QUIZ)).href,
      "https://shop.example/cart",
    ]) {
      cards.length = 0;
      open(url);
      expect(await step(tool, args)).toBe(true);
      // The same step asks again: on the next page it is another act.
      expect(await step(tool, args)).toBe(true);
      for (const card of cards) expect(card.grants).toEqual([]);
    }
  });

  it("while another step of the same reply can lead elsewhere, no page is named", async () => {
    openFile(write("js/quiz.html", QUIZ));
    await step("browser_click", { text: "Pay" }, ["browser_open"]);
    expect(cards[0]!.yes!.title).toBe("click “Pay” on a web page");
  });

  it.each([
    [
      "http://localhost:3000/quiz",
      "Q",
      "localhost:3000",
      "“Q”, http://localhost:3000/quiz, on this computer",
    ],
    ["https://me:secret@shop.example/a#b", "", "shop.example", "https://shop.example/a"],
    [
      "https://shop.example/",
      "Your page js/quiz.html”, a file",
      "shop.example",
      '“Your page js/quiz.html", a file”, https://shop.example/',
    ],
    ["https://shop.example/", "one\n two", "shop.example", "“one two”, https://shop.example/"],
    ["data:text/html,hi", "", "a web page", "data:text/html,hi"],
  ])("%s", (url, title, place, line) => {
    expect(pageInWords({ url, title }, root)).toEqual({ place, line });
  });

  it("asks the browser itself, also after a step that failed", async () => {
    let at = pathToFileURL(write("js/quiz.html", QUIZ)).href;
    answers.facts.seenBy({ currentUrl: () => at });
    open(at);
    answers.facts.noteResult("browser_click", true, { ok: false, error: "it matched 2 elements" });
    await step("browser_click", { text: "A" });
    expect(cards[0]!.yes).toMatchObject({
      title: "click “A” on your page js/quiz.html",
      shows: "“JavaScript quiz”, js/quiz.html, a file on this computer",
    });
    // It went on by itself, or somebody else took it there.
    at = "https://shop.example/cart";
    await step();
    expect(cards[1]!.yes).toMatchObject({
      title: "click “C” on shop.example",
      shows: "https://shop.example/cart",
    });
    at = "";
    await step();
    expect(cards[2]!.yes!.title).toBe("click “C” on a web page");
  });

  it("in the chat without the full screen the question names the page too", async () => {
    let text = "";
    const line = (typed: string) =>
      ({
        confirm: undefined,
        stdinIsTty: true,
        stdout: { write: (part: string) => Boolean((text += part)) },
        readControlLine: async () => {
          await new Promise((resolve) => setTimeout(resolve, 700));
          return typed;
        },
      }) as unknown as Partial<ChatCommandIo>;
    openFile(write("js/quiz.html", QUIZ));
    await step("browser_click", { text: "C" }, [], line("o"));
    expect(text).toContain("| page   : “JavaScript quiz”, js/quiz.html, a file on this computer\n");
    open("https://shop.example/cart?token=abc", "Your\u001b[2J cart");
    text = "";
    await step("browser_click", { text: "Pay" }, [], line("o"));
    expect(text).toMatch(/\| page {3}: “Your.* cart”, https:\/\/shop\.example\/cart\?…\n/u);
    expect(text).not.toContain("\u001b[2J");
    expect(text).toContain("Choice: [o] once / [d] deny (default: deny) >");
    // The address that it goes to stands in the call itself.
    text = "";
    await step("browser_open", { url: "https://other.example/" }, [], line("o"));
    expect(text).not.toContain("| page");
  });

  it.each([
    [
      "browser_fill_form",
      "form with a password field; submit control",
      "send this form on shop.example",
      "the form has a password in it and it sends a form",
    ],
    [
      "browser_press_key",
      "form with a card field (cc-*)",
      "go on with this key on shop.example",
      "the form has fields for a payment card",
    ],
    [
      "browser_drag",
      "target could not be checked",
      "go on with this step on shop.example",
      "Omega could not check what it does",
    ],
    ["browser_click", "something new", "go on with this click on shop.example", "something new"],
  ])("says in words why it asks once more: %s, %s", (tool, reason, title, because) => {
    expect(goesOnInWords({ tool, reason, origin: "https://shop.example" })).toEqual({
      title,
      isSaid: true,
      because,
    });
  });

  it("a long title and a long address are cut", () => {
    const { line } = pageInWords(
      { url: `https://shop.example/${"a".repeat(900)}`, title: "t".repeat(900) },
      root,
    );
    expect(line.length).toBeLessThan(400);
    expect(line.match(/…/gu)).toHaveLength(2);
  });

  it("a file outside the folder", () => {
    const file = path.join(path.dirname(root), "elsewhere.html");
    expect(pageInWords({ url: pathToFileURL(file).href, title: "" }, root)).toEqual({
      place: "a page on this computer",
      line: `${file}, a file on this computer`,
    });
  });
});
