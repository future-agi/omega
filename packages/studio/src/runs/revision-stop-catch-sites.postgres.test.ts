// Postgres mirror of revision-stop-catch-sites.test.ts: each failure the stop's effects swallow leaves the stop pending and
// retried, not reported done, and once the failure is gone a later pass cancels the run and settles its row (count 0). Real
// Studio servers, each with its own SQLite file, share one Postgres schema for their runs and their revision ledger; each
// server's sweep tick is set far out, so the case runs every pass itself. The model is a function model that a cancel alone
// ends; no provider is called. Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioReceiptList } from "@omega/studio-protocol";
import { reconcileStudioStopCancellations } from "../deployment-stop-effects.js";
import type { StudioDeploymentStop } from "../deployment-stop.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { closeRevisionStopPostgresServer, runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const DEPLOYMENT = "catch-sites-deployment";
/** No sweep tick within a case: every reconcile pass is the case's own call. */
const NO_SWEEP_MS = 2_147_483_647;
const CASE_MS = 30_000;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
function fixture() {
  const model = functionModel({ id: "catch-sites-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await runRevisionStopPostgresCleanups(cleanups);
});

type Ledger = Awaited<ReturnType<typeof openPostgresRevisionLedger>>;
interface Server { readonly store: StudioDevStore; readonly ledger: Ledger; readonly stop: StudioDeploymentStop; readonly client: StudioClient }

let serial = 0;
/** One deployment on a fresh schema (dropped after the case): A elected at generation 1 and serving; addB serves and elects B. */
async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  serial += 1;
  const schema = `omega_stop_catch_${String(process.pid)}_${String(serial)}`;
  await dropPostgresStudioRunStoreSchema(url!, schema);
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-catch-sites-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const serve = async (name: string, runtime: RuntimeIdentity, before?: (ledger: Ledger) => Promise<void>): Promise<Server> => {
    const external = await openStudioRunStoreUrl(url!, { schema });
    let ledger: Ledger;
    try { ledger = await openPostgresRevisionLedger(url!, { schema }); } catch (error) { await external.close(); throw error; }
    let store: StudioDevStore;
    try {
      store = await StudioDevStore.open({
        location: path.join(dir, `${name}.sqlite`), runs: external.runs,
        runStore: {
          index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
          writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, chatStarts: external.store.chatStarts,
          graphs: external.store.graphs, lineage: external.store.lineage, forks: external.store.forks, interrupts: external.store.interrupts,
          deletion: external.store.deletion, crons: (cronOptions) => external.store.crons(cronOptions), policies: external.store.policies,
          retention: external.store.retention, evaluations: external.store.evaluations, close: () => external.close(), revisionLedger: ledger
        }
      });
    } catch (error) { await Promise.allSettled([external.close(), ledger.close()]); throw error; }
    let handle: StudioServerHandle;
    try {
      await before?.(ledger);
      handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: NO_SWEEP_MS });
    } catch (error) { await closeRevisionStopPostgresServer(store, external, ledger).catch(() => undefined); throw error; }
    cleanups.push(() => closeRevisionStopPostgresServer(store, external, ledger, handle));
    return { store, ledger, stop: handle.deploymentStop, client: new StudioClient({ baseUrl: handle.url, token: handle.token }) };
  };
  const a = await serve("a", one, async (ledger) => {
    await ledger.ownership.register(one, 300_000);
    expect(await ledger.ownership.activate(one, 0, 1)).toBe(1);
  });
  const addB = async () => {
    const b = await serve("b", two);
    await b.ledger.ownership.register(two, 300_000);
    expect(await b.ledger.ownership.activate(two, 1, 1)).toBe(2);
    return b;
  };
  return { a, addB };
}

const status = async (server: Server, runId: string) => (await server.store.runStore.index.get(runId))?.status;
async function running(server: Server): Promise<string> {
  const { id: runId } = await server.client.run({ input: "work" }, { background: true });
  await vi.waitFor(async () => expect(await status(server, runId)).toBe("running"), { timeout: 5_000, interval: 10 });
  return runId;
}
/** An emergency stop written straight to the row with A's lease: nothing is enrolled in the shared cancellation ledger. */
async function emergencyRow(server: Server) {
  const expectedVersion = (await server.ledger.readDeploymentControl(DEPLOYMENT))?.version ?? 0;
  expect(await server.ledger.writeDeploymentControl({ deploymentId: DEPLOYMENT, runtime: one, expectedVersion, mode: "emergency", actor: "operator", reason: "incident" }))
    .toEqual({ written: true, version: expectedVersion + 1 });
}
const pending = async (server: Server) => (await server.ledger.pendingStopCancellations(DEPLOYMENT)).map((row) => row.runId);
const pass = (server: Server) => reconcileStudioStopCancellations(server.stop);
/** Three passes in a row while the failure lasts: none of them may answer 0. */
async function passes(server: Server): Promise<number[]> {
  const counts: number[] = [];
  for (let step = 0; step < 3; step++) { counts.push(await pass(server)); await new Promise((resolve) => setTimeout(resolve, 20)); }
  return counts;
}
/** With the failure gone, a later pass cancels the run and settles its row. */
async function settles(server: Server, runId: string) {
  await vi.waitFor(async () => {
    expect(await pass(server)).toBe(0);
    expect(await status(server, runId)).toBe("cancelled");
  }, { timeout: 10_000, interval: 25 });
  expect(await pending(server)).toEqual([]);
}

describe.skipIf(url === undefined || url === "")("each swallowed failure in the stop's effects leaves the stop pending and retried (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("an enrolment that fails under an emergency row is reported unknown, and a later pass cancels the run", async () => {
    const { a } = await deployment();
    const runId = await running(a);
    await emergencyRow(a);
    vi.spyOn(a.ledger, "enrollStopCancellation").mockRejectedValue(new Error("lease lost"));
    const counts = await passes(a);
    expect({ counts, pending: await pending(a), status: await status(a, runId) }).toEqual({ counts: [-1, -1, -1], pending: [], status: "running" });
    vi.mocked(a.ledger.enrollStopCancellation).mockRestore();
    await settles(a, runId);
  }, CASE_MS);

  it("a settle that fails leaves the ended run's row pending, and a later pass settles it", async () => {
    const { a } = await deployment();
    const runId = await running(a);
    await emergencyRow(a);
    vi.spyOn(a.ledger, "settleStopCancellation").mockRejectedValue(new Error("lease lost"));
    await vi.waitFor(async () => {
      await pass(a);
      expect(await status(a, runId)).toBe("cancelled");
    }, { timeout: 10_000, interval: 25 });
    const counts = await passes(a);
    expect({ counts, pending: await pending(a) }).toEqual({ counts: [1, 1, 1], pending: [runId] });
    vi.mocked(a.ledger.settleStopCancellation).mockRestore();
    await settles(a, runId);
  }, CASE_MS);

  it("a cancel that fails leaves the run's row pending, and a later pass cancels the run", async () => {
    const { a } = await deployment();
    const runId = await running(a);
    await emergencyRow(a);
    // The cancel reads the run from the run store first: that read fails for this run, so the cancel fails.
    const index = a.store.runStore.index, get = index.get.bind(index);
    vi.spyOn(index, "get").mockImplementation((id: string) => id === runId ? Promise.reject(new Error("run store outage")) : get(id));
    const counts = await passes(a);
    expect({ counts, pending: await pending(a), status: (await get(runId))?.status }).toEqual({ counts: [1, 1, 1], pending: [runId], status: "running" });
    vi.mocked(index.get).mockRestore();
    await settles(a, runId);
  }, CASE_MS);

  it("a pass whose row read fails answers -1, and a later pass cancels the run", async () => {
    const { a } = await deployment();
    const runId = await running(a);
    await emergencyRow(a);
    vi.spyOn(a.ledger, "readDeploymentControl").mockRejectedValue(new Error("ledger outage"));
    const counts = await passes(a);
    expect({ counts, pending: await pending(a), status: await status(a, runId) }).toEqual({ counts: [-1, -1, -1], pending: [], status: "running" });
    vi.mocked(a.ledger.readDeploymentControl).mockRestore();
    await settles(a, runId);
  }, CASE_MS);

  it("a stopper that cannot enroll a peer's run says incomplete, and the peer's later pass cancels the run", async () => {
    const { a, addB } = await deployment();
    const b = await addB();
    const runId = await running(b);
    vi.spyOn(a.ledger, "enrollStopCancellation").mockRejectedValue(new Error("lease lost"));
    await a.client.send("POST", "/studio/v1/deployment/stop", { by: "operator", reason: "incident", cancelInFlight: true });
    const receipt = (await a.client.send<StudioReceiptList>("GET", "/studio/v1/receipts")).receipts.find((item) => item.action === "deployment.stop" && item.runId == null);
    expect({ detail: receipt?.detail, pending: await pending(a), status: await status(b, runId) })
      .toMatchObject({ detail: { cancelInFlight: true, incomplete: 1 }, pending: [], status: "running" });
    vi.mocked(a.ledger.enrollStopCancellation).mockRestore();
    await settles(b, runId);
    expect(await pass(a)).toBe(0);
  }, CASE_MS);
});
