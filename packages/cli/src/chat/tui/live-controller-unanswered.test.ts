/**
 * A message that got no answer (Esc before the first text, a chat that closed) stands in the next request with a note
 * behind it, on every route: some routes send two messages of the person in a row as one, and the stopped request would
 * read as a part of the next. The real provider classes write the requests; the vendor is a `fetch` in the test.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel, InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { CHAT_TRANSCRIPT_METADATA_KEY } from "../session-controls.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";
import { UNANSWERED_MESSAGE_NOTE } from "../unanswered-message.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiMessage, TuiStatus } from "./types.js";

useOwnOmegaHome();

const LOGS = "remove the old logs";
const CACHES = "and the old caches";
const TIME = "what time is it";

const sse = (events: readonly unknown[]): string =>
  events
    .map(
      (event) =>
        `event: ${(event as { type?: string }).type ?? "message"}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");

function answer(url: string): string {
  if (url.endsWith("/messages"))
    return sse([
      {
        type: "message_start",
        message: {
          id: "m",
          type: "message",
          role: "assistant",
          model: "m",
          content: [],
          usage: { input_tokens: 9, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Fine." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]);
  if (url.endsWith("/responses")) {
    const item = {
      type: "message",
      id: "i",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Fine.", annotations: [] }],
    };
    const response = {
      id: "r",
      object: "response",
      created_at: 1,
      model: "m",
      status: "completed",
      output: [item],
      usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11 },
    };
    return sse([
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      {
        type: "response.output_text.delta",
        item_id: "i",
        output_index: 0,
        content_index: 0,
        delta: "Fine.",
      },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ]);
  }
  const chunk = (choices: unknown[], rest = {}): string =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices, ...rest })}\n\n`;
  return [
    chunk([{ index: 0, delta: { role: "assistant", content: "Fine." }, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: "stop" }]),
    chunk([], { usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 } }),
    "data: [DONE]\n\n",
  ].join("");
}

/** The texts of one request behind the system prompt, a message each. */
function texts(body: Record<string, unknown>): string[] {
  const rows = (body.messages ?? body.input) as { role?: string; content?: unknown }[];
  return rows
    .filter((row) => row.role === "user" || row.role === "assistant")
    .map((row) =>
      typeof row.content === "string"
        ? row.content
        : ((row.content ?? []) as { text?: string }[]).map((part) => part.text ?? "").join("\n\n"),
    );
}

const opened: { controller: ChatTuiController; root: string }[] = [];
afterEach(async () => {
  while (opened.length > 0) {
    const { controller, root } = opened.pop()!;
    await controller.shutdown!();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

async function chat(
  model: string,
  options: { store?: InMemoryDurableRunStore; root?: string; args?: string[] } = {},
) {
  const root = options.root ?? (await mkdtemp(path.join(tmpdir(), "omega-unanswered-")));
  const store = options.store ?? new InMemoryDurableRunStore();
  const requests: Record<string, unknown>[] = [];
  const all: Record<string, unknown>[] = [];
  const shown: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  let next: "answer" | "hang" | "refuse" | "drop" = "answer";
  let held = 0;
  const vendor = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const main = JSON.stringify(body).includes("Who you are");
    all.push(body);
    if (main) requests.push(body);
    if (main && next === "refuse")
      return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 });
    if (main && next === "drop")
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
      });
    if (main && next === "hang") {
      held += 1;
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        ),
      );
    }
    return new Response(answer(url), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  const controller = createLiveTuiController({
    io: {
      provider: createProviderFromModel(model, {
        apiKey: "test-key",
        env: {},
        fetch: vendor as typeof fetch,
        keepsTurnHints: true,
        maxRetries: 0,
      } as Parameters<typeof createProviderFromModel>[1]),
      memory: new InMemoryMemoryStore(),
      sessionStore: store,
      workspace: root,
    },
    args: [
      "--model",
      model,
      "--no-society-auto",
      "--max-retries",
      "0",
      "--brain-dir",
      path.join(root, "brain"),
      ...(options.args ?? []),
    ],
    workspaceRoot: root,
  });
  opened.push({ controller, root });
  const nothing = (): void => {};
  await controller.start({
    onMessage: (message) => shown.push(message),
    onTranscriptLoad: (messages) => shown.push(...messages),
    onStatus: (row) => status.push(row),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  });
  const settled = async (act: () => void): Promise<string[]> => {
    const from = status.length;
    act();
    await vi.waitFor(
      () => expect(status.slice(from).some((row) => row.settledTurn === true)).toBe(true),
      { timeout: 20_000 },
    );
    return texts(requests.at(-1)!);
  };
  return {
    root,
    store,
    shown,
    controller,
    all,
    ask: (text: string, how: typeof next = "answer") => {
      next = how;
      return settled(() => controller.submit(text));
    },
    command: (line: string) => {
      next = "answer";
      return settled(() => controller.dispatchSlash!(line));
    },
    stop: async (text: string) => {
      next = "hang";
      const before = held;
      controller.submit(text);
      await vi.waitFor(() => expect(held).toBe(before + 1), { timeout: 20_000 });
      await controller.interrupt();
    },
    saved: async () =>
      JSON.stringify(
        (await store.list()).map((record) => record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY]),
      ),
  };
}

const notes = (text: string): number => text.split(UNANSWERED_MESSAGE_NOTE).length - 1;
const NOTED = (text: string): string => `${text}\n\n${UNANSWERED_MESSAGE_NOTE}`;

describe.each([
  ["openrouter:openai/gpt-4o-mini"],
  ["openrouter:anthropic/claude-sonnet-4.5"],
  ["deepseek:deepseek-chat"],
  ["gemini:gemini-2.5-flash"],
  ["mistral:mistral-large-latest"],
  ["anthropic:claude-sonnet-4-5"],
  ["openai:gpt-5"],
])("a message stopped before its answer: %s", (model) => {
  it("stands in the next requests with a note, once for each stopped message", async () => {
    const t = await chat(model);
    expect((await t.ask("hello")).join("\n")).not.toContain(UNANSWERED_MESSAGE_NOTE);
    await t.stop(LOGS);
    await t.stop(CACHES);
    const next = (await t.ask(TIME)).join("\n\n");
    expect(notes(next)).toBe(2);
    const both = `${NOTED(LOGS)}\n\n${NOTED(CACHES)}\n\n${TIME}`;
    expect(next).toContain(both);
    // The conversation up to the new message is the same in the request after it.
    const later = (await t.ask("thanks")).join("\n\n");
    expect(later).toContain(both);
    expect(notes(later)).toBe(2);
    expect(JSON.stringify(t.shown)).not.toContain("This message has no answer");
    expect(await t.saved()).toContain(LOGS);
    expect(await t.saved()).not.toContain("This message has no answer");
  }, 90_000);
});

describe("a message without an answer in the full-screen chat", () => {
  const MODEL = "openrouter:openai/gpt-4o-mini";

  it("is still marked after the chat was closed and opened again", async () => {
    const first = await chat(MODEL, { args: ["--session", "again"] });
    await first.ask("hello");
    await first.stop(LOGS);
    await first.controller.shutdown!();
    const second = await chat(MODEL, {
      store: first.store,
      root: first.root,
      args: ["--session", "again"],
    });
    const next = (await second.ask(TIME)).join("\n\n");
    expect(next).toContain("hello");
    expect(next).toContain(`${NOTED(LOGS)}\n\n${TIME}`);
    expect(notes(next)).toBe(1);
    expect(JSON.stringify(second.shown)).not.toContain("This message has no answer");
  }, 90_000);

  it.each(["continue", "try again"])(
    "after a stop, %j is asked right behind the note",
    async (text) => {
      const t = await chat(MODEL);
      await t.stop(LOGS);
      expect((await t.ask(text)).join("\n\n")).toContain(`${NOTED(LOGS)}\n\n${text}`);
    },
    90_000,
  );

  it("/retry after a stop asks the message again, and --replace asks it once and without a note", async () => {
    const t = await chat(MODEL);
    await t.ask("hello");
    await t.stop(LOGS);
    const again = (await t.command("/retry")).join("\n\n");
    expect(again).toContain(`${NOTED(LOGS)}\n\n${LOGS}`);
    expect(notes(again)).toBe(1);
    const other = await chat(MODEL);
    await other.ask("hello");
    await other.stop(LOGS);
    const once = (await other.command("/retry --replace")).join("\n\n");
    expect(once.split(LOGS)).toHaveLength(2);
    expect(notes(once)).toBe(0);
  }, 90_000);

  it.each([
    ["refuse", "try again"],
    ["drop", "continue"],
  ] as const)(
    "a turn that failed (%s) has its own row, so %j gets no note",
    async (how, text) => {
      const t = await chat(MODEL);
      await t.ask(LOGS, how);
      const next = await t.ask(text);
      expect(notes(next.join("\n"))).toBe(0);
      expect(next[0]).toBe(LOGS);
      expect(next[1]).toContain("[this turn failed before it was answered");
      expect(next[2]).toMatch(new RegExp(`^${text}`, "u"));
    },
    90_000,
  );

  it.each(["/btw what is a log", "/delegate researcher what is a log"])(
    "%s after a stop sends the note too",
    async (line) => {
      const t = await chat(MODEL);
      await t.ask("hello");
      await t.stop(LOGS);
      const from = t.all.length;
      t.command(line).catch(() => undefined);
      await vi.waitFor(() => expect(t.all.length).toBeGreaterThan(from), { timeout: 20_000 });
      expect(texts(t.all[from]!).join("\n\n")).toContain(NOTED(LOGS));
      expect(texts(t.all[from]!).at(-1)).toContain("what is a log");
    },
    90_000,
  );
});
