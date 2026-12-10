// The keyword form of a cron create and update takes LangGraph's `enabled`, `checkpointDuring`, `streamMode`,
// `streamSubgraphs` and `streamResumable` (and the snake_case names of the last four). Each is checked against the wire
// body it makes (the assistant lookup, then one create or one PATCH) and each refusal against the typed error it becomes,
// before any request. No server runs: a fake fetch records each request and answers it.
//
// Wire decisions these tests hold:
//   enabled: false -> `paused: true`, enabled: true -> `paused: false`, omitted -> no `paused` (create and update).
//   checkpointDuring -> `durability`. LangGraph's client sends checkpoint_during as given (langgraph-sdk 0.4.14,
//     _sync/cron.py:150, deprecated there in favour of durability, one of "sync", "async" or "exit" in schema.py:108).
//     The server accepts "async" (background checkpoints on LangGraph bridge entries, "sync" elsewhere), so true
//     (checkpoints saved during the run) is sent as "async", matching LangGraph's mapping, and false as "exit".
//   streamMode -> `streamMode`, always a list (a string becomes a one-item list); streamSubgraphs -> `streamSubgraphs`;
//     streamResumable -> `streamResumable`.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteCronCreate, RemoteCronKeywords, RemoteCronUpdate } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const CHECKPOINT_TRUE = "async";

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
    return json(method === "PATCH" ? 200 : 201, VIEW);
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

/** The create body of the one POST a keyword create makes after the assistant lookup. */
async function created(keywords: Record<string, unknown>, thread = false): Promise<Record<string, unknown>> {
  const { calls, client } = setup();
  if (thread) await client.crons.createForThread("thr/1", "asst/1", { schedule: "@daily", ...keywords } as unknown as RemoteCronKeywords);
  else await client.crons.create("asst/1", { schedule: "@daily", ...keywords } as unknown as RemoteCronKeywords);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.method).toBe("POST");
  expect(calls[1]!.path).toBe(thread ? "/studio/v1/threads/thr%2F1/crons" : "/studio/v1/crons");
  return calls[1]!.body as Record<string, unknown>;
}

describe.each([["crons.create", false], ["crons.createForThread", true]])("%s: the keywords this server now takes", (_name, thread) => {
  it("sends enabled: false as paused: true and enabled: true as paused: false", async () => {
    expect(await created({ enabled: false }, thread)).toEqual({
      schedule: "@daily", input: null, paused: true, entry: "greet", preset: { id: "asst/1" }
    });
    expect(await created({ enabled: true }, thread)).toEqual({
      schedule: "@daily", input: null, paused: false, entry: "greet", preset: { id: "asst/1" }
    });
    expect(await created({}, thread)).not.toHaveProperty("paused");
  });

  it("sends checkpointDuring as durability (and its snake_case name the same)", async () => {
    expect(await created({ checkpointDuring: true }, thread)).toMatchObject({ durability: CHECKPOINT_TRUE });
    expect(await created({ checkpointDuring: false }, thread)).toMatchObject({ durability: "exit" });
    expect(await created({ checkpoint_during: true }, thread)).toMatchObject({ durability: CHECKPOINT_TRUE });
    expect(await created({ checkpoint_during: false }, thread)).toMatchObject({ durability: "exit" });
    expect(await created({ checkpointDuring: true }, thread)).not.toHaveProperty("checkpointDuring");
  });

  it("reads an undefined durability as absent beside checkpointDuring, as the Python client does", async () => {
    expect(await created({ durability: undefined, checkpointDuring: true }, thread)).toMatchObject({ durability: CHECKPOINT_TRUE });
    expect(await created({ durability: undefined, checkpoint_during: false }, thread)).toMatchObject({ durability: "exit" });
  });

  it("accepts durability together with a checkpointDuring that agrees with it", async () => {
    expect(await created({ durability: "exit", checkpointDuring: false }, thread)).toMatchObject({ durability: "exit" });
    expect(await created({ durability: CHECKPOINT_TRUE, checkpointDuring: true }, thread)).toMatchObject({ durability: CHECKPOINT_TRUE });
  });

  it.each([
    ["exit", true], ["sync", true], ["sync", false], ["async", false]
  ])("refuses durability %s with checkpointDuring %s before any request", async (durability, checkpointDuring) => {
    const { calls, client } = setup();
    const call = thread
      ? client.crons.createForThread("thr/1", "asst/1", { schedule: "@daily", durability, checkpointDuring } as unknown as RemoteCronKeywords)
      : client.crons.create("asst/1", { schedule: "@daily", durability, checkpointDuring } as unknown as RemoteCronKeywords);
    const error = await refusal(call);
    expect(error.code).toBe("invalid_request");
    expect(error.message).toMatch(/durability/);
    expect(error.message).toMatch(/checkpointDuring/);
    expect(error.message).not.toMatch(/takes no/);
    expect(calls).toEqual([]);
  });

  it("sends streamMode as a list, a string as a one-item list", async () => {
    expect(await created({ streamMode: "values" }, thread)).toMatchObject({ streamMode: ["values"] });
    expect(await created({ streamMode: ["values", "updates"] }, thread)).toMatchObject({ streamMode: ["values", "updates"] });
    expect(await created({ stream_mode: "messages" }, thread)).toMatchObject({ streamMode: ["messages"] });
    expect(await created({ stream_mode: ["custom"] }, thread)).toMatchObject({ streamMode: ["custom"] });
  });

  it("sends streamSubgraphs and streamResumable under their camelCase names, from either spelling", async () => {
    expect(await created({ streamSubgraphs: false, streamResumable: true }, thread)).toMatchObject({ streamSubgraphs: false, streamResumable: true });
    expect(await created({ stream_subgraphs: true, stream_resumable: false }, thread)).toMatchObject({ streamSubgraphs: true, streamResumable: false });
    const body = await created({ stream_subgraphs: true, stream_resumable: false, stream_mode: "values" }, thread);
    for (const name of ["stream_subgraphs", "stream_resumable", "stream_mode"]) expect(body).not.toHaveProperty(name);
  });

  it("sends every new keyword together with the old ones in one create", async () => {
    expect(await created({
      input: { name: "Ada" }, metadata: { team: "a" }, multitaskStrategy: "enqueue", timezone: "Europe/Berlin",
      enabled: false, checkpointDuring: false, streamMode: ["values"], streamSubgraphs: false, streamResumable: true
    }, thread)).toEqual({
      schedule: "@daily", input: { name: "Ada" }, metadata: { team: "a" }, multitaskStrategy: "enqueue", timezone: "Europe/Berlin",
      paused: true, durability: "exit", streamMode: ["values"], streamSubgraphs: false, streamResumable: true,
      entry: "greet", preset: { id: "asst/1" }
    });
  });

  it.each([
    ["enabled", "yes"], ["enabled", 1], ["enabled", null],
    ["checkpointDuring", "yes"], ["checkpointDuring", 0], ["checkpoint_during", null],
    ["streamSubgraphs", "no"], ["stream_subgraphs", 1], ["streamResumable", null], ["stream_resumable", "true"],
    ["streamMode", 5], ["streamMode", []], ["streamMode", [1]], ["streamMode", ["values", null]], ["stream_mode", {}], ["streamMode", null]
  ])("refuses %s = %j by name before any request", async (name, value) => {
    const { calls, client } = setup();
    const keywords = { schedule: "@daily", [name]: value } as unknown as RemoteCronKeywords;
    const error = await refusal(thread ? client.crons.createForThread("thr/1", "asst/1", keywords) : client.crons.create("asst/1", keywords));
    expect(error.code).toBe("invalid_request");
    // The value is wrong for a keyword this server takes: the refusal is not the "takes no" sentence of a lacking keyword.
    expect(error.message).toContain(name);
    expect(error.message).not.toMatch(/takes no/);
    expect(calls).toEqual([]);
  });

  it.each([
    ["checkpointDuring", "checkpoint_during", true], ["streamMode", "stream_mode", "values"],
    ["streamSubgraphs", "stream_subgraphs", true], ["streamResumable", "stream_resumable", true]
  ])("refuses %s together with %s before any request", async (camel, snake, value) => {
    const { calls, client } = setup();
    const keywords = { schedule: "@daily", [camel]: value, [snake]: value } as unknown as RemoteCronKeywords;
    const error = await refusal(thread ? client.crons.createForThread("thr/1", "asst/1", keywords) : client.crons.create("asst/1", keywords));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain(camel);
    expect(error.message).toContain(snake);
    expect(calls).toEqual([]);
  });

  it("refuses enabled together with paused, naming both, before any request", async () => {
    for (const keywords of [{ enabled: false, paused: true }, { enabled: true, paused: true }, { enabled: false, paused: false }]) {
      const { calls, client } = setup();
      const all = { schedule: "@daily", ...keywords } as unknown as RemoteCronKeywords;
      const error = await refusal(thread ? client.crons.createForThread("thr/1", "asst/1", all) : client.crons.create("asst/1", all));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("enabled");
      expect(error.message).toContain("paused");
      expect(calls).toEqual([]);
    }
  });

  it("names the keyword it refuses when one of the new LangGraph keywords has a value it cannot send", async () => {
    for (const name of ["config", "context", "interruptBefore", "interruptAfter", "endTime"]) {
      const { calls, client } = setup();
      const keywords = { schedule: "@daily", enabled: false, [name]: true } as unknown as RemoteCronKeywords;
      const error = await refusal(thread ? client.crons.createForThread("thr/1", "asst/1", keywords) : client.crons.create("asst/1", keywords));
      expect(error.message).toContain(name);
      expect(calls).toEqual([]);
    }
  });

  it("reads the new keywords from the object itself, not its prototype", async () => {
    const inherited = { enabled: false, checkpointDuring: true, streamMode: "values", streamSubgraphs: true, streamResumable: true };
    for (const [key, value] of Object.entries(inherited)) Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
    try {
      const body = await created({}, thread);
      for (const name of ["paused", "durability", "streamMode", "streamSubgraphs", "streamResumable"]) expect(Object.hasOwn(body, name), name).toBe(false);
    } finally {
      for (const key of Object.keys(inherited)) delete (Object.prototype as Record<string, unknown>)[key];
    }
  });
});

describe("the body form passes paused and the stream fields through unchanged", () => {
  it("crons.create and crons.createForThread send the body as given", async () => {
    const { calls, client } = setup();
    const body = { schedule: "@daily", input: "hi", paused: true, streamMode: ["values"], streamSubgraphs: false, streamResumable: true };
    await client.crons.create(body as unknown as RemoteCronCreate);
    await client.crons.createForThread("thr/1", body as unknown as RemoteCronCreate);
    expect(calls).toEqual([
      { path: "/studio/v1/crons", method: "POST", body },
      { path: "/studio/v1/threads/thr%2F1/crons", method: "POST", body }
    ]);
  });
});

describe("crons.update: enabled", () => {
  const update = (client: ReturnType<typeof setup>["client"], patch: unknown) => client.crons.update("cron_1", patch as unknown as RemoteCronUpdate);

  it("sends enabled: false as paused: true and enabled: true as paused: false", async () => {
    const { calls, client } = setup();
    expect(await update(client, { enabled: false })).toEqual(VIEW);
    await update(client, { enabled: true });
    expect(calls).toEqual([
      { path: "/studio/v1/crons/cron_1", method: "PATCH", body: { paused: true } },
      { path: "/studio/v1/crons/cron_1", method: "PATCH", body: { paused: false } }
    ]);
  });

  it("sends enabled beside the other fields it takes", async () => {
    const { calls, client } = setup();
    await update(client, { enabled: true, schedule: "@hourly", metadata: { a: 1 } });
    expect(calls).toEqual([{ path: "/studio/v1/crons/cron_1", method: "PATCH", body: { paused: false, schedule: "@hourly", metadata: { a: 1 } } }]);
  });

  it("still takes paused alone", async () => {
    const { calls, client } = setup();
    await update(client, { paused: true });
    expect(calls).toEqual([{ path: "/studio/v1/crons/cron_1", method: "PATCH", body: { paused: true } }]);
  });

  it.each([["yes"], [1], [null], [{}]])("refuses enabled = %j before any request", async (enabled) => {
    const { calls, client } = setup();
    const error = await refusal(update(client, { enabled }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("enabled");
    expect(calls).toEqual([]);
  });

  it("refuses enabled together with paused, naming both, before any request", async () => {
    const { calls, client } = setup();
    const error = await refusal(update(client, { enabled: true, paused: false }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("enabled");
    expect(error.message).toContain("paused");
    expect(calls).toEqual([]);
  });

  it("names enabled among the fields an update takes", async () => {
    const { client } = setup();
    expect((await refusal(update(client, { entry: "other" }))).message).toContain("enabled");
  });
});
