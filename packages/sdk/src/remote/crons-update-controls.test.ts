// crons.update takes LangGraph's end_time, config, context and interrupt lists: the end time moves or clears (null), the
// others replace the saved ones. Each call is checked against the one request it makes; no server runs.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const VIEW = { id: "cron_1", schedule: "@daily", timezone: "UTC", entry: "greet", threadId: null, paused: false };

function setup() {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push({ path: String(input).slice(BASE.length), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined });
    return new Response(JSON.stringify(VIEW), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, client: connect(BASE, { token: "t", fetch }) };
}
async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("crons.update controls", () => {
  it("sends endTime as an ISO string, null to clear it, and the others as the run request names them", async () => {
    const { calls, client } = setup();
    await client.crons.update("cron_1", { endTime: "2026-12-31T23:59:00Z" });
    await client.crons.update("cron_1", { endTime: new Date("2026-12-31T23:59:00Z") });
    await client.crons.update("cron_1", { endTime: null });
    await client.crons.update("cron_1", { config: { configurable: { a: 1 } }, context: { r: "eu" }, interruptBefore: ["x"], interruptAfter: ["y"] });
    expect(calls.map(call => call.body)).toEqual([
      { endTime: "2026-12-31T23:59:00Z" }, { endTime: "2026-12-31T23:59:00.000Z" }, { endTime: null },
      { config: { configurable: { a: 1 } }, context: { r: "eu" }, breakpoints: { before: ["x"], after: ["y"] } }
    ]);
    expect(calls.every(call => call.method === "PATCH" && call.path === "/studio/v1/crons/cron_1")).toBe(true);
  });

  it("sends webhook (null clears it), durability, multitaskStrategy and onRunCompleted", async () => {
    const { calls, client } = setup();
    await client.crons.update("cron_1", { webhook: "https://hooks.example/x", durability: "exit", multitaskStrategy: "enqueue", onRunCompleted: "delete" });
    await client.crons.update("cron_1", { webhook: null });
    expect(calls.map(call => call.body)).toEqual([
      { webhook: "https://hooks.example/x", durability: "exit", multitaskStrategy: "enqueue", onRunCompleted: "delete" }, { webhook: null }
    ]);
  });

  it.each([
    ["webhook", 5], ["webhook", ""], ["durability", "async"], ["multitaskStrategy", 3], ["onRunCompleted", "archive"],
    ["endTime", 5], ["endTime", ""], ["config", { x: 1 }], ["config", []], ["context", "eu"], ["interruptBefore", "a"], ["interruptAfter", [2]]
  ])("refuses %s given %j before any request", async (name, value) => {
    const { calls, client } = setup();
    const error = await refusal(client.crons.update("cron_1", { [name]: value } as never));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain(name);
    expect(calls).toEqual([]);
  });

  it("still refuses a key it does not take, naming the keys it does", async () => {
    const { calls, client } = setup();
    const error = await refusal(client.crons.update("cron_1", { bogus: 1 } as never));
    expect(error.message).toContain("endTime");
    expect(calls).toEqual([]);
  });
});
