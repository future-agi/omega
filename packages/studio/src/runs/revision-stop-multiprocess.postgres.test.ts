// Several Node processes share one Postgres schema (the control row, its operation ledger and the cancellation ledger), each
// with its own SQLite file, stop files and audit, its own runtime and its own StudioDeploymentStop bound to the shared row. Every process starts its commands at the same instant, so the
// row's compare-and-set and the per-process audits interleave across real processes and pools, not one event loop.
// Checked after the commands settle: each committed control write is audited exactly once (across all the audits) under its
// own operation id, no
// receipt id repeats, a resume of one version lifts it once, and the row ends in the mode the last committed write set. Runs
// only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import { openPostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;

const DEPLOYMENT = "multiprocess-stop";
const PROCESSES = 4;
const CASE_MS = 90_000;
const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../../../../node_modules/.bin/tsx");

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
const [location, audit, runtimeId, studio, url, schema, generation] = process.argv.slice(2);
const { openPostgresRevisionLedger } = await import(pathToFileURL(studio + "/store/revision-ledger.ts").href);
const { StudioReceiptLog } = await import(pathToFileURL(studio + "/receipts/receipt-log.ts").href);
const { StudioDeploymentStop } = await import(pathToFileURL(studio + "/deployment-stop.ts").href);
const runtime = { deploymentId: "${DEPLOYMENT}", runtimeId, incarnation: "boot-" + runtimeId, revision: 1 };
const ledger = await openPostgresRevisionLedger(url, { schema });
const log = await StudioReceiptLog.open(audit, () => new Date());
const stop = StudioDeploymentStop.open(location, log);
await ledger.ownership.register(runtime, 300_000);
// Elected in turn, as overlapping revisions are: each peer holds a generation and may write the row.
await ledger.ownership.activate(runtime, Number(generation), 1);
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
  if (message.exit) { await stop.close?.(); await log.close(); await ledger.close(); say({ closed: true }); process.exit(0); }
  while (Date.now() < message.at) await new Promise((resolve) => setTimeout(resolve, 1));
  const outcomes = [];
  for (let round = 0; round < (message.repeat ?? 1); round += 1) for (const command of message.commands) outcomes.push(await one(command));
  say({ outcomes });
}
`;

async function peer(dir: string, location: string, audit: string, runtimeId: string, schema: string, generation: number): Promise<Peer> {
  const script = path.join(dir, "stop-peer.mts");
  writeFileSync(script, CHILD);
  const child: ChildProcess = spawn(tsx, [script, location, audit, runtimeId, path.resolve(here, ".."), url!, schema, String(generation)], { stdio: ["pipe", "pipe", "pipe"] });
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
let serial = 0;
async function deployment() {
  serial += 1;
  const schema = `omega_stop_multiprocess_${String(process.pid)}_${String(serial)}`;
  await dropPostgresStudioRunStoreSchema(url!, schema);
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-multiprocess-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  // The schema is created once before the peers open it.
  await (await openPostgresRevisionLedger(url!, { schema })).close();
  const audits = Array.from({ length: PROCESSES }, (_, index) => path.join(dir, `audit-${String(index)}.sqlite`));
  const peers: Peer[] = [];
  for (let index = 0; index < PROCESSES; index += 1) {
    peers.push(await peer(dir, path.join(dir, `studio-${String(index)}.sqlite`), audits[index]!, `p${String(index)}`, schema, index));
  }
  /** Sends each peer its commands; every peer starts them at the same wall-clock instant. */
  const together = async (each: (index: number) => readonly Command[], repeat = 1) => {
    start = Date.now() + 300;
    return await Promise.all(peers.map((item, index) => item.run(each(index), repeat)));
  };
  /** Closes the peers, then reads the row, its operation ledger and the audit from this process. */
  const settle = async () => {
    await Promise.all(peers.map((item) => item.close()));
    const ledger = await openPostgresRevisionLedger(url!, { schema });
    cleanups.push(() => ledger.close());
    const receipts = [];
    for (const audit of audits) {
      const log = await StudioReceiptLog.open(audit, () => new Date());
      try { receipts.push(...(await log.list()).receipts.filter((receipt) => receipt.action === "deployment.stop" || receipt.action === "deployment.resume")); }
      finally { log.close(); }
    }
    const row = await ledger.readDeploymentControl(DEPLOYMENT);
    const sql = await openPostgresPool(url!, schema, 1);
    cleanups.push(() => sql.end());
    const { rows: writes } = await sql.query<{ operation_id: string; version: string }>(
      "SELECT operation_id, version FROM studio_deployment_control_writes WHERE deployment_id = $1", [DEPLOYMENT]);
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

describe.skipIf(url === undefined)("deployment stop across processes on one Postgres schema", () => {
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
