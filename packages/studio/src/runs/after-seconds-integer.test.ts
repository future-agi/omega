// afterSeconds is an integer >= 0, as LangGraph Platform's after_seconds. Over the real
// routes: a non-integer, a negative or a non-number is refused with 400 invalid_run naming afterSeconds before
// anything is recorded; 0 starts the run at once (no delay, as if omitted); 86401 seconds and 7 days are accepted as
// queued (there is no one-day cap). A bridge entry run follows the same rules (its bridge is never called while it
// waits or when it is refused).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import type { StudioRunView } from "@omega/studio-protocol";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const DAY = 86_400, WEEK = 7 * DAY;
// Raw JSON bodies: `1e400` parses to Infinity, which JSON.stringify could not send.
const REFUSED: ReadonlyArray<readonly [string, string]> = [["1.5", "1.5"], ["-1", "-1"], ["\"5\"", "a string"], ["1e400", "Infinity"], ["null", "null"]];

async function w5(): Promise<W5Server> {
  const server = await startW5();
  cleanups.push(() => server.close());
  return server;
}

function post(server: { url: string; token: string }, route: string, body: string) {
  return fetch(`${server.url}${route}`, { method: "POST", body,
    headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", prefer: "respond-async" } });
}

async function nothingRecorded(devStore: StudioDevStore) {
  expect(devStore.index.list()).toEqual([]);
  expect(await devStore.runs.list()).toEqual([]);
}

async function refusedBody(response: Response, label: string) {
  expect([label, response.status]).toEqual([label, 400]);
  const body = await response.json() as { error: { code: string; message: string; details: unknown } };
  expect([label, body.error.code, body.error.details]).toEqual([label, "invalid_run", { field: "afterSeconds" }]);
  expect(body.error.message).toMatch(/afterSeconds/);
  expect(body.error.message).toMatch(/integer/);
}

describe("afterSeconds is an integer >= 0 over the routes", { timeout: 40_000 }, () => {
  it("a stateless and a thread run refuse 1.5, -1, \"5\", Infinity and null with 400 naming afterSeconds; nothing is recorded", async () => {
    const server = await w5();
    for (const [raw, label] of REFUSED) {
      await refusedBody(await post(server.server, "/studio/v1/runs", `{"entry":"talk","input":"x","afterSeconds":${raw}}`), `stateless ${label}`);
    }
    await nothingRecorded(server.devStore);
    const thread = await server.client.createThread({ entryId: "talk" });
    for (const [raw, label] of REFUSED) {
      await refusedBody(await post(server.server, `/studio/v1/threads/${thread.id}/runs`, `{"input":"x","afterSeconds":${raw}}`), `thread ${label}`);
    }
    await nothingRecorded(server.devStore);
    expect((await server.client.threadRuns(thread.id)).runs).toEqual([]);
  });

  it("0 starts the run at once, as if no delay were asked", async () => {
    const server = await w5();
    const now = await server.client.run({ entry: "talk", input: "now", afterSeconds: 0 }, { background: true });
    expect(now.status).not.toBe("queued");
    expect(now.policy).toMatchObject({ startAfter: null });
    expect((await server.client.join(now.id)).status).toBe("succeeded");
  });

  it("86401 seconds and 7 days are accepted as queued, with the start they ask for (no 86400 cap)", async () => {
    const server = await w5();
    for (const afterSeconds of [DAY + 1, WEEK]) {
      const asked = Date.now();
      const queued = await server.client.run({ entry: "talk", input: String(afterSeconds), afterSeconds }, { background: true });
      expect(queued).toMatchObject({ status: "queued", policy: { afterSeconds } });
      const startAfter = Date.parse(queued.policy!.startAfter!);
      expect(startAfter).toBeGreaterThanOrEqual(asked + afterSeconds * 1000);
      expect(startAfter).toBeLessThanOrEqual(Date.now() + afterSeconds * 1000);
      expect((await server.client.cancel(queued.id))).toMatchObject({ status: "cancelled", steps: [] });
    }
  });
});

describe("a bridge entry run follows the same afterSeconds rules", { timeout: 40_000 }, () => {
  async function bridge() {
    const root = await mkdtemp(path.join(tmpdir(), "studio-after-seconds-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    cleanups.push(() => devStore.close());
    // The real bridge adapter wrapper, but no child process: a dispatch is observed and refused.
    const send = vi.fn(async () => { throw new Error("bridge dispatch (fixture)"); });
    const graph: BridgeDescribedEntry = { id: "graph", label: "Graph", framework: "langgraph", state: "native",
      streams: ["update"], interrupts: true, requiredEnv: [] };
    const server = await startStudioServer({ devStore, project: { root, name: "Bridge", source: "manifest", secretValues: [], entries: [
      { id: "graph", kind: "bridge", label: "Graph", framework: "langgraph", state: "native", source: { module: "bridge", export: null },
        body: bridgeEntryKind.load({ omegaBridgeEntry: true, entry: graph, client: new BridgeClient({ port: 1, token: "fixture-only" }, send),
          threads: new BridgeThreadStore(path.join(root, "bridge"), "graph"), hidden: [], lastLine: () => "" }) }
    ] } });
    cleanups.push(() => server.close());
    return { server, devStore, send };
  }

  it("refuses 1.5, -1, \"5\", Infinity and null with 400 naming afterSeconds; nothing is recorded and the bridge is never called", async () => {
    const { server, devStore, send } = await bridge();
    for (const [raw, label] of REFUSED) {
      await refusedBody(await post(server, "/studio/v1/runs", `{"entry":"graph","input":{"note":"x"},"afterSeconds":${raw}}`), `bridge ${label}`);
    }
    await nothingRecorded(devStore);
    expect(server.ownedQueuedRunCount).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("86401 seconds and 7 days wait queued without calling the bridge; 0 dispatches at once", async () => {
    const { server, devStore, send } = await bridge();
    for (const afterSeconds of [DAY + 1, WEEK]) {
      const response = await post(server, "/studio/v1/runs", JSON.stringify({ entry: "graph", input: { note: "later" }, afterSeconds }));
      expect([afterSeconds, response.status]).toEqual([afterSeconds, 202]);
      const run = await response.json() as StudioRunView;
      expect(run).toMatchObject({ status: "queued", policy: { afterSeconds } });
      expect(devStore.index.get(run.id)?.status).toBe("queued");
    }
    expect(server.ownedQueuedRunCount).toBe(2);
    expect(send).not.toHaveBeenCalled();
    const now = await post(server, "/studio/v1/runs", JSON.stringify({ entry: "graph", input: { note: "now" }, afterSeconds: 0 }));
    expect(now.status).toBe(202);
    const run = await now.json() as StudioRunView;
    expect(run.status).not.toBe("queued");
    expect(run.policy).toMatchObject({ startAfter: null });
    await expect.poll(() => send.mock.calls.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(server.ownedQueuedRunCount).toBe(2);
  });

  it("waitingRunCount and trackedRunCount read memory, not the run index", async () => {
    const { server, devStore, send } = await bridge();
    expect([server.waitingRunCount, server.trackedRunCount]).toEqual([0, 0]);
    for (const afterSeconds of [DAY + 1, WEEK]) {
      const response = await post(server, "/studio/v1/runs", JSON.stringify({ entry: "graph", input: { note: "later" }, afterSeconds }));
      expect([afterSeconds, response.status]).toEqual([afterSeconds, 202]);
      await response.body?.cancel();
    }
    // Read synchronously and restored at once, so the 100 ms queue tick never sees the spy.
    const reads = vi.spyOn(devStore.index, "get");
    let counts: readonly unknown[] = [];
    try {
      counts = [server.waitingRunCount, server.trackedRunCount];
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
    expect(counts).toEqual([2, 0]);
    expect(server.ownedQueuedRunCount).toBe(2);
    expect(send).not.toHaveBeenCalled();
  });
});
