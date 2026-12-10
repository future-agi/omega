// crons.search's assistantId filter and select, and crons.count's assistantId: what each sends, what each refuses, and
// that a select still lets threadId: null match crons on no thread. No server runs: a fake fetch records and answers.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";

function setup(answers: unknown[] = []) {
  const bodies: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push({ path: String(input).slice(BASE.length), body });
    const next = answers.length > 0 ? answers.shift() : { crons: [], total: 0, count: 0 };
    return new Response(JSON.stringify(next), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { bodies, client: connect(BASE, { token: "t", fetch }) };
}
async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("crons.search and crons.count by assistant", () => {
  it("send assistantId as the server's assistantId filter", async () => {
    const { bodies, client } = setup();
    await client.crons.search({ assistantId: "asst-1" });
    await client.crons.count({ assistantId: "asst-1" });
    expect(bodies).toEqual([
      { path: "/studio/v1/crons/search", body: { assistantId: "asst-1", limit: 10, offset: 0 } },
      { path: "/studio/v1/crons/count", body: { assistantId: "asst-1" } }
    ]);
  });
  it.each(["", 3, null])("refuse assistantId %j before any request", async (bad) => {
    const { bodies, client } = setup();
    expect((await refusal(client.crons.search({ assistantId: bad } as never))).message).toContain("assistantId");
    expect((await refusal(client.crons.count({ assistantId: bad } as never))).message).toContain("assistantId");
    expect(bodies).toEqual([]);
  });
});

describe("crons.search select", () => {
  it("sends the wire names of the fields chosen, once each, in either spelling", async () => {
    const { bodies, client } = setup([{ crons: [{ id: "c1", schedule: "@daily", metadata: { a: 1 }, updatedAt: "t" }], total: 1 }]);
    const found = await client.crons.search({ select: ["cron_id", "schedule", "metadata", "updated_at", "updatedAt", "next_run_date"] });
    expect(bodies[0]!.body.select).toEqual(["id", "schedule", "metadata", "updatedAt", "nextRunAt"]);
    expect(found).toEqual([{ id: "c1", schedule: "@daily", metadata: { a: 1 }, updatedAt: "t" }]);
  });
  it.each([[[]], ["schedule"], [["payload"]], [["user_id"]], [["assistant_id"]], [["now"]], [[3]], [["schedule", ""]]])("refuses select %j before any request", async (bad) => {
    const { bodies, client } = setup();
    const error = await refusal(client.crons.search({ select: bad } as never));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("select");
    expect(bodies).toEqual([]);
  });
  it("names payload as not shown", async () => {
    const { client } = setup();
    expect((await refusal(client.crons.search({ select: ["payload"] } as never))).message).toContain("payload");
  });
  it("asks for threadId when matching crons on no thread, and drops it again when it was not selected", async () => {
    const { bodies, client } = setup([{ crons: [{ id: "a", threadId: null, schedule: "x" }, { id: "b", threadId: "t1", schedule: "y" }], total: 2 }]);
    const found = await client.crons.search({ threadId: null, select: ["schedule"] });
    expect(bodies[0]!.body.select).toEqual(["schedule", "threadId"]);
    expect(found).toEqual([{ id: "a", schedule: "x" }]);
  });
  it("keeps threadId when it was selected", async () => {
    const { client } = setup([{ crons: [{ id: "a", threadId: null }], total: 1 }]);
    expect(await client.crons.search({ threadId: null, select: ["thread_id"] })).toEqual([{ id: "a", threadId: null }]);
  });
  it("count takes no select", async () => {
    const { bodies, client } = setup();
    expect((await refusal(client.crons.count({ select: ["schedule"] } as never))).message).toContain("takes only");
    expect(bodies).toEqual([]);
  });
});
