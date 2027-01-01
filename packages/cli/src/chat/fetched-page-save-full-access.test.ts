/**
 * The page a web fetch keeps. `web_fetch` keeps the whole response as a file of Omega's own in the workspace. That used to
 * bring a card of its own after the one about the web page, with the size and a hash of the page in its text, so "always"
 * never counted for the next page.
 */
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ToolCall } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./tui/types.js";
import type { ChatConfirmRequest } from "./types.js";

const FULL_ACCESS = "--dangerously-allow-all-tools";
const cleanup: string[] = [];

beforeEach(() => {
  vi.stubEnv("OMEGA_OFFLINE", "");
  vi.stubEnv("OMEGA_MODELS_DEV_REFRESH", "0"); // offline, the chat would not be offered web_fetch
  vi.stubEnv("OMEGA_SEMANTIC_RECALL", "");
  vi.stubEnv("OMEGA_HOME", tempDir("home"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of cleanup.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

function tempDir(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omega-page-save-${name}-`));
  cleanup.push(dir);
  return dir;
}

function trustedWorkspace(): string {
  const workspace = tempDir("ws");
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "ceremony",
    env: process.env,
  });
  return workspace;
}

function savedPages(workspace: string): readonly string[] {
  try {
    return readdirSync(path.join(workspace, ".omega-artifacts", "web-fetch"));
  } catch {
    return [];
  }
}

const servePage = (async (url: string | URL | Request) =>
  new Response(JSON.stringify({ value: 42, page: String(url) }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;

/** Reads a page once after each `ask()`, then answers. */
function pageReader(tool: "web_fetch" | "web_fetch_many" = "web_fetch") {
  let calls = 0;
  let asked = 0;
  const provider = functionModel({
    id: "fixture",
    stream: true,
    respond(request) {
      if (request.agent.id !== "omega-chat") return "VERDICT: CORRECT";
      if (calls === asked || request.tools.length === 0) return "FINAL ANSWER: 42";
      calls += 1;
      const pages = [1, 2].map((page) => ({
        url: `https://fixture.example/${calls}-${page}.json`,
      }));
      return {
        toolCalls: [
          {
            id: `fetch-${calls}`,
            name: tool as ToolCall["name"],
            arguments: tool === "web_fetch" ? { url: pages[0]!.url } : { requests: pages },
          },
        ],
      };
    },
  });
  return {
    provider,
    ask: () => {
      asked += 1;
    },
  };
}

/** The full-screen chat. Every card is recorded and gets `answer`. */
async function fullScreenChat(
  args: readonly string[],
  tool?: "web_fetch" | "web_fetch_many",
  answer: "once" | "session" | "always" = "once",
  workspace = trustedWorkspace(),
) {
  const model = pageReader(tool);
  const cards: string[] = [];
  const statuses: Partial<TuiStatus>[] = [];
  const controller = createLiveTuiController({
    io: {
      provider: model.provider,
      memory: new InMemoryMemoryStore(),
      workspace,
      fetch: servePage,
      env: process.env,
    },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto", ...args],
    workspaceRoot: workspace,
  });
  const handlers: TuiEventHandlers = {
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => {
      statuses.push(status);
    },
    onApproval: (request) => {
      cards.push(request.command);
      controller.resolveApproval(request.id, answer);
    },
    onModelOptions: () => {},
    onExit: () => {},
  };
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  const settled = () =>
    statuses.filter((status) => status.busy === false && status.settledTurn === true).length;
  return {
    controller,
    cards,
    workspace,
    async turn(text: string): Promise<void> {
      const before = settled();
      model.ask();
      controller.submit(text);
      await vi.waitFor(() => expect(settled()).toBe(before + 1), { timeout: 30_000 });
    },
    close: async () => {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
    },
  };
}

describe("the page a web fetch keeps", () => {
  it.each(["web_fetch", "web_fetch_many"] as const)(
    "full access keeps what %s read without a card",
    async (tool) => {
      const chat = await fullScreenChat([FULL_ACCESS], tool);
      try {
        await chat.turn("read the page");
        expect(chat.cards).toEqual([]);
        expect(savedPages(chat.workspace)).toHaveLength(tool === "web_fetch" ? 1 : 2);
      } finally {
        await chat.close();
      }
    },
    60_000,
  );

  it.each(["once", "session", "always"] as const)(
    "two pages, each allowed with %s: the only cards are those about the web pages",
    async (answer) => {
      const chat = await fullScreenChat([], undefined, answer);
      try {
        await chat.turn("read the first page");
        await chat.turn("read the second page");
        // The model made up the second address after it had read a page.
        expect(chat.cards).toHaveLength(answer === "once" ? 2 : 1);
        for (const card of chat.cards) expect(card).toMatch(/^https:\/\/fixture\.example\/\S+$/u);
        expect(savedPages(chat.workspace)).toHaveLength(2);
      } finally {
        await chat.close();
      }
    },
    120_000,
  );

  it("plan mode reads a page and does not keep it, without a card for that", async () => {
    const chat = await fullScreenChat([]);
    try {
      chat.controller.setPermissionMode?.("plan");
      await chat.turn("read the page");
      for (const card of chat.cards) expect(card).toMatch(/^https:\/\/fixture\.example\/\S+$/u);
      expect(savedPages(chat.workspace)).toEqual([]);
    } finally {
      await chat.close();
    }
  }, 60_000);

  it("a link in the place of the folder: the page is not kept, and nothing is written behind it", async () => {
    const workspace = trustedWorkspace();
    const elsewhere = tempDir("elsewhere");
    symlinkSync(elsewhere, path.join(workspace, ".omega-artifacts"));
    const chat = await fullScreenChat([FULL_ACCESS], undefined, "once", workspace);
    try {
      await chat.turn("read the page");
      expect(chat.cards).toEqual([]);
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      await chat.close();
    }
  }, 60_000);

  it.each([
    { label: "full access keeps it", args: [FULL_ACCESS], person: true, saved: 1 },
    { label: "the default mode keeps it", args: [], person: true, saved: 1 },
    { label: "with nobody at the chat it is not kept", args: [], person: false, saved: 0 },
    { label: "but in full access it is", args: [FULL_ACCESS], person: false, saved: 1 },
  ])(
    "line mode: $label",
    async ({ args, person, saved }) => {
      vi.stubEnv("OMEGA_WEB_FETCH_ALLOWED_DOMAINS", "fixture.example");
      const workspace = trustedWorkspace();
      const model = pageReader();
      model.ask();
      const cards: string[] = [];
      async function* lines(): AsyncIterable<string> {
        yield "read the page";
        yield "/exit";
      }
      await chatCommand(["--json", "--model", "fixture", "--session", "page-save", ...args], {
        stdout: { write: () => true },
        isTty: person,
        provider: model.provider,
        workspace,
        env: process.env,
        stdin: lines(),
        fetch: servePage,
        ...(person
          ? {
              confirm: async (request: ChatConfirmRequest) => {
                cards.push(request.command);
                return true;
              },
            }
          : {}),
      });
      expect(cards).toEqual([]); // the host is on the list of allowed ones, so the web asks nothing either
      expect(savedPages(workspace)).toHaveLength(saved);
    },
    60_000,
  );
});

describe("a model's own write in that folder", () => {
  it.each([
    ["file_write", { path: ".omega-artifacts/web-fetch/page.html", content: "x" }],
    ["shell", { command: "echo x > .omega-artifacts/web-fetch/page.html" }],
  ] as const)("%s asks as before, and a no writes nothing", async (tool, args) => {
    const workspace = trustedWorkspace();
    let calls = 0;
    const cards: string[] = [];
    async function* lines(): AsyncIterable<string> {
      yield "write the file";
      yield "/exit";
    }
    await chatCommand(["--json", "--model", "fixture", "--session", "own-write"], {
      stdout: { write: () => true },
      isTty: true,
      provider: functionModel({
        id: "fixture",
        stream: true,
        respond(request) {
          if (request.agent.id !== "omega-chat") return "VERDICT: CORRECT";
          calls += 1;
          return calls === 1
            ? { toolCalls: [{ id: "write-1", name: tool as ToolCall["name"], arguments: { ...args } }] }
            : "done";
        },
      }),
      workspace,
      env: process.env,
      stdin: lines(),
      fetch: servePage,
      confirm: async (request: ChatConfirmRequest) => {
        cards.push(request.command);
        return false;
      },
    });
    expect(cards).toHaveLength(1);
    expect(savedPages(workspace)).toEqual([]);
  }, 60_000);
});
