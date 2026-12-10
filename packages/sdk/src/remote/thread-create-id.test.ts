import { expect, it } from "vitest";
import { connect } from "./index.js";
function fixture(status = 201) {
  const calls: RequestInit[] = [];
  const client = connect("https://agent.example", { token: "synthetic-token", fetch: async (_url, init) => {
    calls.push(init!);
    return new Response(JSON.stringify({ id: "chosen" }), { status, headers: { "content-type": "application/json" } });
  } });
  return { client, calls };
}
it.each([200, 201])("passes caller id and conflict policy through and returns HTTP %i", async (status) => {
  const { client, calls } = fixture(status);
  const body = { threadId: "chosen", ifExists: "do_nothing" as const, name: "kept", metadata: { x: 1 } };
  expect(await client.threads.create(body, { idempotencyKey: "chosen-key" })).toEqual({ id: "chosen" });
  expect(JSON.parse(String(calls[0]!.body))).toEqual(body);
  expect(new Headers(calls[0]!.headers).get("idempotency-key")).toBe("chosen-key");
});
it.each([
  { threadId: "chosen", ifExists: "ignore" }, { ifExists: "raise" }, { threadId: null },
  { threadId: "" }, { threadId: "-bad" }, { threadId: ".bad" }, { threadId: "a/b" },
  { threadId: "a\n" }, { threadId: "a".repeat(129) }, { threadId: 4 }, { threadId: "ok", ifExists: null }
])("refuses malformed create options before dispatch: %j", async (body) => {
  const { client, calls } = fixture();
  await expect(async () => client.threads.create(body as never)).rejects.toThrow();
  expect(calls).toEqual([]);
});
it("ignores inherited create options rather than validating or sending them", async () => {
  const { client, calls } = fixture();
  await client.threads.create(Object.create({ threadId: "bad/id", ifExists: "ignore" }));
  expect(JSON.parse(String(calls[0]!.body))).toEqual({});
});
