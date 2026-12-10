import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { BrainRecall } from "./brain.js";

// All data is runtime-synthetic. No transports, fake latch, fake collector, copied
// recall implementation, or replacement lock. FS observers call the original
// methods; syncBuiltinESMExports also connects the real external core lock.
const synthetic = (): string => [String.fromCharCode(102, 105, 120, 116, 117, 114, 101), randomBytes(18).toString("hex")].join("_");
const goal = "recall the orchard plan";
type Point = "L4" | "L5" | "L6" | "L7";
type Yield = { kind: string; directRecall: boolean; verifiedReady: boolean; phasesComplete: boolean };
type Options = { point?: Point; index?: number; observe?: boolean; needle?: string };

async function scenario(options: Options = {}) {
  const oldEnv = process.env;
  const oldStackLimit = Error.stackTraceLimit;
  const root = await fs.mkdtemp(path.join(tmpdir(), "omega-nt03-release-"));
  const scope = new AsyncLocalStorage<object>();
  const token = {};
  let hook: ReturnType<typeof createHook> | undefined;
  try {
    const modules = (globalThis as { __vitest_worker__?: { moduleCache?: { keys(): Iterable<string>; invalidateDepTree?(ids: string[]): unknown } } }).__vitest_worker__?.moduleCache; if (modules?.invalidateDepTree === undefined) vi.resetModules(); else modules.invalidateDepTree([...modules.keys()].filter((id) => /[/\\]src[/\\]connect[/\\]known-secret-values\.ts$/.test(id))); // A fresh REAL terminal latch, never a production reset: only the registry and the modules that import it load again (19 of 1530), not @omega/core each replay.
    process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
    const core = await import("@omega/core");
    const registry = await import("../connect/known-secret-values.js");
    const bridge = await import("../chat/mcp-bridge.js");
    const { createFileBrain } = await import("./brain-store.js");
    const needle = options.needle ?? synthetic();
    const prefix = synthetic();
    registry.registerHeldSecretValues(Array.from({ length: 4096 }, (_, index) => `${prefix}_${index}`));
    const snapshot = await registry.knownSecretValues();
    expect(snapshot.length === 4096 && !snapshot.includes(needle) && !registry.isHeldSecretAdmissionRefused(),
      "SETUP full real registry excludes runtime needle").toBe(true);

    const dir = path.join(root, "brain");
    const file = path.join(dir, "verified-tree.json");
    const verifiedLock = `${file}.lock`;
    const decompLock = path.join(dir, "decompositions-tree.json.lock");
    const forgedLock = path.join(dir, "forged-org-tools.json.lock");
    await fs.mkdir(dir, { recursive: true });
    const original = JSON.stringify({
      verified: [{ goalKey: core.goalKeyOf(goal), inputHash: core.inputHashOf(goal), output: `ordinary answer ${needle}`,
        certificateKind: "execute", evidence: "society-chat", hits: 0 }], decompositions: []
    }, null, 2) + "\n";
    await fs.writeFile(file, original, { mode: 0o600 });
    const brain = createFileBrain(dir, true);
    const state = {
      active: false, tripped: false, nominal: false, seamError: false,
      verifiedReturned: false, verifiedCleanup: false, decompEntered: false,
      forgedEntered: false, forgedRemoved: false, beforeReturn: false,
      atTrip: "", tripIndex: -1, verifiedBeforeTrip: false
    };
    const trace: Yield[] = [];
    const resources = new Map<number, { kind: string; directRecall: boolean }>();
    const promiseIds = new WeakMap<object, number>();
    let publicPromiseId: number | undefined;

    // Synchronous injection: nothing can write between the byte snapshot and
    // the real admission attempt. Never throw out of an async_hooks callback.
    function trip() {
      if (state.tripped) return;
      state.tripped = true;
      state.tripIndex = trace.length - 1;
      state.verifiedBeforeTrip = state.verifiedReturned;
      try {
        state.atTrip = readFileSync(file, "utf8");
        try {
          bridge.createChatMcpClient({ name: "fixture", command: "never-spawned", env: { FI_API_KEY: needle } }, process.env);
        } catch (error) {
          state.nominal = core.isMcpCredentialAdmissionError(error);
        }
      } catch {
        state.seamError = true;
      }
    }

    if (options.observe !== false) {
      const realRecall = core.FileVerifiedTreeMemory.prototype.recallVerified;
      vi.spyOn(core.FileVerifiedTreeMemory.prototype, "recallVerified").mockImplementation(function (
        this: InstanceType<typeof core.FileVerifiedTreeMemory>, ...args
      ) {
        const answer = realRecall.apply(this, args);
        state.verifiedReturned = true;
        return answer;
      });
      // A lock is entered when its directory is renamed into place (built beforehand with its owner record) and released when the
      // directory, renamed to a tombstone beside it, is removed.
      const realRename = fs.rename;
      const isRelease = (target: string, lock: string): boolean => target.startsWith(`${lock}.`) && target.endsWith(".dead");
      vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
        const result = await realRename(...args);
        if (state.active && scope.getStore() === token) {
          if (String(args[1]) === decompLock) {
            state.decompEntered = true;
            if (options.point === "L5") trip();
          }
          if (String(args[1]) === forgedLock) {
            state.forgedEntered = true;
            if (options.point === "L6") trip();
          }
        }
        return result;
      });
      const realRm = fs.rm;
      vi.spyOn(fs, "rm").mockImplementation(async (...args) => {
        const result = await realRm(...args);
        if (state.active && scope.getStore() === token) {
          if (isRelease(String(args[0]), verifiedLock)) {
            // The real callback has returned and the real removal has finished;
            // withDirectoryLock is STILL awaiting this removal promise.
            state.verifiedCleanup = state.verifiedReturned;
            if (options.point === "L4") trip();
          }
          if (isRelease(String(args[0]), forgedLock)) state.forgedRemoved = true;
        }
        return result;
      });
      syncBuiltinESMExports();
      Error.stackTraceLimit = 64;
      hook = createHook({
        init(id, kind, _trigger, resource) {
          if (!state.active || scope.getStore() !== token) return;
          // Runtime async-resource census, NOT a list of source lines/awaits.
          // Include native callback yields as well as promise continuations.
          const firstProduction = new Error().stack?.split("\n").find((line) =>
            /[/\\](?:brain-store|file-store-lock)\.(?:ts|js):/.test(line));
          const directRecall = firstProduction !== undefined
            && /[/\\]brain-store\.(?:ts|js):/.test(firstProduction)
            && /\bat (?:[\w$.]+\.)?recall \(/.test(firstProduction);
          resources.set(id, { kind, directRecall });
          if (kind === "PROMISE" && resource !== null && typeof resource === "object") promiseIds.set(resource, id);
        },
        before(id) {
          const resource = resources.get(id);
          if (!state.active || resource === undefined) return;
          const event: Yield = { ...resource, verifiedReady: state.verifiedReturned, phasesComplete: state.forgedRemoved };
          trace.push(event);
          // This is the continuation of the final await in PUBLIC recall, not
          // a .then attached by the test after the result has been released.
          if (resource.directRecall && state.forgedRemoved) {
            state.beforeReturn = true;
            if (options.point === "L7") trip();
          }
          if (options.index === trace.length - 1) trip();
        },
        promiseResolve(id) {
          // Stop AT public settlement. Caller/test continuations and work after
          // release cannot inflate the generated schedule or trip the latch.
          if (id === publicPromiseId) state.active = false;
        },
        destroy(id) { resources.delete(id); }
      });
      hook.enable();
    }

    let rejected = false;
    let recalled: BrainRecall = { insights: [], verifiedSolutions: [], decompositions: [], toolNames: [] };
    state.active = true;
    try {
      const pending = scope.run(token, () => brain.recall({ text: goal }));
      publicPromiseId = promiseIds.get(pending);
      try { recalled = await pending; } catch { rejected = true; }
    } finally {
      state.active = false;
      hook?.disable();
    }
    expect(options.observe === false || publicPromiseId !== undefined, "SETUP identifies the real public recall promise").toBe(true);
    expect(!state.seamError, "SETUP fault injection completes without hook errors").toBe(true);
    const finalBytes = readFileSync(file, "utf8");
    const stored = (JSON.parse(finalBytes) as { verified: Array<{ output: string; hits: number; sanitized?: true }> }).verified[0];
    let gateRefused = false;
    let collectorRefused = false;
    if (state.tripped) {
      try { registry.assertHeldSecretAdmission(); } catch (error) { gateRefused = core.isMcpCredentialAdmissionError(error); }
      try { await registry.knownSecretValues(); } catch (error) { collectorRefused = core.isMcpCredentialAdmissionError(error); }
    }
    return {
      trace, recalled, state, rejected,
      terminal: registry.isHeldSecretAdmissionRefused(), gateRefused, collectorRefused,
      releaseSafe: !recalled.verifiedSolutions.some((solution) => solution.artifact.includes(needle)),
      emptyVerified: recalled.verifiedSolutions.length === 0,
      noPostTripWrite: state.tripped && finalBytes === state.atTrip,
      historyPreserved: state.tripped && state.atTrip !== original && state.atTrip.includes(needle)
        && finalBytes === state.atTrip && stored?.hits === 1 && stored.sanitized !== true,
      ordinary: !rejected && finalBytes !== original && finalBytes.includes(needle) && stored?.hits === 1
        && stored.output === `ordinary answer ${needle}` && stored.sanitized !== true
        && recalled.verifiedSolutions.length === 1 && recalled.verifiedSolutions[0]?.goal === goal
        && recalled.verifiedSolutions[0]?.artifact === `ordinary answer ${needle}`,
      locksRemoved: [verifiedLock, decompLock, forgedLock].every((lock) => !existsSync(lock))
    };
  } finally {
    hook?.disable();
    scope.disable();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    Error.stackTraceLimit = oldStackLimit;
    process.env = oldEnv;
    await fs.rm(root, { recursive: true, force: true });
  }
}

type Outcome = Awaited<ReturnType<typeof scenario>>;
function assertRefusal(result: Outcome) {
  expect(result.state.tripped && result.state.nominal && result.terminal && result.gateRefused && result.collectorRefused,
    "SETUP real MCP overflow activates the existing terminal NT03 refusal").toBe(true);
  expect(!result.rejected && result.locksRemoved, "recall stays fail-soft and releases real directory locks").toBe(true);
}

for (const point of ["L4", "L5", "L6", "L7"] as const) {
  it(point, async () => {
    const result = await scenario({ point });
    assertRefusal(result);
    expect(result.state.verifiedBeforeTrip, "SETUP verified recall really completed before the late trip").toBe(true);
    const reached = point === "L4" ? result.state.verifiedCleanup : point === "L5" ? result.state.decompEntered
      : point === "L6" ? result.state.forgedEntered : result.state.beforeReturn && result.state.forgedRemoved;
    expect(reached, "SETUP designated real asynchronous boundary was reached").toBe(true);
    expect.soft(result.releaseSafe, "late terminal refusal never releases the runtime needle").toBe(true);
    expect.soft(result.emptyVerified, "late terminal refusal takes the empty verified fail-soft path").toBe(true);
    expect.soft(result.noPostTripWrite, "late terminal refusal never changes verified history after the trip").toBe(true);
  }, 60_000);
}

it("L8", async () => {
  const needle = synthetic();
  const today = await scenario({ observe: false, needle });
  const observed = await scenario({ needle });
  expect(today.ordinary && observed.ordinary && !today.terminal && !observed.terminal,
    "ordinary recall returns the exact existing verified content and hit count").toBe(true);
  expect(JSON.stringify(today.recalled) === JSON.stringify(observed.recalled),
    "the no-trip scheduling seam preserves the entire current public result").toBe(true);
  expect(observed.trace.length > 0 && observed.state.beforeReturn && observed.locksRemoved,
    "SETUP no-trip control observes yields through the final public continuation").toBe(true);
}, 60_000);

it("L9", async () => {
  const result = await scenario({ point: "L4" });
  assertRefusal(result);
  expect(result.state.verifiedBeforeTrip && result.state.verifiedCleanup && result.historyPreserved,
    "a write completed before refusal remains byte-identical; no history repair is claimed").toBe(true);
}, 60_000);

// Discover once during collection so every observed yield gets its own budget.
// scenario restores its real hooks, module spies and environment before registration.
const discoveryStarted = Date.now();
const needle = synthetic();
const today = await scenario({ observe: false, needle });
const control = await scenario({ needle });
const discoveryDurationMs = Date.now() - discoveryStarted;

it.sequential("L10 control", () => {
  expect(today.ordinary && control.ordinary && JSON.stringify(today.recalled) === JSON.stringify(control.recalled),
    "SETUP generated no-trip control equals current public recall").toBe(true);
  expect(control.trace.length > 0 && control.state.beforeReturn,
    "SETUP generated inventory includes the last public continuation").toBe(true);
  console.info("NT03_L10_DISCOVERY " + JSON.stringify({ durationMs: discoveryDurationMs, yields: control.trace.length }));
}, 60_000);

// The member list is generated exclusively by actually reached async hooks.
// Each replay uses a fresh real registry and the same filesystem shape. No
// hardcoded await count, source-line table, or production implementation copy.
const members = control.trace.map((event, index) => ({ index, kind: event.kind,
  verifiedReady: event.verifiedReady, phasesComplete: event.phasesComplete, directRecall: event.directRecall }));
const outcomes: Array<{ index: number; reached: boolean; verifiedBeforeTrip: boolean; releaseSafe: boolean; noPostTripWrite: boolean }> = [];
for (const { index } of members) {
  it.sequential(`L10 yield ${index}`, async () => {
    const result = await scenario({ index, needle });
    assertRefusal(result);
    const reached = result.state.tripIndex === index;
    expect(reached, "SETUP generated replay reaches its selected yield").toBe(true);
    expect(JSON.stringify(result.trace.slice(0, index + 1)) === JSON.stringify(control.trace.slice(0, index + 1)),
      "SETUP generated replay matches the observed prefix through injection").toBe(true);
    outcomes.push({ index, reached, verifiedBeforeTrip: result.state.verifiedBeforeTrip,
      releaseSafe: result.releaseSafe, noPostTripWrite: result.noPostTripWrite });
    // Separate soft assertions keep every generated index observable even when
    // the predecessor releases late. Messages contain indices, never fixtures.
    expect.soft(result.releaseSafe && result.emptyVerified,
      `L10 yield ${index}: terminal refusal releases no pre-trip verified result`).toBe(true);
    expect.soft(result.noPostTripWrite,
      `L10 yield ${index}: terminal refusal permits no post-trip verified write`).toBe(true);
  }, 60_000);
}

it.sequential("L10 exhaustiveness", () => {
  expect(outcomes.length === members.length && outcomes.every((entry) => entry.reached),
    "SETUP every dynamically discovered yield was replayed exactly once").toBe(true);
  expect(outcomes.map((entry) => entry.index), "every discovered index occurs once in discovery order")
    .toEqual(members.map((member) => member.index));
  console.info("NT03_L10_SCHEDULE " + JSON.stringify({ rule: "all async-resource before events in recall scope before public promise settlement", members, outcomes }));
}, 60_000);
