/**
 * The answer to the card about the web for a whole message, in the chat's own runtime: in a folder that is trusted a search never
 * comes to the gate as long as nothing was read, so what the gate does with it is only half of it. Nothing is fetched here.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createWebFetchTool,
  createWebSearchTool,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  LocalSandbox,
  type JsonObject,
  type ModelProvider,
  type ToolDefinition,
  withBuiltInToolIdentity,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { chatApprovalRequirement, makeChatApproveTool } from "./approval-gate.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import { omegaWrote } from "./request-lines.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-web-answer-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Answer = "kept" | "once" | "no";
const page = (number: number): readonly [string, JsonObject] => [
  "web_fetch",
  { url: `https://made-up-${number}.example/a` },
];
const search = (query: string): readonly [string, JsonObject] => ["web_search", { query }];
const browser = (url: string): readonly [string, JsonObject] => ["browser_open", { url }];

function chat(who: "Omega" | "a helper") {
  const answers = new SessionToolApprovals();
  const cards: ChatConfirmRequest[] = [];
  const next: Answer[] = [];
  const done: string[] = [];
  let calls: (readonly [string, JsonObject])[] = [];
  let count = 0;
  const provider: ModelProvider = {
    id: "stand-in",
    supports: ["text"],
    generate: async () => {
      const call = calls.shift();
      return call === undefined
        ? { content: "It is done." }
        : {
            content: "",
            toolCalls: [{ id: `c${(count += 1)}`, name: call[0], arguments: call[1] }],
          };
    },
  };
  const tools = [
    createWebFetchTool({
      id: "none",
      fetchPage: async (url: string) => {
        done.push(`page ${new URL(url).host}`);
        return { url, title: "A page", text: "words" };
      },
    } as never),
    createWebSearchTool({
      id: "none",
      search: async (query: string) => {
        done.push(`search ${query}`);
        return [];
      },
    } as never),
    {
      name: "browser_open",
      description: "Opens a page.",
      inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      annotations: withBuiltInToolIdentity("browser_open", {
        readOnly: true,
        openWorld: true,
        risk: "high",
      }),
      execute: async (input: unknown) => {
        const { url } = input as { readonly url: string };
        done.push(`browser ${url}`);
        return { url, title: "A page" };
      },
    } satisfies ToolDefinition,
  ];
  const io: ChatCommandIo = {
    stdout: { write: () => true },
    env: {},
    sessionToolApprovals: answers,
    confirm: async (card) => {
      cards.push(card);
      const answer = next.shift();
      if (answer === "kept") void card.onApprovalScope?.("session");
      if (answer === "no") card.reportDecline?.("denied");
      return answer === "kept" || answer === "once";
    },
  };
  const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
  const runtime = createChatOmegaRuntime({
    args: ["--lean"],
    cfgArgs: [],
    provider,
    model: "stand-in",
    tools,
    memory: new InMemoryMemoryStore(),
    cardFacts: () => answers.facts,
    approveTool: makeChatApproveTool(
      io,
      true,
      sandbox,
      false,
      () => [],
      undefined,
      true,
      () => "default",
      () => [],
      () => true,
    ),
    approvalRequired: chatApprovalRequirement(
      () => "default",
      () => true,
    ),
    trustAllowsAutoApprovals: () => true,
    sandboxFactory: () => sandbox,
    trace: new InMemoryTraceSink(),
    isTty: true,
    json: false,
    io,
  });
  const id = who === "Omega" ? CHAT_AGENT_ID : "helper-1";
  runtime.app.registerAgent({
    spec: {
      id,
      name: who,
      model: "stand-in",
      // Marked as the chat's own instructions are: words that nobody knows would count as something of the person's.
      instructions: omegaWrote("Help the person."),
      tools: tools.map((tool) => tool.name),
    },
    tools,
  });
  return {
    cards,
    done,
    /** One message of the person's, what is asked for then, and how the cards are answered. */
    async say(message: string, work: readonly (readonly [string, JsonObject])[], given: Answer[]) {
      answers.nextMessage(message);
      calls = [...work];
      next.splice(0, next.length, ...given);
      done.length = 0;
      cards.length = 0;
      const { toolResults } = await runtime.app.run(id, { input: message });
      return toolResults.map(({ content }) => JSON.stringify(content));
    },
  };
}

describe("the answer for the whole message, where nothing was read", () => {
  it.each(["Omega", "a helper"] as const)(
    "after a yes to one page the next page of %s asks again; a no ends the searches too, and the next message begins anew",
    async (who) => {
      const { say, cards, done } = chat(who);
      // Omega alone is asked about one page first; a helper brings the card for the message at once.
      const first = who === "Omega" ? [page(1)] : [];
      const said = await say(
        "which of these laptops is quiet",
        [search("laptops"), ...first, page(2), page(3), page(4), page(5), search("quiet laptops")],
        [...(who === "Omega" ? (["once"] as const) : []), "once", "once", "no"],
      );
      expect(cards.at(-1)!.yes!.title).toBe("search and read public pages for this");
      expect(cards).toHaveLength(first.length + 3);
      expect(done).toEqual([
        "search laptops",
        ...(who === "Omega" ? ["page made-up-1.example"] : []),
        "page made-up-2.example",
        "page made-up-3.example",
      ]);
      expect(said.at(-1)).toContain("The person said no to the web for this message");
      await say("and which of the phones", [search("phones")], []);
      expect(done).toEqual(["search phones"]);
      expect(cards).toEqual([]);
    },
  );

  it.each(["Omega", "a helper"] as const)("a no holds for the browser of %s too", async (who) => {
    const { say, cards, done } = chat(who);
    const typed = "https://typed.example/laptops";
    const stays = [`file://${root}/index.html`, "http://localhost:3000/", typed];
    const said = await say(
      `which of these laptops is quiet? See ${typed}`,
      [
        ...(who === "Omega" ? [page(1)] : []),
        page(2),
        browser("https://made-up-3.example/shop"),
        browser("https://user@made-up-3.example/"),
        browser("view-source:https://made-up-3.example/"),
        ...stays.map(browser),
        browser("https://made-up-2.example/a"),
      ],
      who === "Omega" ? ["once", "no"] : ["no"],
    );
    expect(cards.at(-1)!.yes!.title).toBe("search and read public pages for this");
    expect(cards).toHaveLength(who === "Omega" ? 2 : 1);
    expect(done).toEqual([
      ...(who === "Omega" ? ["page made-up-1.example"] : []),
      ...stays.map((url) => `browser ${url}`),
    ]);
    const word = "The person said no to the web for this message";
    expect(said.filter((one) => one.includes(word))).toHaveLength(4);
    // The next message begins anew.
    await say("and which of the phones", [browser("https://made-up-3.example/shop")], []);
    expect(done).toEqual(["browser https://made-up-3.example/shop"]);
    expect(cards).toEqual([]);
  });

  it("a no to the card about one page ends the pages of the browser, and no answer ends nothing", async () => {
    const { say, cards, done } = chat("Omega");
    const said = await say(
      "which laptop is quiet",
      [page(1), browser(page(1)[1].url as string)],
      ["no"],
    );
    expect(done).toEqual([]);
    expect(said.at(-1)).toContain("The person said no to opening a page for this message");
    await say(
      "and the phones",
      [page(1), page(2), browser("https://made-up-3.example/")],
      ["once", "once"],
    );
    expect(done).toEqual([
      "page made-up-1.example",
      "page made-up-2.example",
      "browser https://made-up-3.example/",
    ]);
    await say("and the tablets", [browser("https://made-up-3.example/")], []);
    expect(done).toEqual(["browser https://made-up-3.example/"]);
    expect(cards).toEqual([]);
  });

  it("a no to the card about one page ends the pages, not the searches, and the model reads just that", async () => {
    const { say, cards, done } = chat("Omega");
    const said = await say("which laptop is quiet", [page(1), search("laptops"), page(2)], ["no"]);
    expect(cards.map(({ yes }) => yes!.title)).toEqual(["read a web page"]);
    expect(done).toEqual(["search laptops"]);
    expect(said.at(-1)).toContain("The person said no to opening a page for this message");
    expect(said.join()).not.toContain("no to the web");
  });

  it("the yes for the chat ends nothing", async () => {
    const { say, cards, done } = chat("a helper");
    const shop = "https://made-up-3.example/shop";
    await say(
      "compare these laptops",
      [page(1), search("laptops"), page(2), browser(shop)],
      ["kept"],
    );
    expect(cards).toHaveLength(1);
    expect(done).toEqual([
      "page made-up-1.example",
      "search laptops",
      "page made-up-2.example",
      `browser ${shop}`,
    ]);
  });
});
