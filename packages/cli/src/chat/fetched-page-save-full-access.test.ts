/**
 * Full access and the page a web fetch saves. `web_fetch` keeps the whole response as a file in the workspace, and that
 * save asks on its own, after the approval gate has let the call through. It asked in full access too, so a session
 * started with `--dangerously-allow-all-tools` waited on a card nobody was there to answer.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
const SAVE = "web_fetch_artifact_write";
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

const servePage = (async () =>
  new Response(JSON.stringify({ value: 42 }), {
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

/** The full-screen chat. A save card is recorded and declined; every other card is approved. */
async function fullScreenChat(args: readonly string[], tool?: "web_fetch" | "web_fetch_many") {
  const workspace = trustedWorkspace();
  const model = pageReader(tool);
  const saveCards: string[] = [];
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
      if (request.factor === SAVE) saveCards.push(request.command);
      controller.resolveApproval(request.id, request.factor === SAVE ? "deny" : "once");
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
    saveCards,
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

describe("the page a web fetch saves, in full access", () => {
  it.each(["web_fetch", "web_fetch_many"] as const)(
    "the full-screen chat saves what %s read without a card",
    async (tool) => {
      const chat = await fullScreenChat([FULL_ACCESS], tool);
      try {
        await chat.turn("read the page");
        expect(chat.saveCards).toEqual([]);
        expect(savedPages(chat.workspace)).toHaveLength(1);
      } finally {
        await chat.close();
      }
    },
    60_000,
  );

  it("follows /mode: the next save asks in the default mode and not in full access", async () => {
    const chat = await fullScreenChat([]);
    try {
      await chat.turn("read the first page");
      expect(chat.saveCards).toHaveLength(1);
      expect(savedPages(chat.workspace)).toEqual([]);
      chat.controller.setPermissionMode?.("full-access");
      await chat.turn("read the second page");
      expect(chat.saveCards).toHaveLength(1);
      expect(savedPages(chat.workspace)).toHaveLength(1);
      chat.controller.setPermissionMode?.("default");
      await chat.turn("read the third page");
      expect(chat.saveCards).toHaveLength(2);
    } finally {
      await chat.close();
    }
  }, 120_000);

  it.each([
    { label: "full access saves it unasked", args: [FULL_ACCESS], asked: 0, saved: 1 },
    { label: "the default mode asks", args: [], asked: 1, saved: 0 },
  ])(
    "line mode: $label",
    async ({ args, asked, saved }) => {
      const workspace = trustedWorkspace();
      const model = pageReader();
      model.ask();
      const saveCards: string[] = [];
      async function* lines(): AsyncIterable<string> {
        yield "read the page";
        yield "/exit";
      }
      await chatCommand(["--json", "--model", "fixture", "--session", "page-save", ...args], {
        stdout: { write: () => true },
        isTty: true,
        provider: model.provider,
        workspace,
        env: process.env,
        stdin: lines(),
        fetch: servePage,
        confirm: async (request: ChatConfirmRequest) => {
          if (request.factor !== SAVE) return true;
          saveCards.push(request.command);
          return false;
        },
      });
      expect(saveCards).toHaveLength(asked);
      expect(savedPages(workspace)).toHaveLength(saved);
    },
    60_000,
  );
});
