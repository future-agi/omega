import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, readBitemporalEnvelope } from "@omega/memory";
import { memoryTools } from "./memory-tools.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, MemoryRecord, ModelProvider, ToolDefinition } from "./types.js";

const INPUT = "2026-11-01T12:00:00.000Z";
const EXECUTION = "2026-11-01T12:00:05.000Z";
const PERSISTENCE = "2026-11-01T12:00:12.000Z";
const CALLER = "2025-06-02T03:04:05.000Z";
const root = path.resolve(import.meta.dirname, "../../../.omega/remember-tool/fixtures");
const dirs: string[] = [];
type Mode = "true" | "omitted" | "false" | "inherited" | "accessor";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function capture(mode: Mode, variant: "builtin" | "custom" | "file" | "envelope" = "builtin") {
  vi.restoreAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(INPUT));
  const now = vi.spyOn(Date, "now");
  let ids = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`);
  vi.spyOn(performance, "now").mockReturnValue(100);
  let file: string | undefined;
  if (variant === "file") {
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, "off-"));
    dirs.push(dir);
    file = path.join(dir, "memory.json");
  }
  const options = { embedder: null, lexical: null, selector: null, graph: false, sourceTimeEnvelope: variant === "envelope" };
  const store = file === undefined ? new InMemoryMemoryStore(options) : new FileMemoryStore(file, { ...options, encryption: false });
  const put = store.put.bind(store);
  vi.spyOn(store, "put").mockImplementation(record => {
    vi.setSystemTime(new Date(PERSISTENCE));
    return put(record);
  });
  // Explicit `retrieval: {}` keeps the recall of the unmodified runtime, so the pinned trace below holds under any recall default.
  const memory: NonNullable<AgentSpec["memory"]> = { enabled: true, scopes: ["user"], writeUserMessages: false, writeAssistantMessages: false, retrieval: {} };
  const getter = vi.fn(() => { throw new Error("sourceTimestamps getter ran"); });
  if (mode === "accessor") Object.defineProperty(memory, "sourceTimestamps", { get: getter, enumerable: true });
  if (mode === "inherited") Object.setPrototypeOf(memory, { sourceTimestamps: true });
  if (mode === "false" || mode === "true") Object.defineProperty(memory, "sourceTimestamps", { value: mode === "true" });
  const custom: ToolDefinition = { name: "save_pair", description: "Save two facts.", inputSchema: {}, async execute(_, ctx) {
    const draft = { scope: "user" as const, ownerId: "ada", content: "First", tags: [], importance: 0.8 };
    await ctx.remember({ ...draft, metadata: { label: "one", source: { role: "note", timestamp: CALLER } } });
    vi.setSystemTime(new Date(EXECUTION));
    await ctx.remember({ ...draft, content: "Second", metadata: { label: "two", source: { role: "note" } } });
    return "saved";
  } };
  const tool = variant === "custom" ? custom : memoryTools({ store })[0];
  let first = true;
  const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() {
    if (!first) return { content: "Saved." };
    first = false;
    vi.setSystemTime(new Date(EXECUTION));
    return { content: "", toolCalls: [{ name: tool.name, id: "call", arguments: variant === "custom" ? {} : { fact: "I prefer aisle seats." } }] };
  } };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ tools: new ToolRegistry().register(tool), providers: new ProviderRegistry().register(provider), memory: store, trace });
  const output = await runtime.run({ id: "concierge", name: "Concierge", instructions: "Save facts.", model: provider.id, tools: [tool.name], memory, sandbox: { mode: "none" } },
    { input: "Remember this.", sessionId: "remember-fixture", userId: "ada" });
  expect(getter).not.toHaveBeenCalled();
  return { records: output.memoriesWritten, bytes: file === undefined ? undefined : await readFile(file), trace: JSON.stringify(trace.events), calls: now.mock.calls.length };
}

it("ON_REMEMBER_CARRIES_SOURCE_TIME", async () => {
  const { records } = await capture("true");
  expect(records).toMatchObject([{ createdAt: PERSISTENCE, tags: ["memory_tools"], metadata: { source: { timestamp: EXECUTION } } }]);
});

it("ON_CALLER_TIMESTAMP_WINS", async () => {
  const { records } = await capture("true", "custom");
  expect(records.map(r => r.metadata)).toEqual([
    { label: "one", source: { role: "note", timestamp: CALLER } },
    { label: "two", source: { role: "note", timestamp: EXECUTION } }
  ]);
});

it("ON_WITH_STORE_SOURCE_TIME_ENVELOPE", async () => {
  const { records } = await capture("true", "envelope");
  expect(readBitemporalEnvelope(records[0]?.metadata)).toMatchObject({ validFrom: EXECUTION, recordedAt: PERSISTENCE, coverage: "asserted" });
});

async function captureReceiver(memoryWriteGate: boolean, field: "content" | "tags" | "memoizedTags") {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(INPUT));
  const receivers: object[] = [];
  let atStore = false;
  class Note {
    readonly scope = "user" as const;
    readonly ownerId = "ada";
    readonly tags = ["note"];
    readonly importance = 0.8;
    #text = "I prefer aisle seats.";
    get content() {
      receivers.push(this);
      // Distinguish the remember call from a timestamp taken after screening or persistence.
      vi.setSystemTime(new Date(PERSISTENCE));
      return this.#text;
    }
  }
  class TaggedNote {
    readonly scope = "user" as const;
    readonly ownerId = "ada";
    readonly importance = 0.8;
    readonly content = "I prefer aisle seats.";
    #tags = ["private tag"];
    get tags() {
      if (!atStore) throw new Error("tags read before persistence");
      receivers.push(this);
      return this.#tags;
    }
  }
  const note = field === "memoizedTags" ? {
    scope: "user" as const, ownerId: "ada", importance: 0.8, content: "I prefer aisle seats.",
    get tags(): string[] {
      if (!atStore) throw new Error("tags read before persistence");
      receivers.push(this);
      const tags = ["cached tag"];
      Object.defineProperty(this, "tags", { value: tags, enumerable: true, configurable: false, writable: false });
      return tags;
    }
  } : Object.freeze(field === "tags" ? new TaggedNote() : new Note());
  const tool: ToolDefinition = {
    name: "save_note", description: "Save a note.", inputSchema: {},
    async execute(_, ctx) {
      vi.setSystemTime(new Date(EXECUTION));
      await ctx.remember(note);
      return "saved";
    }
  };
  let first = true;
  const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() {
    if (!first) return { content: "Saved." };
    first = false;
    return { content: "", toolCalls: [{ name: tool.name, id: "call", arguments: {} }] };
  } };
  const saved: MemoryRecord[] = [];
  const runtime = new OmegaRuntime({
    tools: new ToolRegistry().register(tool), providers: new ProviderRegistry().register(provider),
    autoTracing: false, memoryWriteGate,
    memory: {
      async search() { return []; }, async list() { return saved; }, async delete() { return false; },
      async put(record) {
        // A custom store may read inherited content directly when runtime screening is off.
        const content = record.content;
        atStore = true;
        vi.setSystemTime(new Date(PERSISTENCE));
        const tags = record.tags;
        const now = new Date().toISOString();
        const stored = { ...record, content, tags, id: "note-1", createdAt: now, updatedAt: now };
        saved.push(stored);
        return stored;
      }
    }
  });
  await runtime.run({
    id: "concierge", name: "Concierge", instructions: "Save facts.", model: provider.id, tools: [tool.name],
    memory: { enabled: true, scopes: ["user"], writeUserMessages: false, writeAssistantMessages: false, sourceTimestamps: true },
    sandbox: { mode: "none" }
  }, { input: "Remember this.", sessionId: "receiver-fixture", userId: "ada" });
  if (field === "memoizedTags") {
    expect(receivers).toHaveLength(1); // The spread reads the cached data property, not the retired getter.
    expect(saved[0]?.tags).toBe(note.tags);
  }
  const expectedTags = { content: ["note"], tags: ["private tag"], memoizedTags: ["cached tag"] };
  expect(saved).toMatchObject([{ content: "I prefer aisle seats.", tags: expectedTags[field], createdAt: PERSISTENCE, metadata: { source: { timestamp: EXECUTION } } }]);
  expect(receivers.length).toBeGreaterThan(0);
  for (const receiver of receivers) expect(receiver).toBe(note);
}

const screeningModes = [
  { screening: "enabled", memoryWriteGate: true },
  { screening: "disabled", memoryWriteGate: false }
];
it.each(screeningModes)("REMEMBER-RECEIVER: private content persists with screening $screening", async ({ memoryWriteGate }) => {
  await captureReceiver(memoryWriteGate, "content");
});
it.each(screeningModes)("REMEMBER-RECEIVER-OTHER-FIELDS: private tags persist with screening $screening", async ({ memoryWriteGate }) => {
  await captureReceiver(memoryWriteGate, "tags");
});

it("REMEMBER-FORWARD-STALE-GETTER: a store can read then spread self-memoizing own tags", async () => {
  await captureReceiver(false, "memoizedTags");
});

it("OFF_BYTE_IDENTICAL", async () => {
  // Pin persistence, trace, and clock reads to a71cc3b7, not merely to another OFF run.
  // W-ON-1: only an own data false is OFF now; omitted, inherited and accessor default ON (checked after the loop).
  for (const mode of ["false"] as const) {
    const { bytes, trace, calls } = await capture(mode, "file");
    const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
    expect({ stored: sha(bytes!), trace: sha(trace), calls }).toEqual({
      stored: "ec5582130b3a4f17cda9d0ecbd4e24ef227d1263f80c7aed4e1d66ad64dfa3d0",
    // ki6: one Date.now read fewer than the unmodified runtime (8): recall reads the run's one clock; stored and trace bytes are unchanged.
    // The first automatic sweep of a file store claims its interval under the file lock (the stamp lives in the store), which reads the clock twice more: 9.
      trace: "02a48bbbf1b564f4e003f03dd3bf0ab0b90c8c376444bc513cd5af6190350eaa", calls: 9
    });
  }
  // Positive control: this same persistence path honors an own data true.
  expect((await capture("true", "file")).records[0]?.metadata?.source).toEqual({ timestamp: EXECUTION });
  // W-ON-1: the default is ON, so omitted, inherited and accessor values match an explicit true byte for byte.
  const on = await capture("true", "file");
  for (const mode of ["omitted", "inherited", "accessor"] as const) {
    const actual = await capture(mode, "file");
    expect(actual.bytes, mode).toEqual(on.bytes);
    expect(actual.trace, mode).toBe(on.trace);
    expect(actual.calls, mode).toBe(on.calls);
  }
});
