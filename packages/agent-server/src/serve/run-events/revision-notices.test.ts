// Notice delivery ownership. Two StudioDevStore connections on one SQLite file stand in for two processes (two
// generations) of one deployment, each with its own sender, against a loopback stand-in for the run events route. Behind
// revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off); a sender given no `ownership` is today's sender. No external network.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "@omega/studio";
import { ServeRunEventsSender } from "./sender.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => JSON.stringify(runtime(revision));

/** A route stand-in: answers from `status()` after `delayMs`, and counts the requests it received. */
async function route(status: () => number, delayMs = 0) {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(String(req.headers["idempotency-key"]));
      setTimeout(() => {
        const code = status();
        res.writeHead(code, { "content-type": "application/json" });
        res.end(code === 202 ? JSON.stringify({ event_id: "evt_01M5HJ03YMFHNNMJ9R4WB0BX73", duplicate: false, webhook: "targeted" }) : "{}");
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/deploy-telemetry/v1/dep-0123456789abcdef/run-events` };
}

async function stores(flag = true) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-notices-"));
  const file = path.join(dir, "studio.sqlite");
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const open = async (revision: number, environment = "production") => {
    const store = await StudioDevStore.open({ location: file, runEvents: { environment, revision } });
    cleanups.push(() => store.close());
    return store;
  };
  const first = await open(1), second = await open(2);
  first.revisionOwnership.register(runtime(1), 60_000);
  first.revisionOwnership.activate(runtime(1), 0, 1);
  second.revisionOwnership.register(runtime(2), 60_000);
  second.revisionOwnership.activate(runtime(2), 1, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", flag ? "1" : "0"); // unset is on now: the off arm names =0
  // One run that has ended, so one notice is queued.
  const owner = { pid: process.pid, server: "notices-test", attempt: "attempt_1" };
  first.index.start({ id: "run_1", workflowId: "flow", traceId: "", executionId: "run_1", createdAt: "2026-10-13T00:00:00.000Z", startedAt: "2026-10-13T00:00:00.100Z",
    workflow: { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] }, input: { input: "hi" }, steps: [], checkpoints: [] }, owner);
  first.index.settle("run_1", owner, "succeeded", { steps: [], checkpoints: [], at: new Date().toISOString() });
  const noticeId = first.notices.forRun("run_1")[0]!.noticeId;
  return { first, second, noticeId, open };
}

function sender(store: StudioDevStore, url: string, revision: number | undefined, extra: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const running = new ServeRunEventsSender({ notices: store.notices, credential: { url, keyId: "test-key-id", secret: "test-secret" },
    retry: { firstMs: 30, maxMs: 60 }, pollMs: 10, log: (line) => lines.push(line),
    ...(revision === undefined ? {} : { ownership: { runtime: runtime(revision) } }), ...extra } as never);
  cleanups.push(() => running.stop());
  return { running, lines };
}
const obligations = (store: StudioDevStore) => store.sqlite.prepare("SELECT runtime_identity, kind, object_id, state FROM studio_revision_obligations ORDER BY runtime_identity").all().map((row) => ({ ...row }));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("notice delivery ownership", () => {
  it("two generations cannot concurrently claim one notice", async () => {
    const { first, second, noticeId } = await stores();
    const stand = await route(() => 202, 150);
    const a = sender(first, stand.url, 1), b = sender(second, stand.url, 2);
    a.running.start(); b.running.start();
    await vi.waitFor(() => expect(first.notices.get(noticeId)?.state).toBe("sent"), { timeout: 5000 });
    await wait(400);
    expect(stand.seen).toEqual([noticeId]);
    // The claim is durable and exclusive: the generation that lost it recorded no obligation.
    expect(obligations(first).filter((row) => row.kind === "notice")).toHaveLength(1);
    expect(second.notices.claim(runtime(2), noticeId, "x")).toBe(false);
  });

  it("drain waits for durable notice settlement across restart", async () => {
    const { first, second, noticeId, open } = await stores();
    let answer = 503;
    const stand = await route(() => answer);
    const a = sender(first, stand.url, 1);
    a.running.start();
    await vi.waitFor(() => expect(stand.seen.length).toBeGreaterThan(0), { timeout: 5000 });
    expect(obligations(second)).toEqual([{ runtime_identity: key(1), kind: "notice", object_id: noticeId, state: "pending" }]);
    // The old process goes away with its notice undelivered: the obligation is still there for a restart to see.
    await a.running.stop();
    first.sqlite.prepare("UPDATE studio_runtime_leases SET phase = 'revoked' WHERE identity = ?").run(key(1));
    const restarted = await open(2);
    expect(obligations(restarted)[0]).toMatchObject({ runtime_identity: key(1), state: "pending" });
    // The successor takes the claim over, delivers, and the notice's end settles the obligation it was owed.
    answer = 202;
    const b = sender(restarted, stand.url, 2);
    b.running.start();
    await vi.waitFor(() => expect(restarted.notices.get(noticeId)?.state).toBe("sent"), { timeout: 5000 });
    await vi.waitFor(() => expect(obligations(restarted).filter((row) => row.state === "pending")).toEqual([]), { timeout: 5000 });
  });

  it("an obligation whose notice expired is settled too", async () => {
    const { first, noticeId } = await stores();
    const stand = await route(() => 503);
    const a = sender(first, stand.url, 1);
    a.running.start();
    await vi.waitFor(() => expect(obligations(first)).toHaveLength(1), { timeout: 5000 });
    first.notices.expire("9999-01-01T00:00:00.000Z", new Date().toISOString());
    expect(first.notices.get(noticeId)?.state).toBe("expired");
    expect(first.notices.settleOwned(runtime(1))).toBe(1);
    expect(obligations(first)[0]).toMatchObject({ state: "settled" });
  });

  it("a generation with an incompatible notice configuration claims nothing while the other is live", async () => {
    const { first, second, noticeId } = await stores();
    const stand = await route(() => 503);
    const other = await route(() => 202);
    const a = sender(first, stand.url, 1);
    a.running.start();
    await vi.waitFor(() => expect(stand.seen.length).toBeGreaterThan(0), { timeout: 5000 });
    await a.running.stop();
    const b = sender(second, other.url, 2);
    b.running.start();
    await wait(300);
    expect(other.seen).toEqual([]);
    expect(first.notices.get(noticeId)?.state).toBe("pending");
    expect(b.lines.join("\n")).toContain("notice configuration");
    expect(() => second.notices.claim(runtime(2), noticeId, "another-destination")).toThrow("Notice configuration incompatible");
  });

  it("(control) with no ownership the sender is today's: it needs no lease and records nothing", async () => {
    const { first, noticeId } = await stores(false);
    const stand = await route(() => 202);
    const a = sender(first, stand.url, undefined);
    a.running.start();
    await vi.waitFor(() => expect(first.notices.get(noticeId)?.state).toBe("sent"), { timeout: 5000 });
    expect(obligations(first)).toEqual([]);
  });

  it("on by default; =0 turns it off and the claim is refused", async () => {
    const { first, noticeId } = await stores(false);
    expect(() => first.notices.claim(runtime(1), noticeId, "x")).toThrow("Revision overlap is not enabled");
  });
});
