/** A repeated call of one of Omega's own reading tools: "unchanged" is said only after a new look, and only when it is true. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  createBaselineBashTools,
  defineTool,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaDurableTaskJournalRecord,
  type ToolDefinition,
  type ToolResult,
} from "./index.js";
import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import { modelStillHasResult, repeatedContentDigest } from "./repeat-look-again.js";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "omega-repeat-look-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const REUSE = "reuse-until-mutation" as const;
const KEPT_ANSWER = (tool: string, priorCallId: string) => ({
  ok: true,
  protocol: "omega-runtime-tool-repeat-guard/v0",
  tool,
  repeated: true,
  unchangedSincePriorCall: true,
  priorCallId,
  guidance:
    "This read-only inspection already succeeded and no mutating tool has run since. " +
    "Use the prior receipt and continue to the answer instead of calling it again.",
});

/** Calls `name` with the same arguments `calls` times, one a turn; `before(n)` runs before the model asks for call n. */
async function repeat(
  tool: ToolDefinition,
  args: JsonObject,
  calls: number,
  before: (call: number) => void,
  options: {
    root?: string;
    journal?: ReturnType<typeof memoryJournal>;
    contextManager?: RuntimeContextManager;
    /** The model gives every call this id, as some local models do. */
    callId?: string;
    /** Another tool that call `at` (or each call up to `until`) asks for instead. */
    other?: { at: number; until?: number; tool: ToolDefinition };
  } = {},
) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "repeat-look-model",
    supports: ["text"],
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      const call = requests.length - 1;
      if (call >= calls) return { content: "Done." };
      before(call);
      const { at, until = at } = options.other ?? { at: -1 };
      const other = call >= at && call <= until ? options.other?.tool : undefined;
      return {
        content: "",
        toolCalls: [
          {
            id: options.callId ?? `c${call}`,
            name: (other ?? tool).name,
            arguments: other === undefined ? args : {},
          },
        ],
      };
    },
  };
  const trace = new InMemoryTraceSink();
  const started: string[] = [];
  const tools = new ToolRegistry().register(tool);
  if (options.other !== undefined) tools.register(options.other.tool);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    trace,
    maxTurns: calls + 2,
    ...(options.contextManager !== undefined ? { contextManager: options.contextManager } : {}),
    ...(options.journal !== undefined
      ? { journal: { store: options.journal, runId: "repeat-look-run" } }
      : {}),
  });
  const output = await runtime.run(
    {
      id: "repeat-look-agent",
      name: "Repeat",
      instructions: "Look until it is there.",
      model: provider.id,
      tools: tools.list().map((entry) => entry.name),
      sandbox:
        options.root === undefined ? { mode: "none" } : { mode: "local", root: options.root },
    },
    { input: "Look." },
    {
      onToolExecutionStarted: (call) => {
        started.push(call.id);
      },
    },
  );
  const read = (id: string): JsonValue =>
    JSON.parse(
      requests.at(-1)!.messages.find((message) => message.toolCallId === id)!.content as string,
    ) as JsonValue;
  const suppressed = trace.events
    .filter((event) => event.kind === "tool.repeat_suppressed")
    .map((event) => event.data);
  const kinds = trace.events.map((event) => event.kind as string);
  const eventsOf = (id: string) =>
    trace.events
      .filter((event) => (event.data.callId ?? event.data.id) === id)
      .map((event) => event.kind as string)
      .filter((kind) => /^tool\.(started|repeat_suppressed|finished)$/.test(kind));
  return { output, read, started, suppressed, requests, kinds, eventsOf };
}

function memoryJournal() {
  const records = new Map<string, OmegaDurableTaskJournalRecord>();
  return {
    records,
    async get(key: string) {
      return records.get(key);
    },
    async save(record: OmegaDurableTaskJournalRecord) {
      records.set(record.idempotencyKey, record);
      return record;
    },
    async list() {
      return [...records.values()];
    },
  };
}

/** A reading tool that returns `state()`; one of Omega's own when `own`. */
function snapshot(
  state: () => JsonValue,
  own: boolean,
  name = "state_status",
): { tool: ToolDefinition; runs: () => number } {
  let runs = 0;
  const annotations = { readOnly: true, idempotent: true, repeatPolicy: REUSE } as const;
  const tool = defineTool({
    name,
    description: "The state.",
    inputSchema: {
      type: "object",
      properties: { of: { type: "string" } },
      additionalProperties: false,
    },
    annotations: own ? withBuiltInToolIdentity("state_status", annotations) : annotations,
    execute: () => {
      runs += 1;
      return state();
    },
  });
  return { tool, runs: () => runs };
}

const contentOf = (results: readonly ToolResult[]) => results.map((result) => result.content);

describe("a repeated call of one of Omega's own reading tools", () => {
  it("find_files sees a file that another program wrote between two identical calls", async () => {
    const root = realpathSync(mkdtempSync(join(scratch, "tree-")));
    writeFileSync(join(root, "a.done"), "");
    const tool = createBaselineBashTools({ cwd: root, loginShell: false }).find(
      (entry) => entry.name === "find_files",
    )!;
    const run = await repeat(
      tool,
      { name: "*.done" },
      6,
      (call) => {
        if (call === 3) writeFileSync(join(root, "b.done"), "");
      },
      { root },
    );
    const full = (n: number) => run.read(`c${n}`) as { count?: number; paths?: string[] };
    expect(full(0)).toMatchObject({ count: 1 });
    expect(run.read("c1")).toEqual(KEPT_ANSWER("find_files", "c0"));
    expect(run.read("c2")).toEqual(KEPT_ANSWER("find_files", "c0"));
    expect(full(3)).toMatchObject({ count: 2 });
    expect(full(3).paths!.some((path) => path.endsWith("b.done"))).toBe(true);
    // From here on the answer names the call that saw the new state.
    expect(run.read("c4")).toEqual(KEPT_ANSWER("find_files", "c3"));
    expect(run.read("c5")).toEqual(KEPT_ANSWER("find_files", "c3"));
    expect(run.output.toolResults[1]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true, repeatPolicy: REUSE, priorCallId: "c0" },
    });
    expect(run.output.toolResults[3]!.metadata?.repeatSuppressed).toBeUndefined();
    expect(run.suppressed.map((data) => [data.callId, data.priorCallId])).toEqual([
      ["c1", "c0"],
      ["c2", "c0"],
      ["c4", "c3"],
      ["c5", "c3"],
    ]);
    expect(run.started).toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
    // A repeat has started when it is answered, and it finishes once: a trace store counts it as one call.
    expect(run.eventsOf("c1")).toEqual(["tool.started", "tool.repeat_suppressed", "tool.finished"]);
  }, 30_000);

  it("a state that goes back to an earlier one is a change, too", async () => {
    let state = "on";
    const { tool } = snapshot(() => ({ state }), true);
    const run = await repeat(tool, { of: "x" }, 4, (call) => {
      state = call === 1 ? "off" : "on";
    });
    expect([0, 1, 2].map((n) => run.read(`c${n}`))).toEqual([
      { state: "on" },
      { state: "off" },
      { state: "on" },
    ]);
    expect(run.read("c3")).toEqual(KEPT_ANSWER("state_status", "c2"));
  });

  it("after a tool of the run changed something, the next look is given in full, also when it is the same", async () => {
    const { tool, runs } = snapshot(() => ({ state: "on" }), true);
    const write = defineTool({
      name: "write_note",
      description: "Writes.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: false },
      execute: () => ({ written: true }),
    });
    const run = await repeat(tool, { of: "x" }, 5, () => {}, { other: { at: 2, tool: write } });
    expect(run.read("c1")).toEqual(KEPT_ANSWER("state_status", "c0"));
    expect(run.read("c2")).toEqual({ written: true });
    expect(run.read("c3")).toEqual({ state: "on" });
    expect(run.read("c4")).toEqual(KEPT_ANSWER("state_status", "c3"));
    expect(runs()).toBe(4);
  });

  it.each([
    [
      "context.fresh_start",
      { compactAtTokenFraction: 0.99, stuckRepeatCount: 3, maxFreshStarts: 2 },
    ],
    [
      "context.compacted",
      { compactAtTokenFraction: 0.0001, stuckRepeatCount: 1e6, maxFreshStarts: 0 },
    ],
  ])(
    "the result is given in full again once it has left the conversation: %s",
    async (kind, thresholds) => {
      const contextManager = new RuntimeContextManager({
        thresholds: { consolidateAtEpisodicPressure: 1e6, stallTurns: 1e6, ...thresholds },
        windowMax: 100_000,
        compactionKeepRecent: 2,
        transcriptSummarizer: async () => "PROGRESS: looked.",
      });
      const { tool, runs } = snapshot(() => ({ state: "on" }), true);
      const run = await repeat(tool, { of: "x" }, 8, () => {}, { contextManager });
      expect(run.kinds).toContain(kind);
      expect(runs()).toBe(8);
      const results = run.output.toolResults;
      const full = results.filter((result) => result.metadata?.repeatSuppressed === undefined);
      expect(full.length).toBeGreaterThan(1);
      expect(full.length).toBeLessThan(8);
      expect(contentOf(full)).toEqual(full.map(() => ({ state: "on" })));
      // The short answer was only ever given while the model could still read the result it names.
      for (const data of run.suppressed) {
        const asked = run.requests[Number(String(data.callId).slice(1))]!;
        expect(asked.messages.map((message) => message.toolCallId)).toContain(data.priorCallId);
      }
    },
  );

  it.each([
    { reads: 3, left: false },
    { reads: 40, left: true },
  ])(
    "after $reads long reads with the default context manager the answer fits what the request still holds",
    async ({ reads, left }) => {
      let n = 0;
      const read = defineTool({
        name: "read_part",
        description: "Reads.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnly: true },
        execute: () => ({ part: n++, text: `line ${n} `.repeat(3_000) }),
      });
      const { tool } = snapshot(() => ({ state: "on" }), true);
      const run = await repeat(tool, { of: "x" }, reads + 2, () => {}, {
        contextManager: new RuntimeContextManager({}),
        other: { at: 1, until: reads, tool: read },
      });
      const again = `c${reads + 1}`;
      const asked = run.requests[reads + 1]!.messages.map((message) => message.toolCallId);
      expect(asked.includes("c0")).toBe(!left);
      expect(run.read(again)).toEqual(left ? { state: "on" } : KEPT_ANSWER("state_status", "c0"));
    },
  );

  it.each([
    { reads: 3, short: true },
    { reads: 40, short: false },
  ])(
    "a model that gives every call the same id gets the right answer after $reads long reads",
    async ({ reads, short }) => {
      let n = 0;
      const read = defineTool({
        name: "read_part",
        description: "Reads.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnly: true },
        execute: () => ({ part: n++, text: `line ${n} `.repeat(3_000) }),
      });
      const { tool, runs } = snapshot(() => ({ state: "on" }), true);
      const run = await repeat(tool, { of: "x" }, reads + 2, () => {}, {
        contextManager: new RuntimeContextManager({}),
        callId: "call_0",
        other: { at: 1, until: reads, tool: read },
      });
      expect(runs()).toBe(2);
      expect(run.output.toolResults.at(-1)!.content).toEqual(
        short ? KEPT_ANSWER("state_status", "call_0") : { state: "on" },
      );
    },
  );

  it("a result counts as readable only with its own text, because call ids can come again", () => {
    const sent = [{ role: "tool" as const, toolCallId: "call_0", content: "new" }];
    expect(modelStillHasResult(sent, "call_0", "new")).toBe(true);
    expect(modelStillHasResult(sent, "call_0", "old")).toBe(false);
    expect(modelStillHasResult(sent, "call_1", "new")).toBe(false);
  });

  it("two equal calls of one turn: the second gets the short answer", async () => {
    const { tool, runs } = snapshot(() => ({ state: "on" }), true);
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "two-calls-model",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        if (requests.length > 1) return { content: "Done." };
        return {
          content: "",
          toolCalls: ["a", "b"].map((id) => ({ id, name: tool.name, arguments: { of: "x" } })),
        };
      },
    };
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool),
    }).run(
      { id: "two", name: "Two", instructions: "Look.", model: provider.id, tools: [tool.name] },
      { input: "Look." },
    );
    expect(runs()).toBe(2);
    expect(contentOf(output.toolResults)).toEqual([
      { state: "on" },
      KEPT_ANSWER("state_status", "a"),
    ]);
  });

  it("a look that fails between two equal ones is told as a failure", async () => {
    let call = 0;
    const { tool } = snapshot(() => {
      if (call === 1) throw new Error("the folder is gone");
      return { state: "on" };
    }, true);
    const run = await repeat(tool, { of: "x" }, 3, (n) => {
      call = n;
    });
    expect(JSON.stringify(run.read("c1"))).toContain("the folder is gone");
    expect(run.read("c2")).toEqual(KEPT_ANSWER("state_status", "c0"));
  });

  it("the time a call took and the order of the found paths are no change", async () => {
    let n = 0;
    const { tool } = snapshot(() => {
      n += 1;
      return { paths: n % 2 === 0 ? ["b", "a"] : ["a", "b"], stats: { elapsedMs: n } };
    }, true);
    const run = await repeat(tool, { of: "x" }, 2, () => {});
    expect(run.read("c1")).toEqual(KEPT_ANSWER("state_status", "c0"));
    expect(repeatedContentDigest({ hits: [{ line: 1 }, { line: 2 }] })).not.toBe(
      repeatedContentDigest({ hits: [{ line: 2 }, { line: 1 }] }),
    );
    expect(repeatedContentDigest({ ranked: ["a", "b"] })).not.toBe(
      repeatedContentDigest({ ranked: ["b", "a"] }),
    );
    expect(repeatedContentDigest({ files: ["a"] })).not.toBe(
      repeatedContentDigest({ files: ["a", "b"] }),
    );
  });

  it("the journal keeps every result in full, so a resumed run does not replay the short answer", async () => {
    const journal = memoryJournal();
    const first = snapshot(() => ({ state: "on" }), true);
    const run = await repeat(first.tool, { of: "x" }, 2, () => {}, { journal });
    expect(run.read("c1")).toEqual(KEPT_ANSWER("state_status", "c0"));
    expect([...journal.records.values()].map((record) => record.result)).toEqual([
      { state: "on" },
      { state: "on" },
    ]);
    const again = snapshot(() => ({ state: "off" }), true);
    const resumed = await repeat(again.tool, { of: "x" }, 2, () => {}, { journal });
    expect(again.runs()).toBe(0);
    expect(contentOf(resumed.output.toolResults)).toEqual([{ state: "on" }, { state: "on" }]);
  });
});

describe("a repeated call of a tool of the host's own", () => {
  it.each([
    ["with any name", "state_reader"],
    ["with the name of one of Omega's own", "state_status"],
  ])("is answered without running it, as its author asked for: a tool %s", async (_how, name) => {
    let state = "on";
    const { tool, runs } = snapshot(() => ({ state }), false, name);
    const run = await repeat(tool, { of: "x" }, 3, (call) => {
      if (call === 2) state = "off";
    });
    expect(runs()).toBe(1);
    expect(run.read("c2")).toEqual(KEPT_ANSWER(name, "c0"));
    expect(run.output.toolResults[2]!.metadata).toEqual({
      repeatSuppressed: true,
      repeatPolicy: REUSE,
      priorCallId: "c0",
    });
    expect(run.started).toEqual(["c0"]);
  });
});
