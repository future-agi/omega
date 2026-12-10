// Several Node processes share one SQLite store, its stop files and one audit file, each with its own runtime and its own
// StudioDeploymentStop bound to the shared control row. Every process starts its commands at the same instant, so the
// row's compare-and-set, the sidecar renames and the audit writer lock interleave across real processes, not one event loop.
// Checked after the commands settle: each committed control write links to one receipt, no
// receipt id repeats, a resume of one version lifts it once, and the row ends in the mode the last committed write set.
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";

const DEPLOYMENT = "multiprocess-stop";
const PROCESSES = 4;
const CASE_MS = 90_000;
const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../../../node_modules/.bin/tsx");

type Command = { readonly op: "stop"; readonly cancelInFlight?: boolean; readonly reason?: string }
  | { readonly op: "resume"; readonly version?: number; readonly current?: true };
interface Outcome { readonly op: string; readonly ok: boolean; readonly status?: number; readonly error?: string; readonly version?: number }
interface Peer { run(commands: readonly Command[], repeat?: number): Promise<Outcome[]>; close(): Promise<void> }

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const CHILD = `
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
const [location, audit, runtimeId, studio] = process.argv.slice(2);
const { StudioDevStore } = await import(pathToFileURL(studio + "/store/dev-store.ts").href);
const { StudioReceiptLog } = await import(pathToFileURL(studio + "/receipts/receipt-log.ts").href);
const { StudioDeploymentStop } = await import(pathToFileURL(studio + "/deployment-stop.ts").href);
const runtime = { deploymentId: "${DEPLOYMENT}", runtimeId, incarnation: "boot-" + runtimeId, revision: 1 };
const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
const log = await StudioReceiptLog.open(audit, () => new Date());
const stop = StudioDeploymentStop.open(location, log);
const ledger = store.revisionLedger;
await ledger.ownership.register(runtime, 300_000);
// Elected in turn, as overlapping revisions are: each peer holds a generation and may write the row.
await ledger.ownership.activate(runtime, Number(store.sqlite.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ?").get(runtime.deploymentId)?.generation ?? 0), 1);
await stop.bindShared(ledger, runtime);
const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
say({ ready: true });
const one = async (command) => {
  try {
    const state = command.op === "stop"
      ? await stop.stop({ by: "operator", reason: command.reason ?? runtimeId, cancelInFlight: command.cancelInFlight === true })
      : await stop.resume({ by: "operator", ...(command.version === undefined ? {} : { version: command.version }), ...(command.current ? { current: true } : {}) });
    return { op: command.op, ok: true, ...(state.version === undefined ? {} : { version: state.version }) };
  } catch (error) {
    return { op: command.op, ok: false, status: Number(error?.status ?? error?.httpStatus ?? 0), error: String(error?.code ?? error?.message ?? error) };
  }
};
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.exit) { await stop.close?.(); await log.close(); store.close(); say({ closed: true }); process.exit(0); }
  while (Date.now() < message.at) await new Promise((resolve) => setTimeout(resolve, 1));
  const outcomes = [];
  for (let round = 0; round < (message.repeat ?? 1); round += 1) for (const command of message.commands) outcomes.push(await one(command));
  say({ outcomes });
}
`;

async function peer(dir: string, location: string, audit: string, runtimeId: string): Promise<Peer> {
  const script = path.join(dir, "stop-peer.mts");
  writeFileSync(script, CHILD);
  const child: ChildProcess = spawn(tsx, [script, location, audit, runtimeId, here], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } });
  let err = "";
  child.stderr!.on("data", (chunk: Buffer) => { err += chunk.toString(); });
  const waiters: Array<(value: Record<string, unknown>) => void> = [];
  let buffer = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      if (line.startsWith("{")) waiters.shift()?.(JSON.parse(line) as Record<string, unknown>);
    }
  });
  const next = () => new Promise<Record<string, unknown>>((resolve, reject) => {
    waiters.push(resolve);
    void exited.then(() => reject(new Error(`peer ${runtimeId} exited: ${err.slice(-2000)}`)));
  });
  await next();
  return {
    run: async (commands, repeat = 1) => {
      const reply = next();
      child.stdin!.write(JSON.stringify({ commands, repeat, at: start }) + "\n");
      return (await reply).outcomes as Outcome[];
    },
    close: async () => {
      if (child.exitCode !== null) return;
      const reply = next().catch(() => undefined);
      child.stdin!.write(JSON.stringify({ exit: true }) + "\n");
      await reply; await exited;
    }
  };
}

let start = 0;
async function deployment() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-multiprocess-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const location = path.join(dir, "studio.sqlite");
  const audit = path.join(dir, "audit.sqlite");
  // The schema is created once before the peers open the file.
  (await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } })).close();
  const peers: Peer[] = [];
  for (let index = 0; index < PROCESSES; index += 1) peers.push(await peer(dir, location, audit, `p${String(index)}`));
  /** Sends each peer its commands; every peer starts them at the same wall-clock instant. */
  const together = async (each: (index: number) => readonly Command[], repeat = 1) => {
    start = Date.now() + 300;
    return await Promise.all(peers.map((item, index) => item.run(each(index), repeat)));
  };
  /** Closes the peers, then reads the row, its operation ledger and the audit from this process. */
  const settle = async () => {
    await Promise.all(peers.map((item) => item.close()));
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
    cleanups.push(() => store.close());
    const log = await StudioReceiptLog.open(audit, () => new Date());
    cleanups.push(() => log.close());
    const row = await store.revisionLedger.readDeploymentControl(DEPLOYMENT);
    const receipts = (await log.list()).receipts.filter((receipt) => receipt.action === "deployment.stop" || receipt.action === "deployment.resume");
    const writes = store.sqlite.prepare("SELECT operation_id, version FROM studio_deployment_control_writes WHERE deployment_id = ?")
      .all(DEPLOYMENT) as { operation_id: string; version: number }[];
    const versions = receipts.map(receipt => {
      const matches = writes.filter(({ operation_id }) => operation_id === receipt.id ||
        (receipt.action === "deployment.stop" && operation_id.slice(0, -37) === receipt.id && operation_id.at(-37) === ":"));
      expect(matches.length).toBeLessThanOrEqual(1);
      return matches[0] === undefined ? undefined : Number(matches[0].version);
    });
    return { row, receipts, versions };
  };
  return { peers, together, settle };
}

/**
 * Each committed write (versions 1..row.version) maps to one receipt. A republish adds the stop instance to its write key.
 * A receipt without a write is a stop that took effect locally while its row writes missed.
 */
function expectOneReceiptPerWrite(state: Awaited<ReturnType<Awaited<ReturnType<typeof deployment>>["settle"]>>) {
  const ids = state.receipts.map((receipt) => receipt.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(state.receipts.filter((_, index) => state.versions[index] === undefined).every((receipt) => receipt.action === "deployment.stop")).toBe(true);
  const written = state.versions.filter((version) => version !== undefined);
  expect(written.every((version) => typeof version === "number")).toBe(true);
  expect([...written].sort((a, b) => a! - b!)).toEqual(Array.from({ length: state.row?.version ?? 0 }, (_, index) => index + 1));
}

describe("deployment stop across processes on one SQLite store", () => {
  it("four processes stopping at once: every request is answered and each committed stop is audited once", async () => {
    const d = await deployment();
    const outcomes = (await d.together(() => [{ op: "stop" }])).flat();
    // Each peer names its own reason; a stop that lost the compare-and-set to a peer is retried, not refused.
    expect(outcomes).toEqual(Array.from({ length: PROCESSES }, () => expect.objectContaining({ ok: true })));
    const state = await d.settle();
    expect(state.row).toMatchObject({ mode: "stopped" });
    expect(state.row!.version).toBeGreaterThanOrEqual(1);
    expect(state.row!.version).toBeLessThanOrEqual(PROCESSES);
    expectOneReceiptPerWrite(state);
  }, CASE_MS);

  it("four processes resuming the same stop version at once: it is lifted once and audited once", async () => {
    const d = await deployment();
    await d.together((index) => index === 0 ? [{ op: "stop" }] : []);
    const outcomes = (await d.together(() => [{ op: "resume", version: 1 }])).flat();
    expect(outcomes.filter((item) => item.ok).length).toBeGreaterThan(0);
    const state = await d.settle();
    expect(state.row).toMatchObject({ mode: "running", version: 2 });
    expect(state.receipts.filter((receipt) => receipt.action === "deployment.resume")).toHaveLength(1);
    expectOneReceiptPerWrite(state);
  }, CASE_MS);

  it("four processes escalating one plain stop at once: each accepted escalation is one committed write, audited once", async () => {
    const d = await deployment();
    await d.together((index) => index === 0 ? [{ op: "stop" }] : []);
    // Each peer names its own reason, so each accepted request is its own write (as two escalations in turn are).
    const accepted = (await d.together(() => [{ op: "stop", cancelInFlight: true }])).flat().filter((item) => item.ok).length;
    expect(accepted).toBeGreaterThan(0);
    const state = await d.settle();
    expect(state.row).toMatchObject({ mode: "emergency", version: 1 + accepted });
    expectOneReceiptPerWrite(state);
  }, CASE_MS);

  it("stops, escalations and resumes interleaved across four processes: every committed write is audited once", async () => {
    const d = await deployment();
    const perPeer = await d.together((index) => index % 2 === 0
      ? [{ op: "stop", cancelInFlight: index === 2 }, { op: "resume", current: true }]
      : [{ op: "resume", current: true }, { op: "stop" }], 6);
    // Every peer has commands accepted, so the writes interleave across processes rather than come from one.
    expect(perPeer.filter((outcomes) => outcomes.some((item) => item.ok))).toHaveLength(PROCESSES);
    // A refusal is the documented 409: a resume whose row has moved on, or a stop retried while a peer's write moved the row.
    for (const item of perPeer.flat().filter((entry) => !entry.ok)) expect(item).toMatchObject({ status: 409 });
    const state = await d.settle();
    // The storm commits more writes than there are peers, so the interleavings above are exercised.
    expect(state.row!.version).toBeGreaterThan(PROCESSES);
    expectOneReceiptPerWrite(state);
    const last = state.receipts.find((receipt) => state.versions[state.receipts.indexOf(receipt)] === state.row?.version);
    expect(last?.action).toBe(state.row?.mode === "running" ? "deployment.resume" : "deployment.stop");
  }, CASE_MS);
});
