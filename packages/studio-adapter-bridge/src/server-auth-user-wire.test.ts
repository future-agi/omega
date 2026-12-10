// `serverAuthUser` on the wire: the client sends it on a run, a replay and a state-edit continuation, and omits it when
// undefined. Fake transport only (no child): the Python half is sdks/python/omega_bridge/test_langgraph_auth_user.py.
import { expect, it } from "vitest";
import { BridgeClient, type BridgeFetch } from "./client.js";
import type { BridgeRunRequest } from "./protocol.js";

const USER = { identity: "user-1", permissions: ["assistants:read"], display: { name: "A", email: "a@example.test" } };
const final = () => new Response(`event: final\ndata: ${JSON.stringify({ output: {} })}\n\n`, { headers: { "content-type": "text/event-stream" } });

function recorder() {
  const bodies: Record<string, unknown>[] = [];
  const send: BridgeFetch = async (_url, init) => { bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>); return final(); };
  return { bodies, client: new BridgeClient({ port: 1, token: "t" }, send) };
}
const run = (extra: Partial<BridgeRunRequest> = {}): BridgeRunRequest => ({ runId: "r", entryId: "g", threadId: "t", input: {}, previous: null,
  history: [], resume: null, traceparent: "", contentLane: true, ...extra });
async function drain(stream: AsyncGenerator<unknown>) { for await (const _ of stream) { /* drain */ } }

it("sends serverAuthUser on a run, and omits it when undefined", async () => {
  const { bodies, client } = recorder();
  await drain(client.run(run({ serverAuthUser: USER }), undefined));
  await drain(client.run(run(), undefined));
  expect(bodies[0]).toHaveProperty("serverAuthUser", USER);
  expect(bodies[1]).not.toHaveProperty("serverAuthUser");
});

it("sends serverAuthUser on a replay, and omits it when undefined", async () => {
  const { bodies, client } = recorder();
  const base = { entryId: "g", runId: "r", checkpointId: "c", traceparent: "", contentLane: true };
  await drain(client.replay("t", { ...base, serverAuthUser: USER } as never, undefined));
  await drain(client.replay("t", base, undefined));
  expect(bodies[0]).toHaveProperty("serverAuthUser", USER);
  expect(bodies[1]).not.toHaveProperty("serverAuthUser");
});

it("sends serverAuthUser on a state-edit continuation, and omits it when undefined", async () => {
  const { bodies, client } = recorder();
  const base = { entryId: "g", runId: "r", checkpointId: "c", values: {}, traceparent: "", contentLane: true };
  await drain(client.updateAndContinue("t", { ...base, serverAuthUser: USER } as never, undefined));
  await drain(client.updateAndContinue("t", base, undefined));
  expect(bodies[0]).toHaveProperty("serverAuthUser", USER);
  expect(bodies[1]).not.toHaveProperty("serverAuthUser");
});
