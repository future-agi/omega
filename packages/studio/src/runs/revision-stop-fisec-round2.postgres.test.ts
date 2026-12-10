// fi-sec round 2 on the shared-row deployment stop (Postgres revision ledger), the mirror of revision-stop-fisec-round2.test.ts. The stop controller is bound to the deployment's
// shared control row; runtime "two" stands in for a peer that writes the row. The audit log is a stand-in that can fail or hold.
// 1. A resume that names no version lifts only a stop this server wrote for the same actor: an escalation or a fresh stop by
//    another actor is answered 409. The host control path lifts the stop row at the version it reads.
// 2. A peer's lift seen while a resume is writing the owed deployment.stop receipt writes that receipt once, and the resume ends.
// 3. A cancelInFlight re-stop whose escalation did not reach the row escalates again on the retry; an unwritten row write fails.
// 4. A resume that lifts a peer's stop records that stop (its reason and cancelInFlight) in the deployment.resume receipt.
// 5. A close during the compare-and-set of a resume of a peer's stop still writes that resume's receipt.
// No server is started; no provider is called. Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "../deployment-stop.js";
import type { DeploymentControlMode, DeploymentControlWrite } from "../store/revision-control.js";
import { openPostgresRevisionLedger, type RevisionLedger } from "../store/revision-ledger.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
let serial = 0;

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await runRevisionStopPostgresCleanups(cleanups);
});
const DEPLOYMENT = "fisec-round2-deployment";
const CASE_MS = 60_000;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function postgresLedger(): Promise<{ readonly ledger: RevisionLedger; readonly dir: string }> {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  serial += 1;
  const schema = `omega_stop_round2_${String(process.pid)}_${String(serial)}`;
  await dropPostgresStudioRunStoreSchema(url!, schema);
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-fisec-round2-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const ledger = await openPostgresRevisionLedger(url!, { schema });
  cleanups.push(() => ledger.close());
  await ledger.ownership.register(one, 300_000);
  expect(await ledger.ownership.activate(one, 0, 1)).toBe(1);
  await ledger.ownership.register(two, 300_000);
  expect(await ledger.ownership.activate(two, 1, 1)).toBe(2);
  return { ledger, dir };
}
interface Entry { readonly id?: string; readonly action: string; readonly detail?: Record<string, unknown> }
/** The controller, its peer and an audit log that fails while `failing` and holds each append while `hold` is set. */
async function deployment() {
  const { ledger, dir } = await postgresLedger();
  const appended: Entry[] = [];
  const log = {
    failing: false, hold: undefined as Promise<void> | undefined,
    async append(entry: Entry, once?: "id") {
      if (log.failing) throw new Error("audit outage");
      if (log.hold !== undefined) await log.hold;
      const existing = once === "id" ? appended.find(({ id }) => id === entry.id) : undefined;
      if (existing !== undefined) return existing;
      appended.push(entry); return entry;
    }
  };
  const location = path.join(dir, "server.sqlite");
  const open = async () => {
    const stop = StudioDeploymentStop.open(location, log as never);
    cleanups.push(() => stop.close());
    await stop.bindShared(ledger, one);
    return stop;
  };
  const row = () => ledger.readDeploymentControl(DEPLOYMENT);
  /** A peer's write of the row: one compare-and-set at the version it read. */
  const peer = async (mode: DeploymentControlMode, actor = "peer", reason = "peer") => {
    const expectedVersion = (await row())?.version ?? 0;
    expect(await ledger.writeDeploymentControl({ deploymentId: DEPLOYMENT, runtime: two, expectedVersion, mode, actor, reason })).toMatchObject({ written: true });
  };
  const of = (action: string) => appended.filter((entry) => entry.action === action);
  return { ledger, log, appended, open, row, peer, of };
}
const statusOf = (work: Promise<unknown>) => work.then(() => "ok", (error: unknown) => String((error as { status?: unknown }).status ?? error));
function gate(): { readonly wait: Promise<void>; readonly release: () => void } {
  let release!: () => void;
  return { wait: new Promise<void>((resolve) => { release = resolve; }), release };
}

describe.skipIf(url === undefined || url === "")("fi-sec round 2, 1: a resume that names no version lifts only this server's own stop for the same actor (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("another actor's cancelInFlight escalation on the same server holds against a resume that names no version", async () => {
    const d = await deployment();
    const stop = await d.open();
    await stop.stop({ by: "alice", reason: "maintenance" });
    await stop.stop({ by: "bob", reason: "incident", cancelInFlight: true });
    const answer = await statusOf(stop.resume({ by: "alice" }));
    expect({ answer, row: (await d.row())?.mode, resumes: d.of("deployment.resume").length }).toEqual({ answer: "409", row: "emergency", resumes: 0 });
  }, CASE_MS);

  it("a fresh stop by another actor over a peer's stop holds against the peer operator's resume that names no version", async () => {
    const d = await deployment();
    const stop = await d.open();
    await d.peer("stopped", "xavier", "maintenance");
    await stop.stop({ by: "yasmin", reason: "second look" });
    const answer = await statusOf(stop.resume({ by: "xavier" }));
    expect({ answer, row: (await d.row())?.mode }).toEqual({ answer: "409", row: "stopped" });
  }, CASE_MS);

  it("the same actor's resume that names no version lifts the stop this server wrote", async () => {
    const d = await deployment();
    const stop = await d.open();
    await stop.stop({ by: "alice", reason: "maintenance" });
    const answer = await statusOf(stop.resume({ by: "alice" }));
    expect({ answer, row: (await d.row())?.mode, resumes: d.of("deployment.resume").length }).toEqual({ answer: "ok", row: "running", resumes: 1 });
  }, CASE_MS);

  it("the host control path lifts a peer revision's newer stop at the version it reads", async () => {
    const d = await deployment();
    const stop = await d.open();
    await stop.stop({ by: "revision-control:host", reason: "deploy stop" });
    await d.peer("stopped", "revision-control:host", "deploy stop"); // the other revision's fresh stop, written last
    const refused = await statusOf(stop.resume({ by: "revision-control:host" }));
    const answer = await statusOf(stop.resume({ by: "revision-control:host", current: true } as Parameters<StudioDeploymentStop["resume"]>[0]));
    expect({ refused, answer, row: (await d.row())?.mode, resumes: d.of("deployment.resume").length }).toEqual({ refused: "409", answer: "ok", row: "running", resumes: 1 });
  }, CASE_MS);
});

describe.skipIf(url === undefined || url === "")("fi-sec round 2, 2: a peer's lift seen while a resume writes the owed stop receipt (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("writes the owed deployment.stop receipt once, and the resume ends without an error", async () => {
    const d = await deployment();
    const stop = await d.open();
    d.log.failing = true;
    await expect(stop.stop({ by: "operator", reason: "maintenance" })).rejects.toThrow("audit outage");
    d.log.failing = false;
    const held = gate(); d.log.hold = held.wait;
    const resumed = statusOf(stop.resume({ by: "operator" }));
    await sleep(20); // the resume is writing the owed stop receipt
    await d.peer("running");
    await stop.readState(); // observes the peer's lift
    await sleep(20);
    d.log.hold = undefined; held.release();
    const answer = await resumed;
    for (let attempt = 0; attempt < 3; attempt++) { await stop.readState(); await sleep(20); }
    expect({ answer, stopped: stop.state().stopped, stops: d.of("deployment.stop").length, row: (await d.row())?.mode })
      .toEqual({ answer: "ok", stopped: null, stops: 1, row: "running" });
  }, CASE_MS);
});

describe.skipIf(url === undefined || url === "")("fi-sec round 2, 3: a cancelInFlight re-stop whose escalation did not reach the row (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("an escalation whose row write threw is escalated again by the retry: the row holds emergency at a new version", async () => {
    const d = await deployment();
    const stop = await d.open();
    await stop.stop({ by: "operator", reason: "maintenance" });
    const plain = (await d.row())!;
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    const spy = vi.spyOn(d.ledger, "writeDeploymentControl").mockRejectedValueOnce(new Error("ledger outage"));
    const failed = await statusOf(stop.stop({ by: "operator", reason: "incident", cancelInFlight: true }));
    spy.mockImplementation(write);
    const retry = await statusOf(stop.stop({ by: "operator", reason: "incident", cancelInFlight: true }));
    const after = (await d.row())!;
    expect({ failed: failed === "ok", retry, mode: after.mode, newer: after.version > plain.version }).toEqual({ failed: false, retry: "ok", mode: "emergency", newer: true });
  }, CASE_MS);

  it("an escalation whose row write keeps missing its compare-and-set is not answered as done", async () => {
    const d = await deployment();
    const stop = await d.open();
    await stop.stop({ by: "operator", reason: "maintenance" });
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementation(async (given: DeploymentControlWrite) => {
      const current = await d.ledger.readDeploymentControl(DEPLOYMENT);
      return { written: false, reason: "version" as const, version: current?.version ?? given.expectedVersion };
    });
    const answer = await statusOf(stop.stop({ by: "operator", reason: "incident", cancelInFlight: true }));
    vi.mocked(d.ledger.writeDeploymentControl).mockImplementation(write);
    const retry = await statusOf(stop.stop({ by: "operator", reason: "incident", cancelInFlight: true }));
    expect({ answer, retry, mode: (await d.row())?.mode }).toEqual({ answer: "409", retry: "ok", mode: "emergency" });
  }, CASE_MS);
});

describe.skipIf(url === undefined || url === "")("fi-sec round 2, 4: a resume of a peer's stop records the stop it lifted (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("a resume naming a peer's emergency over this server's plain stop records the emergency in its receipt", async () => {
    const d = await deployment();
    const stop = await d.open();
    await stop.stop({ by: "operator", reason: "maintenance" });
    await d.peer("emergency", "peer", "incident");
    const { version } = await stop.readState();
    expect(await statusOf(stop.resume({ by: "operator", version: version! }))).toBe("ok");
    expect(d.of("deployment.resume").map((entry) => entry.detail)).toEqual([expect.objectContaining({ reason: "incident", cancelInFlight: true })]);
  }, CASE_MS);
});

describe.skipIf(url === undefined || url === "")("fi-sec round 2, 5: a close during a resume of a peer's stop (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("still writes the resume's deployment.resume receipt once its compare-and-set lands", async () => {
    const d = await deployment();
    const stop = await d.open();
    await d.peer("stopped", "peer", "maintenance");
    const { version } = await stop.readState();
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    const held = gate();
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementation(async (given: DeploymentControlWrite) => { await held.wait; return write(given); });
    const resumed = statusOf(stop.resume({ by: "operator", version: version! }));
    await sleep(20);
    const closed = stop.close();
    held.release();
    const answer = await resumed;
    await closed;
    expect({ answer, row: (await d.row())?.mode, resumes: d.of("deployment.resume").length }).toEqual({ answer: "ok", row: "running", resumes: 1 });
  }, CASE_MS);
});

describe.skipIf(url === undefined || url === "")("fi-sec round 2, 6: retries, receipts and closes after a row write that missed (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("a plain stop retried while its row write keeps missing answers 409 again, not done", async () => {
    const d = await deployment();
    const stop = await d.open();
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementation(async (given: DeploymentControlWrite) => ({ written: false, reason: "version" as const, version: given.expectedVersion + 1 }));
    const first = await statusOf(stop.stop({ by: "operator", reason: "maintenance" }));
    const retry = await statusOf(stop.stop({ by: "operator", reason: "maintenance" }));
    vi.mocked(d.ledger.writeDeploymentControl).mockRestore();
    const again = await statusOf(stop.stop({ by: "operator", reason: "maintenance" }));
    expect({ first, retry, again, row: (await d.row())?.mode }).toEqual({ first: "409", retry: "409", again: "ok", row: "stopped" });
  }, CASE_MS);

  it("a resume after an escalation whose row write missed records the stop the row held", async () => {
    const d = await deployment();
    const stop = await d.open();
    await stop.stop({ by: "operator", reason: "maintenance" });
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementation(async (given: DeploymentControlWrite) => ({ written: false, reason: "version" as const, version: given.expectedVersion + 1 }));
    expect(await statusOf(stop.stop({ by: "operator", reason: "incident", cancelInFlight: true }))).toBe("409");
    vi.mocked(d.ledger.writeDeploymentControl).mockRestore();
    expect(await statusOf(stop.resume({ by: "operator" }))).toBe("ok");
    expect(d.of("deployment.resume").map((entry) => entry.detail)).toEqual([expect.objectContaining({ reason: "maintenance", cancelInFlight: false })]);
  }, CASE_MS);

  it("a close during a resume of a peer's stop whose receipt append fails keeps that receipt owed for the reopened server", async () => {
    const d = await deployment();
    const stop = await d.open();
    await d.peer("stopped", "peer", "maintenance");
    const { version } = await stop.readState();
    const write = d.ledger.writeDeploymentControl.bind(d.ledger);
    const held = gate();
    vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementation(async (given: DeploymentControlWrite) => { await held.wait; return write(given); });
    const resumed = statusOf(stop.resume({ by: "operator", version: version! }));
    await sleep(20);
    d.log.failing = true;
    const closed = stop.close();
    held.release();
    const answer = await resumed;
    await closed;
    d.log.failing = false;
    const reopened = await d.open();
    for (let attempt = 0; attempt < 3; attempt++) { await reopened.readState(); await sleep(20); }
    expect({ answer, row: (await d.row())?.mode, resumes: d.of("deployment.resume").length }).toEqual({ answer: "ok", row: "running", resumes: 1 });
  }, CASE_MS);
});
