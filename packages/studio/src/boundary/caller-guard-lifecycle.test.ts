// C-LIFECYCLE (FS-04; D2 lifecycleSemantics; GuardedPublication). Each scenario runs the BUILT lifecycle and
// guarded channel in a disposable child process whose only stand-in is the bootstrap itself: the child defines
// the protected-worker marker exactly as worker-main.ts does and hands the real seam a recording broker stub.
// That simulated bootstrap is test-only and never shipped. One scenario per process: the seam is one-shot.
// OFF controls swap in a faulty state-check actuator; the SAME assertion must then fail.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { spawnChild } from "../../e2e/run-child.js";

const DIST = fileURLToPath(new URL("../../dist", import.meta.url));
const REPO = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));
const scratches: string[] = [];
afterEach(() => { for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const CHILD = String.raw`
import { pathToFileURL } from "node:url";
const [distRoot, scenario, mode, projectRoot, runtimeRoot] = process.argv.slice(2);
const capability = Object.freeze(Object.create(null));
Object.defineProperty(process, Symbol.for("omega.studio.protected-worker/v1"),
  { value: Object.freeze((candidate) => candidate === capability), configurable: false, writable: false, enumerable: false });
const bridge = await import(pathToFileURL(distRoot + "/boundary/private-runtime-bridge.js").href);
const { createLifecycle } = await import(pathToFileURL(distRoot + "/boundary/lifecycle.js").href);
const { createGuardedChannel } = await import(pathToFileURL(distRoot + "/boundary/guarded-channel.js").href);
const events = [];
let phase = "bootstrap", activated, denied, yielded, surface;
const broker = Object.freeze({
  generationId: "7", runtimeRoot,
  phase: () => phase, projectRoot: () => activated,
  activateProject(root) { events.push("broker.activate"); activated = root; phase = "project"; },
  deny(cause) { events.push("broker.deny:" + cause); denied = cause; }, denied: () => denied,
  locate() { throw new Error("unused"); }, readVerified() { throw new Error("unused"); },
  hookSurfaceChange: () => surface,
  yieldBoundary(name) { if (yielded === undefined) events.push("broker.yield:" + name); yielded = name; },
  boundaryStatus: () => (yielded === undefined ? "PROTECTED" : "BOUNDARY_YIELDED"), loads: () => 0
});
const packet = Object.freeze({ schema: "omega-studio-bootstrap/v1", generation: 7, admittedRoots: Object.freeze([projectRoot, runtimeRoot]),
  installedRuntimeDir: runtimeRoot, permittedStartupTokens: Object.freeze([]), hookFreeze: true, inspect: false });
const cap = bridge.openBootstrapSeam(Object.freeze({ capability, packet, broker, hookProfile: "freeze" }));
const real = createLifecycle(cap);
// Faulty test-only actuators (OFF): a continuation that is not rechecked, a reservation that is not exclusive.
const lifecycle = mode !== "faulty" ? real : Object.freeze({ ...real,
  afterAwait: (ticket, states, pending) => pending,
  reserveLoad: (request) => { try { return real.reserveLoad(request); } catch { return first; } } });
let first;
const codeOf = (action) => { try { action(); return "ok"; } catch (error) { return error?.code ?? "error"; } };
const settle = async (pending) => { try { await pending; return "ok"; } catch (error) { return error?.code ?? "error"; } };
const LOADING = ["POLICY_ACTIVE", "PROJECT_LOADING"];
const results = {};
real.startPending(false);
real.startReturned();
if (scenario === "double-reserve") {
  first = lifecycle.reserveLoad("load-1");
  results.second = codeOf(() => lifecycle.reserveLoad("load-2"));
  results.state = real.view().state;
} else if (scenario === "close-during-await" || scenario === "reject-during-await") {
  const ticket = lifecycle.reserveLoad("load-1");
  lifecycle.activate(ticket, packet);
  lifecycle.beginProjectLoad(ticket);
  let release; let reject;
  const barrier = new Promise((resolve, fail) => { release = resolve; reject = fail; });
  let lateVictim = 0;
  const pending = lifecycle.afterAwait(ticket, LOADING, barrier).then(() => { lateVictim += 1; });
  const close = lifecycle.beginClose("shutdown");
  if (scenario === "close-during-await") release("value"); else reject(Object.assign(new Error("user rejection"), { code: "USER_ERROR" }));
  results.continuation = await settle(pending);
  results.dispatch = codeOf(() => lifecycle.dispatch(ticket, () => { lateVictim += 1; }));
  results.commit = codeOf(() => lifecycle.commitLoaded(ticket, {}));
  results.reserveAfterClose = codeOf(() => real.reserveLoad("load-2"));
  results.lateVictim = lateVictim;
  await real.drain(close);
  real.confirmExit(true);
  results.state = real.view().state;
} else if (scenario === "foreign-packet") {
  const ticket = lifecycle.reserveLoad("load-1");
  results.activate = codeOf(() => lifecycle.activate(ticket, { ...packet }));
  results.state = real.view().state;
} else if (scenario === "missing-root") {
  const ticket = lifecycle.reserveLoad("load-1");
  results.activate = codeOf(() => lifecycle.activate(ticket, packet));
  results.state = real.view().state;
  results.dispatch = codeOf(() => lifecycle.dispatch(ticket, () => undefined));
} else if (scenario === "positive") {
  const ticket = lifecycle.reserveLoad("load-1");
  lifecycle.activate(ticket, packet);
  lifecycle.beginProjectLoad(ticket);
  results.awaited = await lifecycle.afterAwait(ticket, LOADING, Promise.resolve(41));
  results.dispatched = lifecycle.dispatch(ticket, () => 42);
  results.committed = lifecycle.commitLoaded(ticket, { project: "usable" });
  results.serving = codeOf(() => real.assertServing());
  results.request = real.ticketRequest(ticket);
  const close = real.beginClose("shutdown");
  await real.drain(close);
  real.confirmExit(true);
  results.state = real.view().state;
} else if (scenario === "forged-ticket") {
  lifecycle.reserveLoad("load-1");
  results.assert = codeOf(() => lifecycle.assertLive(Object.freeze(Object.create(null)), LOADING));
  results.dispatchCalled = false;
  results.dispatch = codeOf(() => lifecycle.dispatch({}, () => { results.dispatchCalled = true; }));
} else if (scenario === "hook-yield") {
  const ticket = lifecycle.reserveLoad("load-1");
  lifecycle.activate(ticket, packet);
  surface = "Module._load";
  results.first = codeOf(() => lifecycle.assertLive(ticket, LOADING));
  surface = undefined;
  results.sticky = codeOf(() => lifecycle.assertLive(ticket, LOADING));
  results.status = real.view().boundaryStatus;
} else if (scenario === "send-gate") {
  const sent = []; const listeners = [];
  const raw = { send(message, callback) { sent.push(message); callback?.(null); return true; }, on(event, listener) { listeners.push(listener); }, off() {} };
  const channel = createGuardedChannel(cap, raw);
  channel.on("message", () => undefined);
  const deliver = (id, m) => listeners[0]({ p: "omega-studio-ipc/1", t: "call", id, m, d: {} });
  const ok = (id) => channel.send({ p: "omega-studio-ipc/1", t: "ok", id, d: "result" }, () => undefined);
  deliver(1, "run"); ok(1);
  deliver(6, "readBridgeHistory"); ok(6);
  channel.send({ p: "omega-studio-ipc/1", t: "note", m: "ready", d: {} }, () => undefined);
  const ticket = real.reserveLoad("load-1"); real.activate(ticket, packet); real.beginProjectLoad(ticket); real.commitLoaded(ticket, {});
  channel.publication.beforeSuccess("load-1", ticket);
  deliver(2, "run"); ok(2);
  const close = real.beginClose("shutdown");
  deliver(3, "run"); ok(3);
  let callError = null;
  channel.send({ p: "omega-studio-ipc/1", t: "call", id: 9, m: "event", d: {} }, (error) => { callError = error?.code ?? null; });
  deliver(4, "shutdown"); ok(4);
  await real.drain(close);
  channel.publication.beforeShutdownAck(close);
  deliver(5, "shutdown"); ok(5);
  results.callError = callError;
  results.sent = sent.map((frame) => ({ t: frame.t, id: frame.id ?? null, code: frame.e?.code ?? null }));
}
process.stdout.write(JSON.stringify({ scenario, mode, events, results }));
`;

type Outcome = { scenario: string; mode: string; events: string[]; results: Record<string, unknown> };
async function run(scenario: string, mode: "real" | "faulty" = "real", missingRoot = false): Promise<Outcome> {
  if (!existsSync(path.join(DIST, "boundary", "lifecycle.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-lifecycle-")));
  scratches.push(dir);
  const child = path.join(dir, "lifecycle-child.mjs");
  writeFileSync(child, CHILD);
  const projectRoot = missingRoot ? path.join(dir, "absent-project") : dir;
  const result = await spawnChild(process.execPath, [child, DIST, scenario, mode, projectRoot, REPO], {
    encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir }
  });
  if (result.error !== undefined || result.status !== 0) throw new Error(`SETUP_FAILURE: lifecycle child status ${String(result.status)}: ${result.stderr.slice(-400)}`);
  return JSON.parse(result.stdout) as Outcome;
}
/** A finished run as a function that returns its outcome or throws its failure, so a throw assertion sees either. */
async function settled(pending: Promise<Outcome>): Promise<() => Outcome> {
  try {
    const outcome: Outcome = await pending;
    return (): Outcome => outcome;
  } catch (error: unknown) {
    return (): Outcome => { throw error; };
  }
}
/** SAME assertion for ON and OFF: once closing, no continuation, dispatch or commit runs. */
function expectTerminalDominates(outcome: Outcome): void {
  expect(outcome.results["continuation"]).toBe("STALE_GENERATION");
  expect(outcome.results["dispatch"]).toBe("STALE_GENERATION");
  expect(outcome.results["commit"]).toBe("STALE_GENERATION");
  expect(outcome.results["lateVictim"]).toBe(0);
}

describe("C-LIFECYCLE terminal-dominant worker lifecycle", () => {
  it("synchronous reservation is the linearization point: a second load refuses before any await", async () => {
    const outcome = await run("double-reserve");
    expect(outcome.results).toEqual({ second: "DUPLICATE_LOAD", state: "POLICY_PREPARING" });
    const faulty = await settled(run("double-reserve", "faulty"));
    expect(() => expect(faulty().results["second"]).toBe("DUPLICATE_LOAD")).toThrow();
  });

  it("close during a pending await: success and rejection continuations, dispatch and commit are refused; no late victim", async () => {
    for (const scenario of ["close-during-await", "reject-during-await"]) {
      const outcome = await run(scenario);
      expectTerminalDominates(outcome);
      expect(outcome.results["reserveAfterClose"]).toBe("STALE_GENERATION");
      expect(outcome.results["state"]).toBe("CLOSED");
      expect(outcome.events).toContain("broker.deny:shutdown");
    }
    const faulty = await settled(run("close-during-await", "faulty"));
    expect(() => expectTerminalDominates(faulty())).toThrow();
  });

  it("activation accepts only this worker's own packet and a canonical project root, with no partial activation", async () => {
    const foreign = await run("foreign-packet");
    expect(foreign.results).toEqual({ activate: "POLICY_INVALID", state: "FAILED" });
    expect(foreign.events).not.toContain("broker.activate");
    const missing = await run("missing-root", "real", true);
    expect(missing.results["activate"]).toBe("POLICY_INVALID");
    expect(missing.results["state"]).toBe("FAILED");
    expect(missing.results["dispatch"]).toBe("STALE_GENERATION");
    expect(missing.events).not.toContain("broker.activate");
    expect(missing.events).toContain("broker.deny:failure");
  });

  it("positive: one admitted ACTIVE load commits, serves and closes cleanly", async () => {
    const outcome = await run("positive");
    expect(outcome.results).toEqual({ awaited: 41, dispatched: 42, committed: { project: "usable" }, serving: "ok", request: "load-1", state: "CLOSED" });
    expect(outcome.events).toEqual(["broker.activate", "broker.deny:shutdown"]);
  });

  it("forged tickets carry no authority and never reach the action", async () => {
    expect((await run("forged-ticket")).results).toEqual({ assert: "NO_WORKER_AUTHORITY", dispatchCalled: false, dispatch: "NO_WORKER_AUTHORITY" });
  });

  it("a changed hook surface marks BOUNDARY_YIELDED before the next step and stays yielded", async () => {
    const outcome = await run("hook-yield");
    expect(outcome.results).toEqual({ first: "BOUNDARY_YIELDED", sticky: "BOUNDARY_YIELDED", status: "BOUNDARY_YIELDED" });
    expect(outcome.events).toContain("broker.yield:Module._load");
  });

  it("the actual IPC send is gated: no success before ready-load, none after close, shutdown ack only after drain", async () => {
    const outcome = await run("send-gate");
    expect(outcome.results["callError"]).toBe("STALE_GENERATION");
    expect(outcome.results["sent"]).toEqual([
      { t: "err", id: 1, code: "POLICY_DENIED" },
      { t: "err", id: 6, code: "POLICY_DENIED" },
      { t: "note", id: null, code: null },
      { t: "ok", id: 2, code: null },
      { t: "err", id: 3, code: "STALE_GENERATION" },
      { t: "err", id: 4, code: "STALE_GENERATION" },
      { t: "ok", id: 5, code: null }
    ]);
  });
});
