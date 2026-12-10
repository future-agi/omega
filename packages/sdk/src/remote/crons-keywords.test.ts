// The keyword form of a cron create (`crons.create(assistantId, { schedule, ... })`, LangGraph's names): each call is
// checked against the requests it makes (the assistant lookup, then one create) and each refusal against the typed
// error it becomes. No server runs: a fake fetch records each request and answers it.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const KEYWORDS = "schedule, input, metadata, webhook, webhookContext, multitaskStrategy, durability, timezone, onRunCompleted, enabled, checkpointDuring, streamMode, streamSubgraphs, streamResumable, endTime, config, context, interruptBefore, interruptAfter";

interface Call { readonly path: string; readonly method: string; readonly body: unknown }

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const VIEW = { id: "cron_1", schedule: "@daily", timezone: "UTC", entry: "greet", threadId: null, paused: false };
const ASSISTANT = { id: "asst/1", entryId: "greet", name: "Greeter", versions: [], activeVersion: 1 };

function setup() {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const path = String(input).slice(BASE.length);
    const method = init?.method ?? "GET";
    calls.push({ path, method, body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined });
    if (method === "GET" && path.startsWith("/studio/v1/presets/")) return json(200, ASSISTANT);
    return json(201, VIEW);
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("crons.create with an assistant id", () => {
  it("reads the assistant's entry, then creates the cron with entry and preset", async () => {
    const { calls, client } = setup();
    expect(await client.crons.create("asst/1", { schedule: "@daily" })).toEqual(VIEW);
    expect(calls).toEqual([
      { path: "/studio/v1/presets/asst%2F1", method: "GET", body: undefined },
      { path: "/studio/v1/crons", method: "POST", body: { schedule: "@daily", input: null, entry: "greet", preset: { id: "asst/1" } } }
    ]);
  });

  it("maps every keyword it takes", async () => {
    const { calls, client } = setup();
    await client.crons.create("asst/1", {
      schedule: "0 9 * * *", input: { name: "Ada" }, metadata: { team: "a" }, webhook: "https://hooks.example/x",
      webhookContext: { k: 1 }, multitaskStrategy: "enqueue", durability: "exit", timezone: "Europe/Berlin", onRunCompleted: "delete"
    });
    expect(calls[1]).toEqual({ path: "/studio/v1/crons", method: "POST", body: {
      schedule: "0 9 * * *", input: { name: "Ada" }, metadata: { team: "a" }, webhook: "https://hooks.example/x",
      webhookContext: { k: 1 }, multitaskStrategy: "enqueue", durability: "exit", timezone: "Europe/Berlin",
      newThread: true, onRunCompleted: "delete", entry: "greet", preset: { id: "asst/1" }
    } });
  });

  it("keeps the body form unchanged", async () => {
    const { calls, client } = setup();
    await client.crons.create({ schedule: "@daily", input: "hi" });
    expect(calls).toEqual([{ path: "/studio/v1/crons", method: "POST", body: { schedule: "@daily", input: "hi" } }]);
  });

  it("takes endTime, config, context and the interrupt lists, in either spelling, and sends them as the server reads them", async () => {
    const { calls, client } = setup();
    await client.crons.create("asst/1", { schedule: "@daily", endTime: "2026-12-31T23:59:00Z", config: { configurable: { tone: "dry" } },
      context: { region: "eu" }, interruptBefore: ["a"], interruptAfter: ["b", "c"] });
    await client.crons.create("asst/1", { schedule: "@daily", end_time: "2026-12-31T23:59:00Z", interrupt_before: ["a"] } as never);
    await client.crons.create("asst/1", { schedule: "@daily", endTime: new Date("2026-12-31T23:59:00Z") });
    const posts = calls.filter(call => call.method === "POST").map(call => call.body);
    expect(posts[0]).toMatchObject({ endTime: "2026-12-31T23:59:00Z", config: { configurable: { tone: "dry" } }, context: { region: "eu" },
      breakpoints: { before: ["a"], after: ["b", "c"] } });
    expect(posts[1]).toMatchObject({ endTime: "2026-12-31T23:59:00Z", breakpoints: { before: ["a"] } });
    expect(Object.hasOwn(posts[1] as object, "end_time")).toBe(false);
    expect(posts[2]).toMatchObject({ endTime: "2026-12-31T23:59:00.000Z" });
  });

  it.each([
    ["endTime", true], ["endTime", ""], ["endTime", new Date("nope")], ["config", true], ["config", { recursion_limit: 3 }], ["config", { configurable: 1 }],
    ["context", "eu"], ["context", [1]], ["interruptBefore", "a"], ["interruptBefore", [""]], ["interruptAfter", [1]], ["interrupt_before", "*"]
  ])("refuses %s given %j, naming it, before any request", async (name, value) => {
    const { calls, client } = setup();
    const error = await refusal(client.crons.create("asst/1", { schedule: "@daily", [name]: value } as never));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain(name);
    expect(calls).toEqual([]);
  });

  it("refuses one name in both spellings", async () => {
    const { calls, client } = setup();
    const error = await refusal(client.crons.create("asst/1", { schedule: "@daily", endTime: "2026-12-31T00:00:00Z", end_time: "2026-12-31T00:00:00Z" } as never));
    expect(error.message).toContain("endTime");
    expect(calls).toEqual([]);
  });

  it("refuses an unknown keyword, a missing schedule and an empty assistant id before any request", async () => {
    const { calls, client } = setup();
    expect((await refusal(client.crons.create("asst/1", { schedule: "@daily", bogus: 1 } as never))).message)
      .toBe(`A cron takes no bogus; it takes ${KEYWORDS}.`);
    expect((await refusal(client.crons.create("asst/1", {} as never))).code).toBe("invalid_request");
    expect((await refusal(client.crons.create("", { schedule: "@daily" }))).code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });
});

describe("crons.create keywords are read from the object itself", () => {
  const pollute = async (values: Record<string, unknown>, run: () => Promise<void>): Promise<void> => {
    for (const [key, value] of Object.entries(values)) Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
    try { await run(); } finally { for (const key of Object.keys(values)) delete (Object.prototype as Record<string, unknown>)[key]; }
  };

  it("does not take a schedule from the prototype", async () => {
    const { calls, client } = setup();
    await pollute({ schedule: "@daily" }, async () => {
      expect((await refusal(client.crons.create("asst/1", {} as never))).code).toBe("invalid_request");
    });
    expect(calls).toEqual([]);
  });

  it("does not take input, onRunCompleted or other keywords from the prototype", async () => {
    const { calls, client } = setup();
    await pollute({ input: "inherited", onRunCompleted: "delete", metadata: { inherited: true } }, async () => {
      await client.crons.create("asst/1", { schedule: "@daily" });
    });
    expect(calls[1]?.body).toEqual({ schedule: "@daily", input: null, entry: "greet", preset: { id: "asst/1" } });
  });
});

describe("crons.createForThread with an assistant id", () => {
  it("refuses onRunCompleted on a thread before any request", async () => {
    const { calls, client } = setup();
    const error = await refusal(client.crons.createForThread("thr/1", "asst/1", { schedule: "@daily", onRunCompleted: "keep" }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toBe("A cron on a thread takes no onRunCompleted; it starts a new thread for each firing, so use crons.create.");
    expect(calls).toEqual([]);
  });

  it("reads the assistant's entry, then creates the cron on the thread", async () => {
    const { calls, client } = setup();
    await client.crons.createForThread("thr/1", "asst/1", { schedule: "@hourly", input: { n: 1 }, metadata: { a: 1 }, multitaskStrategy: "reject" });
    expect(calls).toEqual([
      { path: "/studio/v1/presets/asst%2F1", method: "GET", body: undefined },
      { path: "/studio/v1/threads/thr%2F1/crons", method: "POST", body: {
        schedule: "@hourly", input: { n: 1 }, metadata: { a: 1 }, multitaskStrategy: "reject", entry: "greet", preset: { id: "asst/1" } } }
    ]);
  });

  it("keeps the body form unchanged and refuses names this server lacks", async () => {
    const { calls, client } = setup();
    await client.crons.createForThread("thr/1", { schedule: "@hourly", input: 1 });
    expect(calls).toEqual([{ path: "/studio/v1/threads/thr%2F1/crons", method: "POST", body: { schedule: "@hourly", input: 1 } }]);
    calls.length = 0;
    const error = await refusal(client.crons.createForThread("thr/1", "asst/1", { schedule: "@hourly", bogus: "x" } as never));
    expect(error.message).toContain("bogus");
    expect(calls).toEqual([]);
  });
});
