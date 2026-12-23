// The question and the answer of one turn go to the memory file in one write. The records, their order and what the run
// reports stay the same as with a store that writes each record by itself (the control: the same store, not marked).
// Synthetic data only.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/memory/stores";
import type { MemoryStore } from "@omega/memory";
import { afterAll, describe, expect, it, vi } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry } from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryPolicy } from "./types.js";

const SHARED = Symbol.for("omega.memory.sharedPuts");
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Turn {
  readonly together: boolean;
  readonly question: string;
  readonly answer: string;
  readonly memory?: Partial<MemoryPolicy>;
  /** The host's stream handler fails when the final answer is shown. */
  readonly notShown?: boolean;
  /** The store does not take a record with this text. */
  readonly refuse?: string;
}

async function turn(options: Turn) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-turn-one-write-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file);
  const writes = vi.spyOn(store as unknown as { flush(): Promise<void> }, "flush");
  const memory: MemoryStore = new Proxy(store, {
    get(target, key) {
      if (key === SHARED) return options.together;
      if (key === "put") {
        return (
          record: Parameters<MemoryStore["put"]>[0],
          rest: Parameters<MemoryStore["put"]>[1],
        ) =>
          options.refuse !== undefined && record.content.includes(options.refuse)
            ? Promise.reject(new Error("refused"))
            : target.put(record, rest);
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  const trace = new InMemoryTraceSink();
  const model = scriptedModel({ id: "scripted", stream: true, turns: [options.answer] });
  const agent: AgentSpec = {
    id: "assistant",
    name: "Assistant",
    instructions: "Answer.",
    model: "scripted",
    guardrails: [
      { id: "check", description: "Check output.", severity: "warn", builtin: "secrets" },
    ],
    memory: {
      enabled: true,
      scopes: ["session"],
      writeUserMessages: true,
      writeAssistantMessages: true,
      ...options.memory,
    } as MemoryPolicy,
  };
  const runtime = new OmegaRuntime({
    memory,
    trace,
    providers: new ProviderRegistry().register(model),
    contextCapture: "off",
    autoTracing: false,
  });
  const outcome = await runtime
    .run(
      agent,
      { input: options.question, sessionId: "s1" },
      {
        onModelStreamEvent: (event: { readonly kind: string }) => {
          if (options.notShown === true && event.kind === "model.stream.delta")
            throw new Error("not shown");
        },
      },
    )
    .then(
      (run) => ({ written: run.memoriesWritten.map((record) => record.content) }),
      (error: unknown) => ({ failed: (error as Error).message }),
    );
  const onDisk = await readFile(file, "utf8").then(
    () => new FileMemoryStore(file).list(),
    () => [],
  );
  return {
    writes: writes.mock.calls.length,
    outcome,
    records: onDisk.map(({ content, scope, tags, metadata }) => ({
      content,
      scope,
      tags,
      turnRole: metadata?.turnRole,
    })),
    failures: trace.events.filter((event) => event.kind === "memory.write.failed").length,
  };
}
/** The turn written both ways; only the number of writes may differ. */
async function bothWays(options: Omit<Turn, "together">) {
  const { writes: alone, ...control } = await turn({ ...options, together: false });
  const { writes, ...together } = await turn({ ...options, together: true });
  expect(together).toEqual(control);
  return { writes, alone, ...together };
}

describe("one write for the question and the answer of a turn", () => {
  it("both records are on disk after the turn, the question first", async () => {
    const result = await bothWays({
      question: "My bike is green.",
      answer: "Noted, a green bike.",
    });
    expect(result).toMatchObject({ writes: result.alone - 1, failures: 0 });
    expect(result.outcome).toEqual({ written: ["My bike is green.", "Noted, a green bike."] });
    expect(result.records.map((record) => record.content).sort()).toEqual(
      ["My bike is green.", "Noted, a green bike."].sort(),
    );
  });
  it("an answer that repeats the question is not stored a second time", async () => {
    const result = await bothWays({
      question: "The gate code is on the door.",
      answer: "The gate code is on the door.",
    });
    expect(result.records).toHaveLength(1);
  });
  it("a text with a credential is screened as before", async () => {
    await bothWays({
      question: "My key is sk-test-0000000000000000000000 today.",
      answer: "I will not repeat it.",
    });
  });
  it("the question is kept when the answer could not be shown", async () => {
    const result = await bothWays({
      question: "My bike is green.",
      answer: "Noted, a green bike.",
      notShown: true,
    });
    expect(result.outcome).toHaveProperty("failed");
    expect(result.records.map((record) => record.content)).toEqual(["My bike is green."]);
  });
  it.each([
    ["question", "My bike", "Noted, a green bike."],
    ["answer", "Noted", "My bike is green."],
  ])(
    "a %s the store does not take is reported, the other one is stored",
    async (_which, refuse, kept) => {
      const result = await bothWays({
        question: "My bike is green.",
        answer: "Noted, a green bike.",
        refuse,
      });
      expect(result.records.map((record) => record.content)).toEqual([kept]);
      expect(result.failures).toBe(1);
    },
  );
  it("only the question is stored when the policy keeps no answers", async () => {
    const result = await bothWays({
      question: "My bike is green.",
      answer: "Noted, a green bike.",
      memory: { writeAssistantMessages: false },
    });
    expect(result.records.map((record) => record.content)).toEqual(["My bike is green."]);
  });
  it("only a store that shares its writes is marked", () => {
    const marked = (store: MemoryStore): unknown =>
      (store as unknown as Record<symbol, unknown>)[SHARED];
    expect(marked(new FileMemoryStore(path.join(tmpdir(), "never-written.json")))).toBe(true);
    expect(marked(new InMemoryMemoryStore())).toBeUndefined();
  });
});
