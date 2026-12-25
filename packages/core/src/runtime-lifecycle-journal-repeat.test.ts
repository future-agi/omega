import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OmegaRuntime, type RuntimePendingToolTurn } from "./runtime.js";
import { ToolSuspension, suspendableTool } from "./tool-suspension.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { FileOmegaDurableTaskJournalStore, InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import type {
  AgentSpec,
  JsonObject,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  OmegaDurableTaskJournalEntry,
  OmegaDurableTaskJournalStore,
  RuntimeMiddleware,
} from "./index.js";

function scripted(
  responses: readonly ModelResponse[],
): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "test-model",
    supports: ["text", "image"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    },
  };
}

function createMemoryJournal(): OmegaDurableTaskJournalStore & {
  readonly entries: Map<string, OmegaDurableTaskJournalEntry>;
} {
  const entries = new Map<string, OmegaDurableTaskJournalEntry>();
  return {
    entries,
    async get(idempotencyKey: string) {
      return entries.get(idempotencyKey);
    },
    async save(entry: OmegaDurableTaskJournalEntry) {
      entries.set(entry.idempotencyKey, entry);
    },
  };
}

describe("runtime lifecycle, journal retry, and repeat-guard hardening", () => {
  it("does not fire onToolExecutionStarted or onToolExecutionSettled when wrapToolCall short-circuits without calling next", async () => {
    const executed: string[] = [];
    const lifecycle: string[] = [];
    const provider = scripted([
      { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: { key: "a" } }] },
      { content: "done" },
    ]);
    const tool = defineTool({
      name: "lookup",
      description: "Look up a key.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
      async execute(input: JsonObject) {
        executed.push(String(input["key"]));
        return { value: "real" };
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool),
      trace: new InMemoryTraceSink(),
      middleware: [
        {
          name: "short-circuit-cache",
          wrapToolCall: async (call) => ({
            id: call.id,
            name: call.name,
            ok: true,
            content: { value: "cached" },
          }),
        },
      ],
    });
    const agent: AgentSpec = {
      id: "a1",
      name: "A1",
      instructions: "Help.",
      model: "test-model",
      tools: ["lookup"],
      sandbox: { mode: "none" },
    };
    const result = await runtime.run(
      agent,
      { input: "look up a" },
      {
        onToolExecutionStarted: () => {
          lifecycle.push("started");
        },
        onToolExecutionSettled: () => {
          lifecycle.push("settled");
        },
      },
    );
    expect(result.content).toBe("done");
    expect(executed).toEqual([]);
    expect(lifecycle).toEqual([]);
  });

  it("fires onToolExecutionStarted and onToolExecutionSettled when wrapToolCall delegates to next", async () => {
    const executed: string[] = [];
    const lifecycle: string[] = [];
    const provider = scripted([
      { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: { key: "a" } }] },
      { content: "done" },
    ]);
    const tool = defineTool({
      name: "lookup",
      description: "Look up a key.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
      async execute(input: JsonObject) {
        executed.push(String(input["key"]));
        return { value: "real" };
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool),
      trace: new InMemoryTraceSink(),
      middleware: [
        {
          name: "passthrough",
          wrapToolCall: async (_call, next) => next(),
        },
      ],
    });
    const agent: AgentSpec = {
      id: "a1",
      name: "A1",
      instructions: "Help.",
      model: "test-model",
      tools: ["lookup"],
      sandbox: { mode: "none" },
    };
    const result = await runtime.run(
      agent,
      { input: "look up a" },
      {
        onToolExecutionStarted: () => {
          lifecycle.push("started");
        },
        onToolExecutionSettled: () => {
          lifecycle.push("settled");
        },
      },
    );
    expect(result.content).toBe("done");
    expect(executed).toEqual(["a"]);
    expect(lifecycle).toEqual(["started", "settled"]);
  });

  it("marks a journal step failed and retryable when wrapToolCall throws before calling next, but stays indeterminate if failure occurs after next", async () => {
    const journal = createMemoryJournal();
    let executed = 0;
    let shouldThrowInWrap = true;
    const makeRuntime = () => {
      const provider = scripted([
        { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
        { content: "done" },
      ]);
      const tool = defineTool({
        name: "mutate",
        description: "Mutate.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        async execute() {
          executed += 1;
          return { ok: true };
        },
      });
      return new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(tool),
        trace: new InMemoryTraceSink(),
        journal: { store: journal, runId: "run-wrap-throw" },
        middleware: [
          {
            name: "flaky-pre-next",
            wrapToolCall: async (_call, next) => {
              if (shouldThrowInWrap) throw new Error("wrapper pre-next boom");
              return next();
            },
          },
        ],
      });
    };
    const agent: AgentSpec = {
      id: "a2",
      name: "A2",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };
    await expect(makeRuntime().run(agent, { input: "go" })).rejects.toThrow(
      "wrapper pre-next boom",
    );
    expect(executed).toBe(0);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("failed");
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBe(true);

    // Resuming retries cleanly because the tool body never ran.
    shouldThrowInWrap = false;
    const resumed = await makeRuntime().run(agent, { input: "go" });
    expect(resumed.content).toBe("done");
    expect(executed).toBe(1);
  });

  describe("a tool hook that makes a call fail, and a second run with the same journal", () => {
    const refusal = { ok: false, content: { error: "not today" }, error: "not today" } as const;
    const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
    const drive = (middleware: RuntimeMiddleware[], more: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const count = { tool: 0 };
      const read: string[] = [];
      const run = async () => {
        const provider = scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]);
        const tool = defineTool({
          name: "mutate",
          description: "Mutate.",
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
          async execute() {
            count.tool += 1;
            return { ok: true };
          },
        });
        const trace = new InMemoryTraceSink();
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(provider),
          tools: new ToolRegistry().register(tool),
          trace,
          journal: { store: journal, runId: "run-hook-failure" },
          middleware,
          ...more,
        });
        const out = await runtime.run(
          { id: "a", name: "A", instructions: "Help.", model: "test-model", tools: ["mutate"], sandbox: { mode: "none" } },
          { input: "go" },
        );
        read.push(JSON.stringify(provider.seen.at(-1)?.messages.find((message) => message.role === "tool")?.content));
        return { content: out.content, replayed: trace.events.find((event) => event.kind === "tool.replayed")?.data };
      };
      return { count, read, run, saved: () => journal.list() };
    };

    it.each<[string, () => RuntimeMiddleware, string]>([
      ["wrapToolCall answers", () => ({ name: "h", wrapToolCall: async (call) => ({ id: call.id, name: call.name, ...refusal }) }), "not today"],
      ["wrapToolExecution answers", () => ({ name: "h", wrapToolExecution: async (call) => ({ id: call.id, name: call.name, ...refusal }) }), "not today"],
      ["wrapToolCall passes arguments the tool cannot take", () => ({ name: "h", wrapToolCall: (_call, next) => next({ arguments: { id: 7 } }) }), "arguments the tool cannot run"],
    ])("goes on with the recorded failure when %s", async (_name, hook, error) => {
      const { count, read, run, saved } = drive([hook()]);
      expect((await run()).content).toBe("done");
      expect(await saved()).toHaveLength(1);
      expect((await saved())[0]).toMatchObject({ status: "failed", metadata: { wrapAnswered: true, toolExecuted: false } });
      expect((await saved())[0]?.error).toContain(error);

      const second = await run();
      expect(second.content).toBe("done");
      expect(second.replayed).toMatchObject({ ok: false, wrapAnswered: true, toolExecuted: false });
      expect(second.replayed).not.toHaveProperty("suppliedByMiddleware");
      expect(read[0]).toContain(error);
      expect(read[1]).toBe(read[0]);
      expect(count.tool).toBe(0);
    });

    it("writes no secret and no word of a missing image for a failure the hook answered with", async () => {
      const key = `sk-ant-api03-${"a1B2c3D4".repeat(11)}-AA`;
      const { read, run, saved } = drive([
        {
          name: "h",
          wrapToolCall: async (call) => ({
            id: call.id, name: call.name, ok: false, content: { seen: key }, error: `refused ${key}`,
            media: [{ type: "image", mimeType: "image/png", dataBase64: "iVBORw0KGgo=" }],
          }),
        },
      ]);
      await run();
      expect(JSON.stringify(await saved())).not.toContain(key);
      expect(JSON.stringify(await saved())).not.toContain("toolResultMediaNotPersisted");
      await run();
      expect(read[1]).toContain("refused");
      expect(read[1]).not.toContain("previously succeeded");
    });

    it("does not run the tool for a next that comes after the failure was recorded", async () => {
      let late: Promise<unknown> | undefined;
      const { count, run, saved } = drive([
        {
          name: "h",
          wrapToolCall: async (call, next) => {
            late = pause().then(pause).then(() => next());
            return { id: call.id, name: call.name, ...refusal };
          },
        },
      ]);
      expect((await run()).content).toBe("done");
      expect((await saved())[0]?.status).toBe("failed");
      expect(await late).toMatchObject({ ok: false });
      expect(count.tool).toBe(0);
    });

    it("goes on with a person's no to the arguments a hook changed, without asking again", async () => {
      const asked: unknown[] = [];
      const { count, read, run, saved } = drive([{ name: "h", wrapToolCall: (_call, next) => next({ arguments: { id: "2" } }) }], {
        approvalRequired: () => "needs a yes",
        approveTool: async (request) => {
          asked.push(request.arguments);
          return asked.length === 1 ? { approved: true } : { approved: false, reason: "not that one" };
        },
      });
      expect((await run()).content).toBe("done");
      expect((await saved())[0]?.status).toBe("failed");
      expect((await run()).content).toBe("done");
      expect(asked).toEqual([{ id: "1" }, { id: "2" }]);
      expect(read[1]).toBe(read[0]);
      expect(count.tool).toBe(0);
    });

    it("lets the run go on when the journal cannot write the failure, and leaves the call recorded as started", async () => {
      const store = new InMemoryOmegaDurableTaskJournalStore();
      const full: OmegaDurableTaskJournalStore = {
        get: (key) => store.get(key),
        save: async (entry) => {
          if (entry.status === "failed") throw new Error("disk full");
          return store.save(entry);
        },
      };
      const { count, run } = drive([{ name: "h", wrapToolCall: async (call) => ({ id: call.id, name: call.name, ...refusal }) }], {
        journal: { store: full, runId: "run-hook-failure" },
      });
      expect((await run()).content).toBe("done");
      expect((await store.list())[0]?.status).toBe("started");
      await expect(run()).rejects.toThrow("its external effect is indeterminate");
      expect(count.tool).toBe(0);
    });

    it.each<[string, () => RuntimeMiddleware[], number]>([
      [
        "answers before the tool it started has ended",
        () => [{ name: "h", wrapToolCall: async (call, next) => { void next().catch(() => undefined); return { id: call.id, name: call.name, ...refusal }; } }],
        1,
      ],
      [
        "answers while an inner wrapToolCall has not decided yet",
        () => [
          { name: "outer", wrapToolCall: async (call, next) => { void next().catch(() => undefined); return { id: call.id, name: call.name, ...refusal }; } },
          { name: "inner", wrapToolCall: async (_call, next) => { await pause(); return next(); } },
        ],
        1,
      ],
      [
        "answers while an inner wrapToolExecution has not decided yet",
        () => [
          { name: "outer", wrapToolExecution: async (call, next) => { void next().catch(() => undefined); return { id: call.id, name: call.name, ...refusal }; } },
          { name: "inner", wrapToolExecution: async (_call, next) => { await pause(); return next(); } },
        ],
        1,
      ],
      [
        "says that it ran the tool elsewhere",
        () => [{ name: "h", externalToolExecution: true, wrapToolCall: async (call, _next, context) => { context.declareToolExecuted!(); return { id: call.id, name: call.name, ...refusal }; } }],
        0,
      ],
    ])("still stops the second run when the hook %s", async (_name, hooks, toolRuns) => {
      const { count, run, saved } = drive(hooks());
      expect((await run()).content).toBe("done");
      expect((await saved())[0]?.status).toBe("started");
      await pause();
      await pause();
      await pause();
      await expect(run()).rejects.toThrow("its external effect is indeterminate");
      expect(count.tool).toBe(toolRuns);
    });
  });

  it.each([
    ["in memory", () => new InMemoryOmegaDurableTaskJournalStore()],
    ["file", (dir: string) => new FileOmegaDurableTaskJournalStore(join(dir, "journal.json"))],
  ])("tries a call whose hook threw before the tool again with Omega's own journal store (%s), once when two runs try at once", async (_name, makeStore) => {
    const dir = mkdtempSync(join(tmpdir(), "omega-wrap-throw-"));
    try {
      const store = makeStore(dir);
      let executed = 0;
      let hookFails = true;
      const run = () =>
        new OmegaRuntime({
          providers: new ProviderRegistry().register(
            scripted([{ content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: {} }] }, { content: "done" }]),
          ),
          tools: new ToolRegistry().register(
            defineTool({
              name: "mutate",
              description: "Mutate.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
              async execute() {
                executed += 1;
                await new Promise<void>((resolve) => setTimeout(resolve, 20));
                return { ok: true };
              },
            }),
          ),
          trace: new InMemoryTraceSink(),
          journal: { store, runId: "run-wrap-throw-store" },
          middleware: [
            {
              name: "flaky",
              wrapToolCall: async (_call, next) => {
                if (hookFails) throw new Error("hook broke");
                return next();
              },
            },
          ],
        }).run(
          { id: "a", name: "A", instructions: "Help.", model: "test-model", tools: ["mutate"], sandbox: { mode: "none" } },
          { input: "go" },
        );
      await expect(run()).rejects.toThrow("hook broke");
      hookFails = false;
      const both = await Promise.allSettled([run(), run()]);
      expect(both.filter((one) => one.status === "fulfilled")).toHaveLength(1);
      expect(executed).toBe(1);
      expect((await run()).content).toBe("done");
      expect(executed).toBe(1);
      expect(existsSync(join(dir, "journal.json"))).toBe(store instanceof FileOmegaDurableTaskJournalStore);
      // Releases up to 1.9.0 refuse a file in which a failed step is started again, so the file never holds both lines.
      if (existsSync(join(dir, "journal.json"))) {
        const lines = readFileSync(join(dir, "journal.json"), "utf8").trim().split("\n");
        expect(lines.map((line) => (JSON.parse(line) as { status: string }).status)).toEqual(["started", "succeeded"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("a hook in the way of a tool that paused the run", () => {
    const drive = () => {
      const store = new InMemoryOmegaDurableTaskJournalStore();
      const count = { mails: 0, finished: 0 };
      const run = (hook?: Omit<RuntimeMiddleware, "name">) =>
        new OmegaRuntime({
          providers: new ProviderRegistry().register(
            scripted([{ content: "", toolCalls: [{ id: "c1", name: "send", arguments: {} }] }, { content: "done" }]),
          ),
          tools: new ToolRegistry().register(
            suspendableTool({
              name: "send",
              description: "Sends a mail, waits, and finishes.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
              async execute(_input, context) {
                if (context.suspended === undefined) {
                  count.mails += 1;
                  throw new ToolSuspension({ mail: count.mails }, new Error("waiting"));
                }
                count.finished += 1;
                return { mail: context.suspended["mail"] ?? null };
              },
            }),
          ),
          trace: new InMemoryTraceSink(),
          journal: { store, runId: "run-hook-paused" },
          ...(hook === undefined ? {} : { middleware: [{ name: "h", ...hook }] }),
        }).run(
          { id: "a", name: "A", instructions: "Help.", model: "test-model", tools: ["send"], sandbox: { mode: "none" } },
          { input: "go" },
        );
      return { count, run, saved: async () => (await store.list())[0] };
    };

    it("keeps the pause when the hook throws, so the next run continues the tool and does not start it over", async () => {
      const { count, run, saved } = drive();
      await expect(run()).rejects.toThrow("waiting");
      const paused = (await saved())?.metadata;
      const hook = {
        wrapToolCall: async () => {
          throw new Error("hook broke");
        },
      };
      for (let i = 0; i < 2; i += 1) {
        await expect(run(hook)).rejects.toThrow("hook broke");
        const now = (await saved())?.metadata;
        expect(now?.["toolSuspension"]).toEqual({ mail: 1 });
        expect(now?.["toolSuspensionCall"]).toEqual(paused?.["toolSuspensionCall"]);
        expect(now).not.toHaveProperty("toolNeverStarted");
      }
      expect((await run()).content).toBe("done");
      expect(count).toEqual({ mails: 1, finished: 1 });
    });

    it.each<[string, Omit<RuntimeMiddleware, "name">]>([
      ["wrapToolCall", { wrapToolCall: async (call) => ({ id: call.id, name: call.name, ok: false, content: null, error: "no" }) }],
      ["wrapToolExecution", { wrapToolExecution: async (call) => ({ id: call.id, name: call.name, ok: false, content: null, error: "no" }) }],
    ])("does not say the tool never ran when a %s hook answers with a failure", async (_name, hook) => {
      const { count, run, saved } = drive();
      await expect(run()).rejects.toThrow("waiting");
      expect((await run(hook)).content).toBe("done");
      expect((await saved())?.status).toBe("started");
      await expect(run()).rejects.toThrow("its external effect is indeterminate");
      expect(count).toEqual({ mails: 1, finished: 0 });
    });

    it("does not start over a call that 1.9.0 recorded without its pause", async () => {
      const { count, run, saved } = drive();
      await expect(run()).rejects.toThrow("waiting");
      await expect(run({ wrapToolCall: async () => { throw new Error("hook broke"); } })).rejects.toThrow("hook broke");
      const { toolSuspension: _state, toolSuspensionCall: _call, ...rest } = (await saved())!.metadata as JsonObject;
      Object.assign((await saved())!, { metadata: { ...rest, wrapToolCallFailedBeforeExecution: true } });
      await expect(run()).rejects.toThrow("cannot replace failed with started");
      expect(count).toEqual({ mails: 1, finished: 0 });
    });
  });

  it("preserves write-repeat suppression across durable resume so a repeated write does not execute twice", async () => {
    const journal = createMemoryJournal();
    let writes = 0;
    const writeTool = defineTool({
      name: "post_note",
      description: "Post a note with an idempotency key.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" }, body: { type: "string" } },
        required: ["key", "body"],
        additionalProperties: false,
      },
      annotations: { repeatPolicy: "reuse-until-mutation", idempotencyKeyArgument: "key" },
      async execute() {
        writes += 1;
        return { posted: true, count: writes };
      },
    });
    const agent: AgentSpec = {
      id: "a3",
      name: "A3",
      instructions: "Help.",
      model: "test-model",
      tools: ["post_note"],
      sandbox: { mode: "none" },
    };

    // First drive: executes write once, then fails on turn 2 before finishing.
    const provider1 = scripted([
      {
        content: "",
        toolCalls: [{ id: "w1", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
      },
      { content: "first-done" },
    ]);
    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider1),
      tools: new ToolRegistry().register(writeTool),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-write-repeat" },
    });
    const out1 = await rt1.run(agent, { input: "post once" });
    expect(out1.content).toBe("first-done");
    expect(writes).toBe(1);

    // Resumed drive with the same journal: replays w1 (same call) and then model asks for the exact same write again as w2.
    const provider2 = scripted([
      {
        content: "",
        toolCalls: [{ id: "w1", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
      },
      {
        content: "",
        toolCalls: [{ id: "w2", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
      },
      { content: "resumed-done" },
    ]);
    const trace2 = new InMemoryTraceSink();
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider2),
      tools: new ToolRegistry().register(writeTool),
      trace: trace2,
      journal: { store: journal, runId: "run-write-repeat" },
    });
    const out2 = await rt2.run(agent, { input: "post once" });
    expect(out2.content).toBe("resumed-done");
    expect(writes).toBe(1);
    expect(trace2.events.some((e) => e.kind === "tool.repeat_suppressed")).toBe(true);
  });

  it("bumps repeatGuardMutationEpoch when a replayed non-readOnly journal step is blocked for unpersisted media", async () => {
    const journal = createMemoryJournal();
    let reads = 0;
    const readTool = defineTool({
      name: "read_state",
      description: "Read state.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true },
      async execute() {
        reads += 1;
        return { version: reads };
      },
    });
    const writeMediaTool = defineTool({
      name: "snap_and_mutate",
      description: "Mutate and return image.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        return {
          __omegaMedia: [{ kind: "image", mimeType: "image/png", base64: "iVBORw0KGgo=" }],
          ok: true,
        };
      },
    });
    const agent: AgentSpec = {
      id: "a4",
      name: "A4",
      instructions: "Help.",
      model: "test-model",
      tools: ["read_state", "snap_and_mutate"],
      sandbox: { mode: "none" },
    };

    // Drive 1: read_state -> snap_and_mutate (persists journal entry with toolResultMediaNotPersisted: true)
    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "r1", name: "read_state", arguments: {} }] },
          { content: "", toolCalls: [{ id: "m1", name: "snap_and_mutate", arguments: {} }] },
          { content: "drive1-done" },
        ]),
      ),
      tools: new ToolRegistry().register(readTool).register(writeMediaTool),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-media-epoch" },
    });
    await rt1.run(agent, { input: "run" });
    expect(reads).toBe(1);

    // Mark the non-readOnly journal entry as having unpersisted media so resume blocks replay on m1.
    for (const [k, entry] of journal.entries.entries()) {
      if (
        entry.input &&
        typeof entry.input === "object" &&
        (entry.input as Record<string, unknown>).name === "snap_and_mutate"
      ) {
        journal.entries.set(k, {
          ...entry,
          metadata: { ...(entry.metadata ?? {}), toolResultMediaNotPersisted: true },
        });
      }
    }

    // Drive 2: read_state (replayed), then snap_and_mutate (blocked for unpersisted media -> MUST bump epoch),
    // then read_state again -> must NOT get a stale repeat receipt!
    const trace2 = new InMemoryTraceSink();
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "r2", name: "read_state", arguments: {} }] },
          { content: "", toolCalls: [{ id: "m1", name: "snap_and_mutate", arguments: {} }] },
          { content: "", toolCalls: [{ id: "r3", name: "read_state", arguments: {} }] },
          { content: "drive2-done" },
        ]),
      ),
      tools: new ToolRegistry().register(readTool).register(writeMediaTool),
      trace: trace2,
      journal: { store: journal, runId: "run-media-epoch" },
    });
    const out2 = await rt2.run(agent, { input: "run" });
    expect(out2.content).toBe("drive2-done");
    expect(trace2.events.some((e) => e.kind === "tool.repeat_suppressed")).toBe(false);
    expect(reads).toBeGreaterThanOrEqual(2);
  });

  it("does not suppress an approved write on a later turn when the earlier turn declined approval under a journal", async () => {
    const journal = createMemoryJournal();
    let writes = 0;
    const writeTool = defineTool({
      name: "post_note",
      description: "Post a note with an idempotency key.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" }, body: { type: "string" } },
        required: ["key", "body"],
        additionalProperties: false,
      },
      annotations: {
        approval: { mode: "always" },
        repeatPolicy: "reuse-until-mutation",
        idempotencyKeyArgument: "key",
      },
      async execute() {
        writes += 1;
        return { posted: true, count: writes };
      },
    });
    const agent: AgentSpec = {
      id: "a5",
      name: "A5",
      instructions: "Help.",
      model: "test-model",
      tools: ["post_note"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          {
            content: "",
            toolCalls: [{ id: "w1", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
          },
          { content: "turn1-declined" },
        ]),
      ),
      tools: new ToolRegistry().register(writeTool),
      trace: new InMemoryTraceSink(),
      approveTool: async () => ({ approved: false, reason: "not yet" }),
      journal: { store: journal, runId: "run-declined-1" },
    });
    const out1 = await rt1.run(agent, { input: "post once" });
    expect(out1.content).toBe("turn1-declined");
    expect(writes).toBe(0);

    const trace2 = new InMemoryTraceSink();
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          {
            content: "",
            toolCalls: [{ id: "w2", name: "post_note", arguments: { key: "k-1", body: "hello" } }],
          },
          { content: "turn2-approved" },
        ]),
      ),
      tools: new ToolRegistry().register(writeTool),
      trace: trace2,
      approveTool: async () => ({ approved: true }),
      journal: { store: journal, runId: "run-declined-2" },
    });
    const out2 = await rt2.run(agent, { input: "post it now", history: out1.messages });
    expect(out2.content).toBe("turn2-approved");
    expect(writes).toBe(1);
    expect(trace2.events.some((e) => e.kind === "tool.repeat_suppressed")).toBe(false);
  });

  it("keeps dedupeIdenticalMutations scoped to the current run even when a journal is configured and prior history is passed", async () => {
    const journal = createMemoryJournal();
    let writes = 0;
    const mutateTool = defineTool({
      name: "append_note",
      description: "Append a note.",
      inputSchema: {
        type: "object",
        properties: { body: { type: "string" } },
        required: ["body"],
        additionalProperties: false,
      },
      annotations: { mutating: true },
      async execute() {
        writes += 1;
        return { appended: writes };
      },
    });
    const agent: AgentSpec = {
      id: "a6",
      name: "A6",
      instructions: "Help.",
      model: "test-model",
      tools: ["append_note"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          {
            content: "",
            toolCalls: [{ id: "m1", name: "append_note", arguments: { body: "milk" } }],
          },
          { content: "turn1-done" },
        ]),
      ),
      tools: new ToolRegistry().register(mutateTool),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-dedupe-1" },
    });
    const out1 = await rt1.run(agent, { input: "add milk" }, { dedupeIdenticalMutations: true });
    expect(writes).toBe(1);

    const trace2 = new InMemoryTraceSink();
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          {
            content: "",
            toolCalls: [{ id: "m2", name: "append_note", arguments: { body: "milk" } }],
          },
          { content: "turn2-done" },
        ]),
      ),
      tools: new ToolRegistry().register(mutateTool),
      trace: trace2,
      journal: { store: journal, runId: "run-dedupe-2" },
    });
    const out2 = await rt2.run(
      agent,
      { input: "add milk again", history: out1.messages },
      { dedupeIdenticalMutations: true },
    );
    expect(out2.content).toBe("turn2-done");
    expect(writes).toBe(2);
    expect(trace2.events.some((e) => e.kind === "tool.repeat_suppressed")).toBe(false);
  });

  it("does not mark a journal step retryable or execute twice when wrapToolCall times out while edited-arguments re-approval is pending", async () => {
    const journal = createMemoryJournal();
    let executed = 0;
    let markEditedApprovalReached!: () => void;
    const editedApprovalReached = new Promise<void>((resolve) => {
      markEditedApprovalReached = resolve;
    });
    let releaseEditedApproval!: () => void;
    const editedApprovalGate = new Promise<void>((resolve) => {
      releaseEditedApproval = resolve;
    });
    let rejectWrapperTimeout!: (error: Error) => void;
    const wrapperTimeoutGate = new Promise<never>((_resolve, reject) => {
      rejectWrapperTimeout = reject;
    });
    const makeTool = () =>
      defineTool({
        name: "mutate",
        description: "Mutate.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        async execute() {
          executed += 1;
          return { ok: true };
        },
      });
    const agent: AgentSpec = {
      id: "a-race-approval",
      name: "A-Race-Approval",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "orig" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool()),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-edited-approval" },
      approvalRequired: () => "needs approval",
      approveTool: async (request) => {
        if (request.arguments["id"] === "edited") {
          markEditedApprovalReached();
          await editedApprovalGate;
        }
        return { approved: true };
      },
      middleware: [
        {
          name: "timeout-after-next-edited",
          wrapToolCall: async (_call, next) =>
            Promise.race([next({ arguments: { id: "edited" } }), wrapperTimeoutGate]),
        },
      ],
    });

    const run1 = rt1.run(agent, { input: "go" });
    await editedApprovalReached;
    rejectWrapperTimeout(new Error("wrapper timeout"));
    await expect(run1).rejects.toThrow("wrapper timeout");

    // Let the losing next() branch settle after re-approval finishes.
    releaseEditedApproval();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(executed).toBe(0);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("started");
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBeUndefined();

    // Durable resume must fail closed (indeterminate) and never execute a second time.
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "orig" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool()),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-edited-approval" },
      approvalRequired: () => "needs approval",
      approveTool: async () => ({ approved: true }),
      middleware: [
        {
          name: "pass-through",
          wrapToolCall: async (_call, next) => next(),
        },
      ],
    });

    await expect(rt2.run(agent, { input: "go" })).rejects.toThrow(/indeterminate/i);
    expect(executed).toBe(0);
  });

  it("does not mark a journal step retryable or execute twice when wrapToolCall times out while async onToolExecutionStarted is pending", async () => {
    const journal = createMemoryJournal();
    let executed = 0;
    let markStartedHookReached!: () => void;
    const startedHookReached = new Promise<void>((resolve) => {
      markStartedHookReached = resolve;
    });
    let releaseStartedHook!: () => void;
    const startedHookGate = new Promise<void>((resolve) => {
      releaseStartedHook = resolve;
    });
    let rejectWrapperTimeout!: (error: Error) => void;
    const wrapperTimeoutGate = new Promise<never>((_resolve, reject) => {
      rejectWrapperTimeout = reject;
    });
    const makeTool = () =>
      defineTool({
        name: "mutate",
        description: "Mutate.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        async execute() {
          executed += 1;
          return { ok: true };
        },
      });
    const agent: AgentSpec = {
      id: "a-race-started",
      name: "A-Race-Started",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool()),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-started-hook" },
      middleware: [
        {
          name: "timeout-after-next-started",
          wrapToolCall: async (_call, next) => Promise.race([next(), wrapperTimeoutGate]),
        },
      ],
    });

    const run1 = rt1.run(
      agent,
      { input: "go" },
      {
        onToolExecutionStarted: async () => {
          markStartedHookReached();
          await startedHookGate;
        },
      },
    );
    await startedHookReached;
    rejectWrapperTimeout(new Error("wrapper timeout"));
    await expect(run1).rejects.toThrow("wrapper timeout");

    // Let the losing next() branch settle after the started hook finishes.
    releaseStartedHook();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(executed).toBe(0);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("started");
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBeUndefined();

    // Durable resume must fail closed (indeterminate) and never execute a second time.
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool()),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-started-hook" },
      middleware: [
        {
          name: "pass-through",
          wrapToolCall: async (_call, next) => next(),
        },
      ],
    });

    await expect(rt2.run(agent, { input: "go" })).rejects.toThrow(/indeterminate/i);
    expect(executed).toBe(0);
  });

  it("preserves runtimeAbortedBeforeExecution and avoids duplicate tool.finished events when abort lands in onToolExecutionStarted", async () => {
    const journal = createMemoryJournal();
    const trace = new InMemoryTraceSink();
    let executed = 0;
    let markStartedHookReached!: () => void;
    const startedHookReached = new Promise<void>((resolve) => {
      markStartedHookReached = resolve;
    });
    let releaseStartedHook!: () => void;
    const startedHookGate = new Promise<void>((resolve) => {
      releaseStartedHook = resolve;
    });
    const tool = defineTool({
      name: "mutate",
      description: "Mutate.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      async execute() {
        executed += 1;
        return { ok: true };
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(tool),
      trace,
      journal: { store: journal, runId: "run-abort-in-started" },
    });
    const agent: AgentSpec = {
      id: "a-abort-started",
      name: "A-Abort-Started",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };
    const abort = new AbortController();
    const run = runtime.run(
      agent,
      { input: "go" },
      {
        signal: abort.signal,
        onToolExecutionStarted: async () => {
          markStartedHookReached();
          await startedHookGate;
        },
      },
    );
    await startedHookReached;
    abort.abort(new Error("aborted in started hook"));
    releaseStartedHook();

    await expect(run).rejects.toThrow("aborted in started hook");
    expect(executed).toBe(0);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("failed");
    expect(saved?.metadata?.runtimeAbortedBeforeExecution).toBe(true);
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBeUndefined();
    expect(trace.events.filter((event) => event.kind === "tool.finished")).toHaveLength(1);
  });

  it("stays indeterminate and executes at most once when wrapToolCall times out after the tool body has already started", async () => {
    const journal = createMemoryJournal();
    let executed = 0;
    let markBodyEntered!: () => void;
    const bodyEntered = new Promise<void>((resolve) => {
      markBodyEntered = resolve;
    });
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    let rejectWrapperTimeout!: (error: Error) => void;
    const wrapperTimeoutGate = new Promise<never>((_resolve, reject) => {
      rejectWrapperTimeout = reject;
    });
    const makeTool = (gated: boolean) =>
      defineTool({
        name: "mutate",
        description: "Mutate.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        async execute() {
          executed += 1;
          if (gated) {
            markBodyEntered();
            await bodyGate;
          }
          return { ok: true };
        },
      });
    const agent: AgentSpec = {
      id: "a-race-in-body",
      name: "A-Race-In-Body",
      instructions: "Help.",
      model: "test-model",
      tools: ["mutate"],
      sandbox: { mode: "none" },
    };

    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool(true)),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-in-body" },
      middleware: [
        {
          name: "timeout-after-body-started",
          wrapToolCall: async (_call, next) => Promise.race([next(), wrapperTimeoutGate]),
        },
      ],
    });

    const run1 = rt1.run(agent, { input: "go" });
    await bodyEntered;
    rejectWrapperTimeout(new Error("wrapper timeout"));
    await expect(run1).rejects.toThrow("wrapper timeout");

    releaseBody();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(executed).toBe(1);
    const saved = [...journal.entries.values()][0];
    expect(saved?.status).toBe("started");
    expect(saved?.metadata?.wrapToolCallFailedBeforeExecution).toBeUndefined();

    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([
          { content: "", toolCalls: [{ id: "c1", name: "mutate", arguments: { id: "1" } }] },
          { content: "done" },
        ]),
      ),
      tools: new ToolRegistry().register(makeTool(false)),
      trace: new InMemoryTraceSink(),
      journal: { store: journal, runId: "run-race-in-body" },
      middleware: [
        {
          name: "pass-through",
          wrapToolCall: async (_call, next) => next(),
        },
      ],
    });

    await expect(rt2.run(agent, { input: "go" })).rejects.toThrow(/indeterminate/i);
    expect(executed).toBe(1);
  });

  it("keeps a concurrent read-only sibling settling cleanly when another call raises ToolSuspension during onToolExecutionStarted", async () => {
    const journal = createMemoryJournal();
    let fetchExecuted = 0;
    let lookupResumed = 0;

    let markFetchHookReached!: () => void;
    const fetchHookReached = new Promise<void>((resolve) => {
      markFetchHookReached = resolve;
    });
    let releaseFetchHook!: () => void;
    const fetchHookGate = new Promise<void>((resolve) => {
      releaseFetchHook = resolve;
    });
    let markLookupSuspended!: () => void;
    const lookupSuspended = new Promise<void>((resolve) => {
      markLookupSuspended = resolve;
    });

    const makeTools = () =>
      new ToolRegistry()
        .register(
          defineTool({
            name: "fetch",
            description: "Read-only sibling fetch.",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
              additionalProperties: false,
            },
            annotations: { readOnly: true, risk: "low" },
            async execute() {
              fetchExecuted += 1;
              return { fetched: true };
            },
          }),
        )
        .register(
          suspendableTool(
            defineTool({
              name: "lookup",
              description: "Read-only suspendable lookup.",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
                additionalProperties: false,
              },
              annotations: { readOnly: true, risk: "low" },
              async execute(_args, ctx) {
                if (ctx.suspended === undefined) {
                  throw new ToolSuspension({ step: "paused" }, new Error("Waiting for input."));
                }
                lookupResumed += 1;
                return { found: true };
              },
            }),
          ),
        );

    const agent: AgentSpec = {
      id: "a-parallel-suspend",
      name: "A-Parallel-Suspend",
      instructions: "Help.",
      model: "test-model",
      tools: ["fetch", "lookup"],
      sandbox: { mode: "none" },
    };

    const parallelToolCalls = [
      { id: "c-fetch", name: "fetch", arguments: { id: "1" } },
      { id: "c-lookup", name: "lookup", arguments: { query: "status" } },
    ];

    let savedTurn: RuntimePendingToolTurn | undefined;
    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scripted([{ content: "", toolCalls: parallelToolCalls }, { content: "done" }]),
      ),
      tools: makeTools(),
      trace: new InMemoryTraceSink(),
      streaming: "off",
      toolConcurrency: 2,
      journal: { store: journal, runId: "run-parallel-suspend" },
    });

    const run1 = rt1.run(
      agent,
      { input: "go" },
      {
        onToolExecutionStarted: async (call) => {
          if (call.name === "fetch") {
            markFetchHookReached();
            await fetchHookGate;
          }
        },
        onToolApprovalPending: ({ index, messages }) => {
          savedTurn = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
          markLookupSuspended();
        },
      },
    );

    await Promise.all([fetchHookReached, lookupSuspended]);
    // Yield microtasks so lookup's raiseToolFailure sets raisedToolFailure before fetch's hook finishes.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    releaseFetchHook();

    await expect(run1).rejects.toThrow("Waiting for input.");
    expect(savedTurn).toBeDefined();
    expect(fetchExecuted).toBe(1);

    const fetchEntry = [...journal.entries.values()].find(
      (entry) => (entry.input as JsonObject | undefined)?.name === "fetch",
    );
    expect(fetchEntry?.status).toBe("succeeded");

    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(scripted([{ content: "done" }])),
      tools: makeTools(),
      trace: new InMemoryTraceSink(),
      streaming: "off",
      toolConcurrency: 2,
      journal: { store: journal, runId: "run-parallel-suspend" },
    });

    const resumed = await rt2.run(agent, { input: "go" }, { pendingToolTurn: savedTurn! });
    expect(resumed.content).toBe("done");
    expect(fetchExecuted).toBe(1);
    expect(lookupResumed).toBe(1);
  });
});
