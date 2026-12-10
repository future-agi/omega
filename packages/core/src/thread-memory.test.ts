import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import type { OmegaAppOptions } from "./framework.js";
import type { Message, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Keep the regression suite collectable on the pre-feature tree: structural options are
// accepted there but ignored, so the RED failures are named behavioral assertions.
interface TestThreadStore {
  load(sessionId: string): Promise<Message[]>;
  append(sessionId: string, messages: readonly Message[]): Promise<void>;
}

class RecordingStore implements TestThreadStore {
  readonly turns = new Map<string, Message[]>();
  readonly load = vi.fn(async (id: string) => structuredClone(this.turns.get(id) ?? []));
  readonly append = vi.fn(async (id: string, messages: readonly Message[]) => {
    this.turns.set(id, [...(this.turns.get(id) ?? []), ...structuredClone(messages)]);
  });
}

function fixture(
  threadStore?: TestThreadStore,
  reply: (request: ModelRequest) => ModelResponse | Promise<ModelResponse> = (request) => ({
    content: `Answer to ${String(request.messages.at(-1)?.content)}`
  })
) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "thread-fixture",
    supports: ["text"],
    async generate(request) {
      requests.push({ ...request, messages: structuredClone(request.messages) });
      return reply(request);
    }
  };
  const options: OmegaAppOptions & { threadStore?: TestThreadStore } = {
    providers: [provider],
    agents: [core.agent({ id: "assistant", name: "Assistant", instructions: "Answer plainly.", model: provider.id, tools: [], memory: false })],
    ...(threadStore !== undefined ? { threadStore } : {})
  };
  return { app: core.createOmega(options), requests, provider, options };
}

const pair = (input: string): Message[] => [
  { role: "user", content: input },
  { role: "assistant", content: `Answer to ${input}` }
];
const conversation = (request: ModelRequest | undefined) => request?.messages.filter((message) => message.role !== "system");

describe("opt-in core thread memory", () => {
  it("a second run with the same sessionId sees the first user and assistant messages", async () => {
    const store = new RecordingStore();
    const { app, requests } = fixture(store);
    const session = app.session({ id: "chat-a" });
    await session.run("First question");
    await app.run({ input: "Second question", sessionId: "chat-a" });
    expect(conversation(requests[1])).toEqual([...pair("First question"), { role: "user", content: "Second question" }]);
    await session.run("Third question");
    expect(conversation(requests[2])).toEqual([
      ...pair("First question"), ...pair("Second question"), { role: "user", content: "Third question" }
    ]);
    expect(store.append).toHaveBeenCalledTimes(3);
    expect(store.turns.get("chat-a")).toEqual([...pair("First question"), ...pair("Second question"), ...pair("Third question")]);
  });

  it("different sessionIds do not share messages", async () => {
    const store = new RecordingStore();
    const { app, requests } = fixture(store);
    await app.run("A private turn", { sessionId: "a" });
    await app.run("B private turn", { sessionId: "b" });
    await app.run("assistant", "A follow-up", { sessionId: "a" });
    expect(conversation(requests[1])).toEqual([{ role: "user", content: "B private turn" }]);
    expect(conversation(requests[2])).toEqual([...pair("A private turn"), { role: "user", content: "A follow-up" }]);
    expect(store.turns.get("b")).toEqual(pair("B private turn"));
  });

  it.each([
    { label: "supplied turns", history: [{ role: "user", content: "Caller context" }] as Message[] },
    { label: "an empty array", history: [] as Message[] }
  ])("explicit caller history wins and disables auto-load for $label", async ({ history }) => {
    const store = new RecordingStore();
    await store.append("chat", pair("Stored turn"));
    store.append.mockClear();
    const { app, requests } = fixture(store);
    await app.run({ input: "New question", sessionId: "chat", history });
    expect(store.load).not.toHaveBeenCalled();
    expect(conversation(requests[0])).toEqual([...history, { role: "user", content: "New question" }]);
    expect(store.append).toHaveBeenCalledExactlyOnceWith("chat", pair("New question"));
    expect(history).not.toContainEqual({ role: "assistant", content: "Answer to New question" });
  });

  it("a failed run appends nothing and the next successful turn is stored", async () => {
    const store = new RecordingStore();
    const { app, requests } = fixture(store, (request) => {
      if (request.messages.at(-1)?.content === "Fail") throw new Error("fixture failure");
      return { content: "Answer to Recover" };
    });
    await expect(app.run("Fail", { sessionId: "chat" })).rejects.toThrow("fixture failure");
    expect(store.append).not.toHaveBeenCalled();
    await app.run("Recover", { sessionId: "chat" });
    expect(conversation(requests[1])).toEqual([{ role: "user", content: "Recover" }]);
    expect(store.turns.get("chat")).toEqual(pair("Recover"));
  });

  it("a pre-aborted run performs no thread-store reads or writes", async () => {
    const store = new RecordingStore();
    const { app, requests } = fixture(store);
    const controller = new AbortController();
    controller.abort(new Error("already cancelled"));
    await expect(app.run("Cancelled", { sessionId: "chat", signal: controller.signal })).rejects.toThrow("already cancelled");
    expect(requests).toHaveLength(0);
    expect(store.load).not.toHaveBeenCalled();
    expect(store.append).not.toHaveBeenCalled();
  });

  it("a run aborted during generation appends nothing", async () => {
    const store = new RecordingStore();
    const controller = new AbortController();
    const { app } = fixture(store, (request) => {
      expect(request.signal).toBe(controller.signal);
      controller.abort(new Error("cancelled during generation"));
      throw controller.signal.reason;
    });
    await expect(app.run("Cancelled", { sessionId: "chat", signal: controller.signal })).rejects.toThrow("cancelled during generation");
    expect(store.append).not.toHaveBeenCalled();
    expect(store.turns.size).toBe(0);
  });

  it("an unset threadStore leaves the complete model request unchanged with no extra history", async () => {
    const { app, requests } = fixture();
    const fresh = fixture();
    await app.run("Earlier question", { sessionId: "chat" });
    await app.run("Current question", { sessionId: "chat" });
    await fresh.app.run("Current question", { sessionId: "chat" });
    expect(requests[1]).toEqual(fresh.requests[0]);
    expect(conversation(requests[1])).toEqual([{ role: "user", content: "Current question" }]);
  });

  it("runs without an explicit sessionId do not read or append a thread", async () => {
    const store = new RecordingStore();
    const { app } = fixture(store);
    await app.run("One-off turn");
    expect(store.load).not.toHaveBeenCalled();
    expect(store.append).not.toHaveBeenCalled();
  });

  it("InMemoryThreadStore is public and snapshots appended and loaded messages", async () => {
    const api = core as typeof core & { InMemoryThreadStore: new () => TestThreadStore };
    expect(typeof api.InMemoryThreadStore).toBe("function");
    const store = new api.InMemoryThreadStore();
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Original" }] }];
    await store.append("a", messages);
    messages.push({ role: "assistant", content: "Caller mutation" });
    (messages[0]!.content as { type: "text"; text: string }[])[0]!.text = "Changed";
    const loaded = await store.load("a");
    expect(loaded).toEqual([{ role: "user", content: [{ type: "text", text: "Original" }] }]);
    loaded.length = 0;
    expect(await store.load("a")).toHaveLength(1);
    expect(await store.load("b")).toEqual([]);
    const { app, requests } = fixture(store);
    await app.run("Continue", { sessionId: "a" });
    expect(conversation(requests[0])?.[0]).toEqual({ role: "user", content: [{ type: "text", text: "Original" }] });
  });

  it("runJson stores only the successful validated turn after repairs", async () => {
    const store = new RecordingStore();
    await store.append("chat", pair("Earlier"));
    store.append.mockClear();
    let calls = 0;
    const { app, requests } = fixture(store, () => ({ content: ++calls === 1 ? "invalid json" : '{"ok":true}' }));
    const result = await app.session({ id: "chat" }).runJson("Return JSON", { output: { type: "object" }, maxRepairs: 1 });
    expect(result.value).toEqual({ ok: true });
    expect(store.load).toHaveBeenCalledTimes(1);
    expect(conversation(requests[0])).toEqual([...pair("Earlier"), { role: "user", content: "Return JSON" }]);
    expect(store.append).toHaveBeenCalledExactlyOnceWith("chat", [
      { role: "user", content: "Return JSON" }, { role: "assistant", content: '{"ok":true}' }
    ]);
  });

  it("a runJson validation failure appends nothing", async () => {
    const store = new RecordingStore();
    const { app } = fixture(store, () => ({ content: "invalid json" }));
    await expect(app.runJson("Return JSON", { sessionId: "chat", output: { type: "object" }, maxRepairs: 0 })).rejects.toThrow();
    expect(store.append).not.toHaveBeenCalled();
  });

  it("a routed handoff stores one original user and final assistant pair", async () => {
    const store = new RecordingStore();
    const { options } = fixture(store, (request) => request.agent.id === "front"
      ? { content: "Routing", handoff: { toAgentId: "back", reason: "Delegate" } }
      : { content: "Final answer" });
    const app = core.createOmega({ ...options, agents: [
      core.agent({ id: "front", name: "Front", instructions: "Route.", model: "thread-fixture", handoffs: ["back"] }),
      core.agent({ id: "back", name: "Back", instructions: "Answer.", model: "thread-fixture" })
    ] });
    await app.run("Original question", { sessionId: "chat", maxHandoffs: 1 });
    expect(store.append).toHaveBeenCalledExactlyOnceWith("chat", [
      { role: "user", content: "Original question" }, { role: "assistant", content: "Final answer" }
    ]);
    expect(store.load).toHaveBeenCalledTimes(1);
  });

  it("a failed routed handoff appends no partial source-agent turn", async () => {
    const store = new RecordingStore();
    const { options } = fixture(store, (request) => {
      if (request.agent.id === "back") throw new Error("target failed");
      return { content: "Routing", handoff: { toAgentId: "back", reason: "Delegate" } };
    });
    const app = core.createOmega({ ...options, agents: [
      core.agent({ id: "front", name: "Front", instructions: "Route.", model: "thread-fixture", handoffs: ["back"] }),
      core.agent({ id: "back", name: "Back", instructions: "Answer.", model: "thread-fixture" })
    ] });
    await expect(app.run("Original question", { sessionId: "chat", maxHandoffs: 1 })).rejects.toThrow("target failed");
    expect(store.append).not.toHaveBeenCalled();
  });

  it("thread memory retains the checked user turn after input redaction", async () => {
    const store = new RecordingStore();
    await store.append("chat", pair("Earlier"));
    store.append.mockClear();
    const { options } = fixture(store, () => ({ content: "Checked answer" }));
    const app = core.createOmega({ ...options, agents: [core.agent({
      id: "assistant", name: "Assistant", instructions: "Answer.", model: "thread-fixture",
      guardrails: [{ id: "mask", description: "Mask personal data.", severity: "warn", stages: ["input"], check: core.piiCheck({ action: "redact" }) }]
    })] });
    await app.run("Contact me at person@example.com", { sessionId: "chat" });
    expect(store.append).toHaveBeenCalledExactlyOnceWith("chat", [
      { role: "user", content: "Contact me at [REDACTED:pii.email]" }, { role: "assistant", content: "Checked answer" }
    ]);
  });

  it("a guardrail-blocked run appends nothing even when it resolves", async () => {
    const store = new RecordingStore();
    const { options, requests } = fixture(store);
    const app = core.createOmega({ ...options, agents: [core.agent({
      id: "assistant", name: "Assistant", instructions: "Answer.", model: "thread-fixture",
      guardrails: [{ id: "block", description: "Block personal data.", severity: "block", stages: ["input"], check: core.piiCheck({ action: "block" }) }]
    })] });
    const output = await app.run("person@example.com", { sessionId: "chat" });
    expect(output.guardrails).toEqual(expect.arrayContaining([expect.objectContaining({ action: "blocked" })]));
    expect(requests).toHaveLength(0);
    expect(store.append).not.toHaveBeenCalled();
  });

  it("store failures propagate instead of silently losing thread state", async () => {
    const store = new RecordingStore();
    const { app, requests } = fixture(store);
    store.load.mockRejectedValueOnce(new Error("load failed"));
    await expect(app.run("Question", { sessionId: "chat" })).rejects.toThrow("load failed");
    expect(requests).toHaveLength(0);
    store.append.mockRejectedValueOnce(new Error("append failed"));
    await expect(app.run("Question", { sessionId: "chat" })).rejects.toThrow("append failed");
  });
});


describe("thread memory routing and cancellation regressions", () => {
  it("a routed turn whose target redacts its hop input is still stored with the original checked user turn", async () => {
    const store = new RecordingStore();
    const { options, requests } = fixture(store, (request) => request.agent.id === "front"
      ? { content: "Routing", handoff: { toAgentId: "back", reason: "Ask specialist@example.com" } }
      : { content: "Final answer" });
    const app = core.createOmega({ ...options, agents: [
      core.agent({
        id: "front", name: "Front", instructions: "Route.", model: "thread-fixture", handoffs: ["back"],
        guardrails: [{ id: "mask-front", description: "Mask personal data.", severity: "warn", stages: ["input"], check: core.piiCheck({ action: "redact" }) }]
      }),
      core.agent({
        id: "back", name: "Back", instructions: "Answer.", model: "thread-fixture",
        guardrails: [{ id: "mask-back", description: "Mask personal data.", severity: "warn", stages: ["input"], check: core.piiCheck({ action: "redact" }) }]
      })
    ] });
    const output = await app.run("Contact me at person@example.com", { sessionId: "chat", maxHandoffs: 1 });
    expect(requests).toHaveLength(2);
    expect(output.metadata?.handoffChain).toEqual(["front", "back"]);
    expect(output.guardrails).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "input", action: "redacted" })
    ]));
    expect(store.append).toHaveBeenCalledExactlyOnceWith("chat", [
      { role: "user", content: "Contact me at [REDACTED:pii.email]" },
      { role: "assistant", content: "Final answer" }
    ]);
    expect(store.load).toHaveBeenCalledTimes(1);
  });

  it("aborting during a pending thread-store load rejects with the abort reason and never starts the run", async () => {
    const store = new RecordingStore();
    let resolveLoad!: (messages: Message[]) => void;
    const pendingLoad = new Promise<Message[]>((resolve) => { resolveLoad = resolve; });
    store.load.mockImplementationOnce(() => pendingLoad);
    const { app, requests } = fixture(store);
    const controller = new AbortController();
    const reason = new Error("cancelled while loading thread");
    const startRun = vi.spyOn(app.runtime, "run");
    const addListener = vi.spyOn(controller.signal, "addEventListener");
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    vi.useFakeTimers();
    try {
      const settled = app.run("Question", { sessionId: "chat", signal: controller.signal }).then(
        () => ({ status: "resolved", reason: undefined }),
        (error: unknown) => ({ status: "rejected", reason: error })
      );
      expect(store.load).toHaveBeenCalledExactlyOnceWith("chat");
      controller.abort(reason);
      const bounded = Promise.race([
        settled,
        new Promise<{ status: string; reason: undefined }>((resolve) => {
          setTimeout(() => resolve({ status: "pending", reason: undefined }), 1);
        })
      ]);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await bounded;
      expect(outcome.status).toBe("rejected");
      expect(outcome.reason).toBe(reason);
      expect(startRun).not.toHaveBeenCalled();
      expect(addListener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
      expect(removeListener).toHaveBeenCalledWith("abort", addListener.mock.calls[0]?.[1]);
      resolveLoad([{ role: "user", content: "Late history" }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(startRun).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      expect(store.append).not.toHaveBeenCalled();
    } finally {
      resolveLoad([]);
      vi.useRealTimers();
      startRun.mockRestore();
      addListener.mockRestore();
      removeListener.mockRestore();
    }
  });
});

import { afterEach, beforeEach } from "vitest";
import { createHash as threadHash } from "node:crypto";
import * as threadFs from "node:fs/promises";
import { tmpdir as threadTmpdir } from "node:os";
import threadPath from "node:path";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, appendFile: vi.fn(original.appendFile) };
});

function fileStore(directory: string, maxMessages?: number): TestThreadStore {
  const api = core as typeof core & {
    FileThreadStore: new (options: { directory: string; maxMessages?: number }) => TestThreadStore;
  };
  expect(typeof api.FileThreadStore).toBe("function");
  return new api.FileThreadStore({ directory, ...(maxMessages !== undefined ? { maxMessages } : {}) });
}

function threadFile(directory: string, sessionId: string): string {
  return threadPath.join(directory, `${threadHash("sha256").update(sessionId).digest("hex")}.jsonl`);
}

function threadLines(messages: readonly Message[]): string {
  return messages.map((message) => JSON.stringify(message)).join("\n") + "\n";
}

describe("durable core FileThreadStore", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await threadFs.mkdtemp(threadPath.join(threadTmpdir(), "omega-thread-store-"));
    vi.mocked(threadFs.appendFile).mockClear();
  });

  afterEach(async () => {
    await threadFs.rm(directory, { recursive: true, force: true });
  });

  it("a second app with a new FileThreadStore sees the first app's session turns", async () => {
    const first = fixture(fileStore(directory));
    await first.app.session({ id: "durable-chat" }).run("First question");
    const second = fixture(fileStore(directory));
    await second.app.run("Second question", { sessionId: "durable-chat" });
    expect(conversation(second.requests[0])).toEqual([
      ...pair("First question"), { role: "user", content: "Second question" }
    ]);
    expect(await fileStore(directory).load("durable-chat")).toEqual([
      ...pair("First question"), ...pair("Second question")
    ]);
  });

  it("isolates sessions using only sha256 session filenames", async () => {
    const store = fileStore(directory);
    const firstId = "../nested/session:a";
    const secondId = "session-b";
    await store.append(firstId, pair("First"));
    await store.append(secondId, pair("Second"));
    expect(await store.load(firstId)).toEqual(pair("First"));
    expect(await store.load(secondId)).toEqual(pair("Second"));
    expect((await threadFs.readdir(directory)).sort()).toEqual([
      threadPath.basename(threadFile(directory, firstId)), threadPath.basename(threadFile(directory, secondId))
    ].sort());
    expect(await threadFs.readFile(threadFile(directory, firstId), "utf8")).toBe(threadLines(pair("First")));
  });

  it("writes an entire message batch with one appendFile call", async () => {
    const store = fileStore(directory);
    const messages = [...pair("First"), ...pair("Second")];
    await store.append("batch", messages);
    expect(threadFs.appendFile).toHaveBeenCalledTimes(1);
    const call = vi.mocked(threadFs.appendFile).mock.calls[0]!;
    expect(call[0]).toBe(threadFile(directory, "batch"));
    expect(call[1]).toBe(threadLines(messages));
    expect(await threadFs.readFile(threadFile(directory, "batch"), "utf8")).toBe(threadLines(messages));
  });

  it.each([
    { label: "unterminated JSON", tail: '{"role":' },
    { label: "valid JSON without a newline", tail: JSON.stringify({ role: "assistant", content: "Uncommitted" }) },
    { label: "invalid JSON with a newline", tail: '{"role":\n' }
  ])("skips a torn last line ($label) and repairs it before the next append", async ({ tail }) => {
    const store = fileStore(directory);
    const completed = pair("Café 東京");
    const file = threadFile(directory, "crash");
    await store.append("crash", completed);
    await threadFs.writeFile(file, threadLines(completed) + tail);
    expect(await store.load("crash")).toEqual(completed);
    expect(await threadFs.readFile(file, "utf8")).toBe(threadLines(completed) + tail);
    vi.mocked(threadFs.appendFile).mockClear();
    await fileStore(directory).append("crash", pair("Recovered"));
    expect(threadFs.appendFile).toHaveBeenCalledTimes(1);
    expect(await fileStore(directory).load("crash")).toEqual([...completed, ...pair("Recovered")]);
    expect(await threadFs.readFile(file, "utf8")).toBe(threadLines([...completed, ...pair("Recovered")]));
  });

  it.each([
    { label: "terminated", ending: "\n" },
    { label: "unterminated", ending: "" }
  ])("rejects earlier corruption with the file and line when the last line is $label", async ({ ending }) => {
    const store = fileStore(directory);
    const file = threadFile(directory, "corrupt");
    const raw = threadLines(pair("Earlier")) + '{broken}\n' + JSON.stringify(pair("Later")[0]) + ending;
    await threadFs.writeFile(file, raw);
    await expect(store.load("corrupt")).rejects.toThrow(file);
    await expect(store.load("corrupt")).rejects.toThrow(/line 3\b/);
    await expect(store.append("corrupt", pair("Do not append"))).rejects.toThrow(/line 3\b/);
    expect(await threadFs.readFile(file, "utf8")).toBe(raw);
  });

  it("maxMessages retains the newest messages without a leading assistant", async () => {
    const messages = [...pair("First"), ...pair("Second"), ...pair("Third")];
    await fileStore(directory).append("bounded", messages);
    expect(await fileStore(directory, 3).load("bounded")).toEqual(pair("Third"));
    expect(await fileStore(directory, 4).load("bounded")).toEqual([...pair("Second"), ...pair("Third")]);
    expect(await fileStore(directory, 1).load("bounded")).toEqual([]);
    expect(await fileStore(directory, 0).load("bounded")).toEqual([]);
    expect(await fileStore(directory, 20).load("bounded")).toEqual(messages);
    expect(await fileStore(directory).load("bounded")).toEqual(messages);
  });

  it("loads a missing directory without creating it and creates private paths on first append", async () => {
    const nested = threadPath.join(directory, "new-parent", "threads");
    const store = fileStore(nested);
    await expect(store.load("new-session")).resolves.toEqual([]);
    await expect(threadFs.stat(nested)).rejects.toMatchObject({ code: "ENOENT" });
    await store.append("new-session", pair("Created"));
    expect(await store.load("new-session")).toEqual(pair("Created"));
    if (process.platform !== "win32") {
      expect((await threadFs.stat(nested)).mode & 0o777).toBe(0o700);
      expect((await threadFs.stat(threadPath.dirname(nested))).mode & 0o777).toBe(0o700);
      expect((await threadFs.stat(threadFile(nested, "new-session"))).mode & 0o777).toBe(0o600);
    }
  });

  it("snapshots append input before awaiting IO and returns fresh nested message objects", async () => {
    const store = fileStore(directory);
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Original" }] }];
    const appending = store.append("snapshots", messages);
    (messages[0]!.content as { type: "text"; text: string }[])[0]!.text = "Caller mutation";
    messages.push({ role: "assistant", content: "Later mutation" });
    await appending;
    const loaded = await store.load("snapshots");
    expect(loaded).toEqual([{ role: "user", content: [{ type: "text", text: "Original" }] }]);
    (loaded[0]!.content as { type: "text"; text: string }[])[0]!.text = "Reader mutation";
    loaded.push({ role: "assistant", content: "Extra" });
    expect(await store.load("snapshots")).toEqual([{ role: "user", content: [{ type: "text", text: "Original" }] }]);
  });
});
