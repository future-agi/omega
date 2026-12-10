// C-HOST-CANCEL (ledger L10a; fi-security L10 "close during a pending startup leaves no live worker and no ready event
// after close"). A host stop revokes every pending start synchronously; close joins that start and the actual exit of
// any child it produced, even with no current worker. The fixture worker holds its ready notice behind a file barrier,
// so the start is genuinely pending (forked, not ready) when close runs. A second barrier holds the worker's reply to the
// host's post-spawn session env send, so close can land after the spawn returned and before the host publishes it.
import { type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";
import { spawnStudioWorker } from "./spawn.js";

interface FixtureReport {
  readonly pid: number;
  readonly events: readonly { readonly name: string }[];
}
type SpawnOptions = Parameters<typeof spawnStudioWorker>[0];

const fixture = fileURLToPath(new URL("./caller-guard-launch.fixture.mjs", import.meta.url));
const roots: string[] = [];
const children: ChildProcess[] = [];
const hosts: StudioWorkerHost[] = [];
const pids: number[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const pid of pids.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-cg-hostlife-")));
  roots.push(root);
  return root;
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function until(predicate: () => boolean, ms: number, label: string): Promise<void> {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`timed out waiting: ${label}`);
    await sleep(20);
  }
}
function env(root: string, hold: string, holdEnv?: string): NodeJS.ProcessEnv {
  return { HOME: root, TMPDIR: root, CALLER_GUARD_REPORT_DIR: root, CALLER_GUARD_HOLD: hold, ...(holdEnv === undefined ? {} : { CALLER_GUARD_HOLD_ENV: holdEnv }) };
}
function reports(root: string): FixtureReport[] {
  return readdirSync(root).filter((name) => name.startsWith("worker-") && name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(path.join(root, name), "utf8")) as FixtureReport);
}
function readReport(root: string, pid: number): FixtureReport {
  return JSON.parse(readFileSync(path.join(root, `worker-${pid}.json`), "utf8")) as FixtureReport;
}
function holding(root: string): FixtureReport | undefined {
  return reports(root).find((item) => item.events.some((event) => event.name === "holding") && !item.events.some((event) => event.name === "ready-sent"));
}
/** A worker other than `except` that loaded and is holding its reply to the host's session env send. */
function envHolding(root: string, except: number): FixtureReport | undefined {
  return reports(root).find((item) => item.pid !== except && item.events.some((event) => event.name === "env-holding"));
}
/** The SAME assertion for ON and OFF: once close has settled, the pending start left no live worker and never became ready. */
function lateStartViolations(report: FixtureReport): string[] {
  const violations: string[] = [];
  if (alive(report.pid)) violations.push("worker alive after close");
  if (report.events.some((event) => event.name === "ready-sent")) violations.push("ready after close");
  return violations;
}
async function startHost(root: string, hold: string, holdEnv?: string): Promise<{ readonly host: StudioWorkerHost; readonly kinds: string[] }> {
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root }, root, workerEntry: fixture, typescript: { loader: "none", execArgv: [] }, env: env(root, hold, holdEnv), graceMs: 0
  });
  hosts.push(host);
  const kinds: string[] = [];
  host.subscribe((record) => { kinds.push(record.event.kind); });
  return { host, kinds };
}

describe("C-HOST-CANCEL: no startup succeeds after close", () => {
  it("C-HOST-CANCEL close during a pending replacement start revokes it, joins its actual exit, and nothing is ready after close", async () => {
    const root = scratch();
    const hold = path.join(root, "hold");
    const { host, kinds } = await startHost(root, hold);
    writeFileSync(hold, "");
    const reloading = host.reload(["entry.mjs"]);
    void reloading.catch(() => undefined);
    await until(() => holding(root) !== undefined, 15_000, "replacement worker forked and holding");
    const pending = holding(root)!;
    pids.push(pending.pid);
    const before = kinds.length;
    await host.close();
    expect(lateStartViolations(readReport(root, pending.pid)), "immediately after close settles").toEqual([]);
    rmSync(hold, { force: true });
    await sleep(400);
    expect(lateStartViolations(readReport(root, pending.pid)), "after the barrier is released").toEqual([]);
    expect(kinds.slice(before), "no reloaded/failed/ready event after close").toEqual([]);
    expect(host.info().state).toBe("stopped");
    await reloading.catch(() => undefined);
  }, 40_000);

  it("C-HOST-CANCEL close during a pending crash restart (no current worker) joins the restart and its exit", async () => {
    const root = scratch();
    const hold = path.join(root, "hold");
    const { host, kinds } = await startHost(root, hold);
    const first = host.info().pid!;
    writeFileSync(hold, "");
    process.kill(first, "SIGKILL");
    await until(() => holding(root) !== undefined, 15_000, "crash restart forked and holding");
    const pending = holding(root)!;
    pids.push(pending.pid);
    const before = kinds.length;
    await host.close();
    expect(lateStartViolations(readReport(root, pending.pid))).toEqual([]);
    rmSync(hold, { force: true });
    await sleep(400);
    expect(lateStartViolations(readReport(root, pending.pid))).toEqual([]);
    expect(kinds.slice(before)).toEqual([]);
  }, 40_000);

  it("C-HOST-CANCEL close during the replacement start's post-spawn session env send publishes nothing and leaves the host stopped", async () => {
    const root = scratch();
    const hold = path.join(root, "hold");
    const holdEnv = path.join(root, "hold-env");
    const { host, kinds } = await startHost(root, hold, holdEnv);
    const first = host.info().pid!;
    // A non-empty session env (answered at once: the env barrier does not exist yet). Every later start sends it to its
    // new worker after the spawn returns; the fixture never asks for secrets, so that send is the only env call it gets.
    await host.applySessionEnv({ KI09_FAKE_SESSION_KEY: "KI09_FAKE_VALUE" });
    let published = 0;
    host.onProject(() => { published += 1; });
    writeFileSync(holdEnv, "");
    const reloading = host.reload(["entry.mjs"]);
    void reloading.catch(() => undefined);
    await until(() => envHolding(root, first) !== undefined, 15_000, "replacement worker loaded and holding its env reply");
    const pending = envHolding(root, first)!;
    pids.push(pending.pid);
    const beforeEvents = kinds.length;
    const beforeProjects = published;
    await host.close();
    // The window was hit: the held env reply left only when close's shutdown call arrived, so close began first.
    const names = readReport(root, pending.pid).events.map((event) => event.name);
    expect(names.slice(names.indexOf("env-holding")), "env answered only after close sent shutdown").toEqual(["env-holding", "env", "shutdown"]);
    expect(host.info().state, "the host stays stopped").toBe("stopped");
    expect(host.info().pid, "no current worker after close").toBeNull();
    expect(kinds.slice(beforeEvents), "no reloaded/failed event after close").toEqual([]);
    expect(published - beforeProjects, "no project published after close").toBe(0);
    expect(alive(pending.pid), "the replacement worker is gone").toBe(false);
    await reloading;
    // A later reload forks nothing. The barrier goes first, so a host that wrongly left "stopped" can still be closed.
    rmSync(holdEnv, { force: true });
    const count = reports(root).length;
    await host.reload(["entry.mjs"]);
    await sleep(200);
    expect(reports(root).length, "no worker forked by a reload after close").toBe(count);
  }, 40_000);

  it("C-HOST-CANCEL a stopped host starts nothing, and repeated close settles", async () => {
    const root = scratch();
    const hold = path.join(root, "hold");
    const { host } = await startHost(root, hold);
    const first = host.close();
    const second = host.close();
    await Promise.all([first, second]);
    const count = reports(root).length;
    await host.reload(["entry.mjs"]);
    await host.applySessionEnv({ KI09_FAKE_AFTER_CLOSE: "KI09_FAKE_VALUE" });
    await sleep(200);
    expect(reports(root).length).toBe(count);
  }, 30_000);

  it("C-HOST-CANCEL positive: an unclosed pending start becomes ready, loads, and closes and reaps normally", async () => {
    const root = scratch();
    const hold = path.join(root, "hold");
    const { host } = await startHost(root, hold);
    writeFileSync(hold, "");
    const reloading = host.reload(["entry.mjs"]);
    await until(() => holding(root) !== undefined, 15_000, "replacement worker holding");
    const pending = holding(root)!;
    pids.push(pending.pid);
    rmSync(hold, { force: true });
    await reloading;
    expect(host.info().generation).toBe(2);
    expect(host.info().state).toBe("ready");
    expect(host.info().pid).toBe(pending.pid);
    expect(readReport(root, pending.pid).events.map((event) => event.name)).toEqual(expect.arrayContaining(["ready-sent", "load"]));
    await host.close();
    expect(alive(pending.pid)).toBe(false);
  }, 40_000);

  it("C-HOST-CANCEL OFF control: a start whose signal is never revoked becomes ready after the stop point, and the SAME assertion fails", async () => {
    const root = scratch();
    const hold = path.join(root, "hold");
    writeFileSync(hold, "");
    const unrevoked = new AbortController();
    const start = spawnStudioWorker({
      entry: fixture, target: { kind: "project", path: root }, typescript: { loader: "none", execArgv: [] }, timeoutMs: 15_000, env: env(root, hold),
      generationId: "2", signal: unrevoked.signal, sessionRevision: 0
    } as unknown as SpawnOptions, () => undefined);
    await until(() => holding(root) !== undefined, 15_000, "OFF start holding");
    const pending = holding(root)!;
    pids.push(pending.pid);
    // The stop point: a host without the revocation seam would return from close here.
    rmSync(hold, { force: true });
    const worker = await start;
    children.push(worker.child);
    expect(lateStartViolations(readReport(root, pending.pid))).toEqual(expect.arrayContaining(["worker alive after close", "ready after close"]));
    expect(existsSync(hold)).toBe(false);
  }, 40_000);
});
