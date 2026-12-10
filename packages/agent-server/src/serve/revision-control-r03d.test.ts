// R03d (lens #4648): the per-boot grant route is opt-in and the grant is bound to this boot, over the real loopback control
// transport with a deterministic controller double (not durable activation or worker proof).
import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { startRevisionControlServer } from "./revision-control.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const runtime = { deploymentId: "r03d-deployment", revision: 3, runtimeId: "candidate", incarnation: "boot-3" };
/** dev/ino as decimal strings (64-bit inodes never pass through a JS number) plus the boot's incarnation. */
const grant = { kind: "writer-excluded", volume: { dev: "2049", ino: "18446744073709551615" }, incarnation: "boot-3" };

async function fixture(withPrepare: boolean, extra: Record<string, unknown> = {}) {
  const token = randomUUID();
  const prepared = { protocol: 1, phase: "prepared", runtime } as const;
  const ready = vi.fn(async (..._args: unknown[]) => prepared), prepare = vi.fn(async (_grant: unknown) => prepared);
  const server = await startRevisionControlServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    ready: ready as never, activate: (async () => { throw new Error("unused"); }) as never, state: async () => prepared,
    ...(withPrepare ? { prepare: prepare as never } : {}), ...extra } as never);
  cleanups.push(() => server.close(50));
  const url = `http://127.0.0.1:${server.port}`;
  const post = (body: unknown) => fetch(`${url}/revision/ready`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const get = () => fetch(`${url}/revision/ready`, { headers: { authorization: `Bearer ${token}` } });
  const send = (route: string, body: unknown) => fetch(`${url}${route}`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { ready, prepare, post, get, send };
}

it("R03d: without a configured prepare(), POST /revision/ready is 405 exactly as before R03c and ready() never sees a grant", async () => {
  const f = await fixture(false);
  const response = await f.post(grant);
  expect(response.status).toBe(405);
  expect(await response.json()).toEqual({ error: "method_not_allowed" });
  expect(f.ready).not.toHaveBeenCalled();
  expect((await f.get()).status).toBe(200);
  expect(f.ready).toHaveBeenLastCalledWith();
});

it("R03d: with prepare(), the exact grant (decimal dev/ino and this boot's incarnation) goes to prepare(), never to ready()", async () => {
  const f = await fixture(true);
  expect((await f.post(grant)).status).toBe(200);
  expect(f.prepare).toHaveBeenLastCalledWith(grant);
  expect(f.ready).not.toHaveBeenCalled();
  const calls = f.prepare.mock.calls.length;
  for (const bad of [
    { ...grant, volume: { dev: 2049, ino: 131_073 } },                     // JS numbers lose 64-bit inodes: strings only
    { ...grant, volume: { dev: "2049", ino: "-1" } }, { ...grant, volume: { dev: "2049", ino: "1.5" } },
    { ...grant, volume: { dev: "02049", ino: "1" } }, { ...grant, volume: { dev: "2049", ino: "1".repeat(21) } },
    { kind: grant.kind, volume: grant.volume },                             // no incarnation: not bound to any boot
    { ...grant, incarnation: "" }, { ...grant, incarnation: 3 }, { ...grant, extra: true }]) {
    expect((await f.post(bad)).status, JSON.stringify(bad)).toBe(400);
  }
  expect(f.prepare.mock.calls.length).toBe(calls);
});

it("R03e: a prepare() failure answers exactly 409 preparation_unknown and never echoes the thrown message", async () => {
  const f = await fixture(true);
  f.prepare.mockRejectedValueOnce(new Error("SENTINEL-r03e-secret"));
  const response = await f.post(grant);
  const text = await response.text();
  expect(response.status).toBe(409);
  expect(JSON.parse(text)).toEqual({ error: "preparation_unknown" });
  expect(text).not.toContain("SENTINEL-r03e-secret");
});

it("R03e: compensation refuses election fields (binding, ticket, anchor, expectedOwner) with 400 and accepts the legacy body", async () => {
  const compensate = vi.fn(async (_request: unknown) => ({ protocol: 1, phase: "active", runtime, operationId: "op-1", committedAdmissionGeneration: 2 }));
  const f = await fixture(false, { compensate });
  const legacy = { operationId: "op-1", runtime, expectedAdmissionGeneration: 1, candidate: { ...runtime, revision: 4, runtimeId: "other", incarnation: "boot-4" } };
  const anchor = { deploymentId: "d", root: "r", allocation: "a", incarnation: "i", epoch: 1, floor: 0 };
  for (const extra of [{ binding: "b" }, { ticket: "t" }, { anchor }, { expectedOwner: null }, { expectedOwner: runtime }]) {
    const response = await f.send("/revision/compensate", { ...legacy, ...extra });
    expect(response.status, JSON.stringify(extra)).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_activation" });
  }
  expect(compensate).not.toHaveBeenCalled();
  expect((await f.send("/revision/compensate", legacy)).status).toBe(200);
  expect(compensate).toHaveBeenCalledTimes(1);
});
