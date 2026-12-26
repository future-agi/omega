/** What a person reads when the free web search gives no answer: a short row for each search, one sentence once in a chat. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolResult,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  freeSearchNoticeOnce,
  freeSearchWaitsSince,
  showFreeSearchWaits,
} from "./free-search-notice.js";
import { renderToolResultCard } from "./stream-records.js";
import { oldestToolWait } from "./tool-wait.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiTool } from "./tui/types.js";

const PAGE =
  "https://docs.futureagi.com/docs/omega/help/troubleshooting/tools-and-mcp#the-free-web-search-does-not-answer";
const failed = (reason: string): Record<string, unknown> => ({
  ok: false,
  error: "web_search failed: words for the model",
  reason,
  detail: "DuckDuckGo search failed (Instant Answer HTTP 200, HTML HTTP 403)",
});

describe("the sentence about the free web search", () => {
  it.each([
    ["free_search_refused", "The free web search does not work from this computer or its network."],
    [
      "free_search_blocked",
      "The free web search answers no more questions from here for some minutes.",
    ],
    [
      "free_search_too_many",
      "The free web search allows few searches at once, so Omega left some out.",
    ],
    [
      "free_search_no_answer",
      "The free web search does not answer right now. Try again in a minute.",
    ],
  ])("%s: what is the matter and what helps, once in a chat", (reason, start) => {
    const chat = {};
    const sentence = `${start} With a search key of your own it works: ${PAGE}`;
    expect(freeSearchNoticeOnce(chat, "web_search", failed(reason))).toBe(sentence);
    expect(freeSearchNoticeOnce(chat, "web_search", failed(reason))).toBeUndefined();
    expect(freeSearchNoticeOnce({}, "web_search", failed(reason))).toBe(sentence);
  });

  it("is not said for a search that ran, for a provider that somebody chose, or for another tool", () => {
    for (const [tool, content] of [
      ["web_search", { ok: true, results: [] }],
      ["web_search", { ok: false, error: "web_search failed: Tavily search HTTP 401" }],
      ["web_search", "text"],
      ["my_search", failed("free_search_refused")],
    ] as const)
      expect(freeSearchNoticeOnce({}, tool, content)).toBeUndefined();
  });

  it("a search that waits for its turn is named on the screen for as long as it waits", () => {
    showFreeSearchWaits();
    const show = Reflect.get(globalThis, Symbol.for("omega.free-search.wait-shown")) as (
      what: string,
    ) => () => void;
    const end = show("waiting for the free web search");
    expect(oldestToolWait()?.what).toBe("waiting for the free web search");
    expect(freeSearchWaitsSince()).toBe(oldestToolWait()?.since);
    end();
    expect(freeSearchWaitsSince()).toBeUndefined();
    const other = show("another wait");
    expect(freeSearchWaitsSince()).toBeUndefined();
    other();
    expect(oldestToolWait()).toBeUndefined();
  });

  it("the line chat's row says that there is no answer, not that it worked", () => {
    const result = {
      id: "s",
      name: "web_search",
      ok: true,
      content: failed("free_search_refused"),
    } as unknown as ToolResult;
    expect(renderToolResultCard(result, { person: true })).toContain("Web search · no answer");
    expect(renderToolResultCard(result)).toContain("web_search · no answer");
    expect(renderToolResultCard(result, { person: true })).not.toContain("HTTP");
  });
});

describe("in the full-screen chat", () => {
  let workspace = "";
  let controller: ChatTuiController | undefined;
  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-free-search-"));
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega-home"));
  });
  afterEach(async () => {
    await controller?.shutdown?.();
    controller = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  it("two questions whose searches are turned away: one sentence, quiet rows, plain words for the model", async () => {
    /** What the model read after each search, by the number of the question. */
    const read = new Map<string, string>();
    const answer = async (request: ModelRequest): Promise<ModelResponse> => {
      if (/skeptic|verifier/u.test(request.agent.id)) return { content: "VERDICT: CORRECT\n{}" };
      const from = request.messages
        .map(
          ({ role, content }) =>
            role === "user" && /average rent \(\d\)/u.test(JSON.stringify(content)),
        )
        .lastIndexOf(true);
      const nth = /average rent \((\d)\)/u.exec(
        JSON.stringify(request.messages[from]?.content ?? ""),
      )?.[1];
      if (nth === undefined) return { content: "Hello." };
      const found = request.messages.slice(from).filter(({ role }) => role === "tool");
      if (found.length > 0) {
        read.set(nth, JSON.stringify(request.messages.slice(from)));
        return { content: `I could not look it up (${nth}).` };
      }
      return {
        content: "",
        toolCalls: [{ id: `s${nth}`, name: "web_search", arguments: { query: "rent berlin" } }],
      };
    };
    const model: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      generate: answer,
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        const response = await answer(request);
        if (response.content !== "")
          yield { kind: "model.stream.delta", content: response.content };
        for (const toolCall of response.toolCalls ?? [])
          yield { kind: "model.stream.tool_call", toolCall };
        yield { kind: "model.stream.completed", response };
      },
    };
    const messages: string[] = [];
    let settled = 0;
    const rows = new Map<string, TuiTool>();
    const made = createLiveTuiController({
      io: {
        provider: model,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace,
        env: { ...process.env, TAVILY_API_KEY: "", OMEGA_BRAVE_API_KEY: "", BRAVE_API_KEY: "" },
        fetch: (async (url: string | URL) =>
          String(url).includes("html.duckduckgo.com")
            ? new Response("", { status: 403 })
            : Response.json({
                AbstractText: "",
                AbstractURL: "",
                Results: [],
                RelatedTopics: [],
              })) as typeof fetch,
      },
      args: [
        "--model",
        "fixture",
        "--brain-dir",
        path.join(workspace, "brain"),
        "--no-society-auto",
      ],
      workspaceRoot: workspace,
    });
    controller = made;
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await made.start({
      onMessage: ({ text }) => messages.push(text),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: (tool) => rows.set(tool.id, { ...rows.get(tool.id), ...tool }),
      onThinking: () => {},
      onStatus: ({ busy, settledTurn }) => {
        if (busy === false && settledTurn === true) settled += 1;
      },
      onApproval: ({ id }) => made.resolveApproval(id, "once"),
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    });
    made.setWorkflowMode?.("direct");
    for (const nth of [1, 2]) {
      made.submit(`what is the average rent (${nth}) in berlin?`);
      await vi.waitFor(() => expect(settled).toBe(nth), { timeout: 30_000 });
    }
    expect(read.size).toBe(2);
    expect(
      messages.filter((text) => text.includes("The free web search does not work")),
    ).toHaveLength(1);
    expect(
      [...rows.values()].map(({ summary, output, state }) => ({ summary, output, state })),
    ).toEqual(Array(2).fill({ summary: "no answer", output: "no answer", state: "failed" }));
    expect(rows.get("s1")?.raw).toContain("HTML HTTP 403");
    for (const words of read.values()) {
      expect(words).toContain("do not guess addresses");
      expect(words).not.toContain("RELIABLE");
    }
  }, 90_000);
});
