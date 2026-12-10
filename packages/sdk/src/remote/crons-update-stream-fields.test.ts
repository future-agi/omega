// Cron keywords and updates: `undefined` is an absent value everywhere (as for `durability`, Python's None and
// LangGraph's JS client), `crons.update` takes the stream fields the server's PATCH takes, and `durability: null` beside
// `checkpointDuring` is absent. A fake fetch records each request; every refusal happens before any request.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteCronKeywords, RemoteCronUpdate } from "./types.js";

const BASE = "https://agent.example/team";
interface Call { readonly path: string; readonly method: string; readonly body: unknown }
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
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
  return { calls, client: connect(BASE, { token: "test-token", fetch }) };
}
const update = (client: ReturnType<typeof setup>["client"], patch: unknown) => client.crons.update("cron_1", patch as unknown as RemoteCronUpdate);
async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe.each([false, true])("crons.create keywords, undefined is absent (on a thread: %s)", (thread) => {
  const create = (client: ReturnType<typeof setup>["client"], keywords: unknown) => thread
    ? client.crons.createForThread("thr/1", "asst/1", keywords as RemoteCronKeywords)
    : client.crons.create("asst/1", keywords as RemoteCronKeywords);

  it.each(["enabled", "checkpointDuring", "checkpoint_during", "streamSubgraphs", "stream_subgraphs", "streamResumable", "stream_resumable", "streamMode", "stream_mode"])(
    "takes %s: undefined as if it were not given", async (name) => {
      const { calls, client } = setup();
      await create(client, { schedule: "@daily", [name]: undefined });
      expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);
      expect(calls[1]!.body).toEqual({ schedule: "@daily", input: null, entry: "greet", preset: { id: "asst/1" } });
    });

  it("takes checkpointDuring beside durability: null, as Python's None", async () => {
    const { calls, client } = setup();
    await create(client, { schedule: "@daily", checkpointDuring: true, durability: null });
    // checkpointDuring: true maps to durability "async" now that the server accepts "async" directly.
    expect(calls[1]!.body).toMatchObject({ durability: "async" });
  });

  it("still refuses a value that is not a boolean", async () => {
    const { calls, client } = setup();
    expect((await refusal(create(client, { schedule: "@daily", enabled: null }))).message).toContain("enabled");
    expect(calls).toEqual([]);
  });
});

describe("crons.update takes the stream fields the server's PATCH takes", () => {
  it("sends streamMode as a list, streamSubgraphs and streamResumable as given", async () => {
    const { calls, client } = setup();
    await update(client, { streamMode: "values" });
    await update(client, { streamMode: ["values", "updates"], streamSubgraphs: false, streamResumable: true, schedule: "@hourly" });
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["PATCH", "/studio/v1/crons/cron_1", { streamMode: ["values"] }],
      ["PATCH", "/studio/v1/crons/cron_1", { streamMode: ["values", "updates"], streamSubgraphs: false, streamResumable: true, schedule: "@hourly" }]
    ]);
  });

  it.each([
    ["streamMode", 5], ["streamMode", []], ["streamMode", [1]], ["streamMode", null], ["streamSubgraphs", "no"], ["streamSubgraphs", null], ["streamResumable", 1]
  ])("refuses %s = %j by name before any request", async (name, value) => {
    const { calls, client } = setup();
    const error = await refusal(update(client, { [name]: value }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain(name);
    expect(calls).toEqual([]);
  });

  it("names the stream fields among the fields an update takes", async () => {
    const { client } = setup();
    const message = (await refusal(update(client, { entry: "other" }))).message;
    for (const name of ["streamMode", "streamSubgraphs", "streamResumable"]) expect(message).toContain(name);
  });
});

describe("crons.update, undefined is absent", () => {
  it.each(["paused", "enabled", "schedule", "timezone", "input", "metadata", "streamMode", "streamSubgraphs", "streamResumable"])(
    "takes %s: undefined beside a field that is given", async (name) => {
      const { calls, client } = setup();
      const given = name === "schedule" ? { timezone: "UTC" } : { schedule: "@hourly" };
      await update(client, { ...given, [name]: undefined });
      expect(calls[0]!.body).toEqual(given);
    });

  it("takes enabled: undefined beside paused: true", async () => {
    const { calls, client } = setup();
    await update(client, { enabled: undefined, paused: true });
    expect(calls[0]!.body).toEqual({ paused: true });
  });

  it("refuses an update whose fields are all undefined, before any request", async () => {
    const { calls, client } = setup();
    expect((await refusal(update(client, { enabled: undefined }))).message).toMatch(/at least one/);
    expect(calls).toEqual([]);
  });
});
