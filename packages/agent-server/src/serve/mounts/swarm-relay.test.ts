import type { JsonObject } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { startLoopbackSwarmHub, type LoopbackSwarmHub } from "../swarm-loopback.js";

const OPERATOR = "serve-token-for-tests";
const TOKEN = "swarm-token-for-tests";
const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

async function open() {
  const local = await startLoopbackSwarmHub({ operatorToken: OPERATOR });
  closing.push(() => local.close());
  for (const swarmId of ["alpha", "beta"]) {
    local.hub.createSwarm(swarmId, swarmId === "alpha" ? TOKEN : `${TOKEN}-beta`);
    local.hub.enqueue({ swarmId, nodeId: "n", subtaskId: "m", kind: "work", payload: {} });
  }
  const { leaseId, fence } = (await local.hub.lease({
    swarmId: "alpha",
    workerId: "w",
    waitMs: 0,
  }))!;
  const send = async (path: string, token: string, body?: JsonObject, signal?: AbortSignal) => {
    const response = await fetch(`${local.url}/swarm/v1${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    return { status: response.status, body: (await response.json()) as JsonObject };
  };
  const ask = { swarmId: "alpha", workerId: "w", leaseId, fence, waitMs: 0 };
  const question = { relayId: "r1", kind: "ask", memberId: "cy", question: "Which codeword?" };
  return { local, send, ask: { ...ask, ...question } };
}
const RELAYS = "/swarms/alpha/relays";

it("carries a member's question to the planner and the answer back", async () => {
  const { send, ask } = await open();
  expect(await send("/relay", TOKEN, { ...ask, taskId: "somebody/else" })).toEqual({
    status: 200,
    body: { answer: null },
  });
  const listed = await send(RELAYS, OPERATOR);
  expect(listed.body).toEqual({
    relays: [
      {
        relayId: "r1",
        kind: "ask",
        memberId: "cy",
        question: "Which codeword?",
        taskId: "alpha/n/m",
      },
    ],
  });
  const waiting = send("/relay", TOKEN, { ...ask, waitMs: 20_000 });
  const answer = { ok: true, memberId: "cy", reply: "PELICAN" };
  const taken = { taskId: "alpha/n/m", relayId: "r1", answer };
  expect((await send(RELAYS, OPERATOR, taken)).body).toEqual({ taken: true });
  expect((await waiting).body).toEqual({ answer });
  expect((await send(RELAYS, OPERATOR)).body).toEqual({ relays: [] });
  expect((await send(RELAYS, OPERATOR, taken)).body).toEqual({ taken: false });
});

it("takes a question only with the member's live lease, and the lists only with the serve credential", async () => {
  const { local, send, ask } = await open();
  expect((await send("/relay", "not-the-token", ask)).status).toBe(401);
  expect((await send("/relay", `${TOKEN}-beta`, ask)).status).toBe(401);
  expect((await send("/relay", `${TOKEN}-beta`, { ...ask, swarmId: "beta" })).status).toBe(404);
  expect((await send("/relay", TOKEN, { ...ask, fence: 99 })).status).toBe(404);
  expect((await send("/relay", TOKEN, { ...ask, question: "" })).status).toBe(400);
  expect((await send(RELAYS, TOKEN)).status).toBe(401);
  expect((await send(RELAYS, TOKEN, { taskId: "t", relayId: "r" })).status).toBe(401);
  expect((await send(RELAYS, OPERATOR, { taskId: "t", relayId: "r", answer: {} })).status).toBe(
    400,
  );
  expect((await send(RELAYS, OPERATOR)).body).toEqual({ relays: [] });

  local.hub.complete({ swarmId: "alpha", leaseId: ask.leaseId, fence: ask.fence });
  expect((await send("/relay", TOKEN, ask)).status).toBe(404);
});

it("runs a finished member again only when its work is another", async () => {
  const { local, ask } = await open();
  local.hub.complete({ swarmId: "alpha", leaseId: ask.leaseId, fence: ask.fence });
  const queue = (subtaskId: string, work: string) =>
    local.hub.enqueue({
      swarmId: "beta",
      nodeId: "n",
      subtaskId,
      kind: "work",
      payload: { work },
      work,
    });
  queue("p", "paris");
  const held = (await local.hub.lease({ swarmId: "beta", workerId: "w", waitMs: 0 }))!;
  expect(held.item.subtaskId).toBe("m");
  const next = (await local.hub.lease({ swarmId: "beta", workerId: "w", waitMs: 0 }))!;
  const done = { swarmId: "beta", leaseId: next.leaseId, fence: next.fence };
  local.hub.complete({ ...done, result: { artifact: "PARIS" } });
  expect(queue("p", "paris")).toMatchObject({ deduped: true, item: { state: "done" } });
  expect(queue("p", "london")).toMatchObject({ deduped: false, item: { state: "queued" } });
  expect(queue("p", "rome")).toMatchObject({
    item: { state: "queued", payload: { work: "rome" } },
  });
  expect(local.hub.demand("beta")).toMatchObject([{ queued: 1, leased: 1 }]);
});

it("reads a lease without renewing it", async () => {
  const { local, ask } = await open();
  const held = local.hub.readLease("alpha", ask.leaseId);
  expect(held).toMatchObject({ taskId: "alpha/n/m", workerId: "w", fence: ask.fence });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(local.hub.readLease("alpha", ask.leaseId)).toEqual(held);
  expect(local.hub.readLease("beta", ask.leaseId)).toBeUndefined();
  expect(local.hub.readLease("alpha", "no-such-lease")).toBeUndefined();
});

it("runs other work of a member that finished in this very millisecond", async () => {
  const now = Date.now();
  const local: LoopbackSwarmHub = await startLoopbackSwarmHub({ now: () => now });
  closing.push(() => local.close());
  local.hub.createSwarm("alpha", TOKEN);
  const queue = (work: string) =>
    local.hub.enqueue({
      swarmId: "alpha",
      nodeId: "n",
      subtaskId: "m",
      kind: "work",
      payload: {},
      work,
    });
  queue("paris");
  const { leaseId, fence } = (await local.hub.lease({
    swarmId: "alpha",
    workerId: "w",
    waitMs: 0,
  }))!;
  local.hub.complete({ swarmId: "alpha", leaseId, fence });
  expect(queue("paris")).toMatchObject({ deduped: true });
  expect(queue("london")).toMatchObject({ deduped: false, item: { state: "queued" } });
});
