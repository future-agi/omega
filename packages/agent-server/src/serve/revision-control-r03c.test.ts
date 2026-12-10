// R03c: the activation request's owner/ticket/anchor/binding fields and the per-boot writer-exclusion grant, over the real
// loopback control transport with a deterministic controller double (not durable activation or worker proof).
import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { startRevisionControlServer } from "./revision-control.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const runtime = { deploymentId: "r03c-deployment", revision: 3, runtimeId: "candidate", incarnation: "boot-3" };
const anchor = { deploymentId: "r03c-deployment", root: "/data", allocation: "volume-a", incarnation: "alloc-1", epoch: 2, floor: 7 };
const grant = { kind: "writer-excluded", volume: { dev: "2049", ino: "131073" }, incarnation: "boot-3" };

async function fixture() {
  const token = randomUUID();
  const prepared = { protocol: 1, phase: "prepared", runtime } as const;
  const ready = vi.fn(async (..._args: unknown[]) => prepared), prepare = vi.fn(async (_grant: unknown) => prepared);
  const activate = vi.fn(async (request: { operationId: string }) => ({ protocol: 1, phase: "active", runtime, operationId: request.operationId, committedAdmissionGeneration: 8 }) as const);
  const server = await startRevisionControlServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    ready: ready as never, prepare: prepare as never, activate: activate as never, state: async () => prepared });
  cleanups.push(() => server.close(50));
  const url = `http://127.0.0.1:${server.port}`;
  const post = (route: string, body: unknown, auth = true) => fetch(url + route, { method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const get = (route: string) => fetch(url + route, { headers: { authorization: `Bearer ${token}` } });
  return { ready, prepare, activate, post, get };
}

it("R03c: the activation request carries expectedOwner, ticket, anchor and binding as typed own fields", async () => {
  const f = await fixture();
  const owner = { ...runtime, revision: 2, runtimeId: "old", incarnation: "boot-2" };
  const full = { operationId: "replace-3", runtime, expectedAdmissionGeneration: 7, expectedOwner: owner, ticket: "ticket-7", anchor, binding: "launch-key-3" };
  expect((await f.post("/revision/activate", full)).status).toBe(200);
  expect(f.activate).toHaveBeenLastCalledWith(full);
  const absent = { ...full, expectedOwner: null };
  expect((await f.post("/revision/activate", absent)).status).toBe(200);
  expect(f.activate).toHaveBeenLastCalledWith(absent);
  for (const bad of [{ expectedOwner: { ...owner, revision: 0 } }, { expectedOwner: "old" }, { ticket: "" }, { ticket: 7 }, { binding: "b".repeat(257) },
    { anchor: { ...anchor, epoch: 0 } }, { anchor: { ...anchor, floor: -1 } }, { anchor: { ...anchor, root: "" } }, { anchor: "a" }]) {
    expect((await f.post("/revision/activate", { ...full, ...bad })).status, JSON.stringify(bad)).toBe(400);
  }
  expect(f.activate).toHaveBeenCalledTimes(2);
});

it("R03c: a legacy activation request is unchanged (exactly operationId, runtime and generation reach the controller)", async () => {
  const f = await fixture();
  const legacy = { operationId: "replace-legacy", runtime, expectedAdmissionGeneration: 7 };
  expect((await f.post("/revision/activate", legacy)).status).toBe(200);
  expect(f.activate).toHaveBeenLastCalledWith(legacy);
});

it("R03c: POST /revision/ready hands a configured prepare() an exact writer-excluded grant; GET ready stays grant-free", async () => {
  const f = await fixture();
  expect((await f.get("/revision/ready")).status).toBe(200);
  expect(f.ready).toHaveBeenLastCalledWith();
  expect((await f.post("/revision/ready", grant)).status).toBe(200);
  expect(f.prepare).toHaveBeenLastCalledWith(grant);
  const calls = f.prepare.mock.calls.length;
  for (const bad of [{ ...grant, kind: "live" }, { ...grant, token: "secret" }, { ...grant, volume: { ...grant.volume, path: "/data" } },
    { ...grant, volume: { dev: "-1", ino: "1" } }, { ...grant, volume: { dev: "1", ino: "1.5" } }, { kind: "writer-excluded" }, null, []]) {
    expect((await f.post("/revision/ready", bad)).status, JSON.stringify(bad)).toBe(400);
  }
  expect((await f.post("/revision/ready", grant, false)).status).toBe(401);
  expect(f.prepare.mock.calls.length).toBe(calls);
  expect(f.ready.mock.calls.length).toBe(1);
});
