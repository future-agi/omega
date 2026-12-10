import { describe, expect, it, vi } from "vitest";
import { createSessionTaskScope, SESSION_TASK_NOT_DISPATCHED } from "./session-task-scope.js";
import { SessionWorkspaceError, type WorkspaceTaskContainment, type WorkspaceTaskExecutionScope } from "./session-workspace.js";
import type { SandboxExecInput, SandboxExecResult } from "./types.js";

const scopeId = "guarded-task-fixture";

async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Guarded containment fixture deadline exceeded.")), 2_000);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

function executionResult(): SandboxExecResult {
  return { exitCode: 0, stdout: "", stderr: "", durationMs: 0, timedOut: false, truncated: false,
    evidence: { command: ["fixture"], cwd: "/fixture", exitCode: 0, durationMs: 0, metadata: {} } };
}

type ControlCall = { action: string; execId?: string };
async function fixture(cleanup = false) {
  const calls: ControlCall[] = [];
  const order: string[] = [];
  const executions: SandboxExecInput[] = [];
  const hooks = {
    inspect: async (): Promise<void> => {},
    control: async (_call: ControlCall): Promise<void> => {}, prepare: undefined as ((call: ControlCall) => Promise<void>) | undefined,
    execute: async (_request: SandboxExecInput): Promise<SandboxExecResult> => executionResult(),
    contained: true,
    processGroups: 7,
  };
  const inspect = async (): Promise<void> => { order.push("inspect"); await deadline(hooks.inspect()); };
  const inspectCleanup = async (): Promise<void> => { order.push("inspect-cleanup"); await deadline(hooks.inspect()); };
  const scope = await deadline(createSessionTaskScope({
    workspace: { id: "workspace-fixture", providerId: "local", rootDir: "/fixture", createdAt: "2026-01-01T00:00:00.000Z" },
    scopeId, defaultTimeoutMs: 5_000, inspect, controlGate: true,
    ...(cleanup ? { inspectCleanup } : {}),
    execute: async request => { executions.push(request); return deadline(hooks.execute(request)); },
    control: async (_script, stdin, gate, onDispatch) => {
      const call = JSON.parse(stdin) as ControlCall; if (hooks.prepare) await deadline(hooks.prepare(call));
      if (gate && !gate()) return SESSION_TASK_NOT_DISPATCHED; onDispatch?.(); calls.push(call); order.push(`control:${call.action}`);
      await deadline(hooks.control(call));
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, fenced: false, contained: hooks.contained, processGroups: hooks.processGroups }), truncated: false };
    },
  }));
  calls.length = 0; order.length = 0;
  return { scope, calls, order, executions, hooks };
}

function guarded(scope: WorkspaceTaskExecutionScope, assertCurrent: () => void): Promise<WorkspaceTaskContainment> {
  const containWithAuthority = scope.containWithAuthority;
  expect(typeof containWithAuthority === "function", "guarded containment capability exists").toBe(true);
  if (!containWithAuthority) throw new Error("Guarded containment capability is missing.");
  return deadline(containWithAuthority.call(scope, assertCurrent));
}

function refusal(result: WorkspaceTaskContainment, proof: "proved" | "unknown" = "unknown", groups = 0): void {
  expect(result.scopeId === scopeId, "refusal retains the real scope identity").toBe(true);
  expect(result.contained === false && result.reason === "authority_revoked", "refusal resolves the fixed authority result").toBe(true);
  expect(result.containment === proof && result.processGroups === groups, "refusal carries only verified containment proof").toBe(true);
  expect(Number.isFinite(Date.parse(result.checkedAt)) && result.checkedAt.endsWith("Z"), "refusal includes an ISO timestamp").toBe(true);
  expect(Object.keys(result).sort().join(",") === "checkedAt,contained,containment,processGroups,reason,scopeId", "refusal has only public result fields").toBe(true);
}

function controlsAreAdjacentToGuards(order: readonly string[]): boolean {
  return order.every((event, index) => !event.startsWith("control:") || order[index - 1] === "guard");
}

describe("guarded task-scope containment", () => {
  it.each([{ id: "T1a", cleanup: false }, { id: "T1b", cleanup: true }])("$id", async row => {
    const f = await fixture(row.cleanup);
    const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    let current = true; let checks = 0;
    f.hooks.inspect = async () => { entered.resolve(); await deadline(release.promise); };
    const pending = guarded(f.scope, () => { checks++; if (!current) throw undefined; });
    try {
      await deadline(entered.promise);
      current = false; release.resolve();
      refusal(await deadline(pending));
      expect(f.calls.length === 0, "T1 no command is dispatched after inspection revocation").toBe(true);
      expect(checks === 3, "T1 authority is checked before and after the inspection await").toBe(true);
      expect(f.order.includes(row.cleanup ? "inspect-cleanup" : "inspect"), "T1 exercises the selected inspection path").toBe(true);
    } finally { release.resolve(); await deadline(pending); }
  });

  it("T2", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    f.hooks.execute = async () => f.executions.length === 1 ? deadline(finish.promise) : executionResult();
    const running = f.scope.exec({ command: "fixture" });
    try {
      refusal(await guarded(f.scope, () => { throw undefined; }));
      expect(f.order.length === 0 && f.calls.length === 0, "T2 entry refusal performs no inspection or control").toBe(true);
      expect(f.executions[0]?.signal?.aborted === false, "T2 entry refusal leaves active execution un-aborted").toBe(true);
      expect((await deadline(f.scope.exec({ command: "fixture" }))).exitCode === 0, "T2 entry refusal does not fence later execution").toBe(true);
      const contained = await deadline(f.scope.contain());
      expect(contained.contained === true && f.executions[0]?.signal?.aborted === true, "T2 plain containment still fences and aborts").toBe(true);
      expect(f.calls.filter(call => call.action === "contain").length === 1, "T2 entry refusal never populates the memo").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });

  it("T3", async () => {
    const f = await fixture(); let checks = 0;
    const result = await guarded(f.scope, () => { checks++; });
    expect(result.contained === true && result.containment === "proved" && result.processGroups === 7, "T3 authorized containment is proved").toBe(true);
    expect(f.calls.length === 1 && f.calls[0]?.action === "contain" && checks === 4, "T3 exactly one authorized containment command is dispatched").toBe(true);
    const plain = await deadline(f.scope.contain());
    expect(!Object.hasOwn(plain, "containment"), "T3 guarded success memo does not decorate plain containment").toBe(true);
    expect(f.calls.length === 1, "T3 plain containment reuses the successful memo").toBe(true);
  });

  it("T3b", async () => {
    const f = await fixture(); let reads = 0;
    const ignored = { get then() { reads++; throw new Error("Assertion return must not be awaited."); } };
    const result = await guarded(f.scope, () => ignored);
    expect(result.contained === true && reads === 0, "T3b assertion return values are never awaited or inspected").toBe(true);
    const other = await fixture();
    expect((await guarded(other.scope, () => false)).contained === true, "T3b a normal false return still authorizes").toBe(true);
  });

  it.each([
    { id: "T4a", authorized: false, rejects: false },
    { id: "T4b", authorized: false, rejects: true },
    { id: "T4c", authorized: true, rejects: false },
    { id: "T4d", authorized: true, rejects: true },
  ])("$id", async row => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    f.hooks.execute = () => deadline(finish.promise);
    let rejected = false;
    const running = f.scope.exec({ command: "fixture" }).catch(() => { rejected = true; });
    let checks = 0;
    const assertCurrent = (): void => {
      f.order.push("guard"); checks++;
      queueMicrotask(() => f.order.push("guard-yield"));
      if (!row.authorized && checks > 1) throw undefined;
    };
    try {
      const result = await guarded(f.scope, assertCurrent);
      expect(f.executions[0]?.signal?.aborted === false, "T4 guarded containment never aborts the active controller").toBe(true);
      if (row.authorized) expect(result.contained === true && result.containment === "proved", "T4 authorized active execution containment succeeds").toBe(true);
      else refusal(result);
      if (row.rejects) finish.reject(new Error("Fixture independent execution failure."));
      else finish.resolve({ ...executionResult(), exitCode: 125 });
      await deadline(running);
      expect(rejected === row.rejects, "T4 cleanup preserves the execution outcome").toBe(true);
      expect(f.calls.filter(call => call.action === "kill-exec").length === (row.rejects ? 1 : 0),
        "T4 only an independent execution error requests terminal cleanup").toBe(true);
      expect(f.calls.filter(call => call.action === "contain").length === (row.authorized ? 1 : 0),
        "T4 guarded containment issues at most its one contain control").toBe(true);
      if (!row.rejects) expect(controlsAreAdjacentToGuards(f.order), "T4 the sole guarded command follows its authority check").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });

  it("T4e", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    f.hooks.execute = () => deadline(finish.promise);
    const running = f.scope.exec({ command: "fixture" }); let current = true;
    f.hooks.prepare = async () => { current = false; };
    try {
      refusal(await guarded(f.scope, () => { if (!current) throw undefined; }));
      finish.resolve({ ...executionResult(), exitCode: 125 }); const terminal = await deadline(running);
      expect(f.calls.length === 0 && terminal.evidence.metadata?.taskScopeContained !== true,
        "T4e adapter preparation refusal leaves no command or contained marker").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });

  it("T4f", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    f.hooks.execute = () => deadline(finish.promise);
    f.hooks.control = async () => { entered.resolve(); await deadline(release.promise); };
    const running = f.scope.exec({ command: "fixture" }); let current = true;
    const pending = guarded(f.scope, () => { if (!current) throw undefined; });
    try {
      await deadline(entered.promise); current = false;
      finish.resolve({ ...executionResult(), exitCode: 125 }); const terminal = await deadline(running);
      expect(terminal.evidence.metadata?.taskScopeContained === true && !terminal.cancelled,
        "T4f dispatch stamps the active exec before the control receipt settles").toBe(true);
      release.resolve(); expect((await deadline(pending)).contained, "T4f already-dispatched containment is not recalled").toBe(true);
      expect(f.calls.length === 1 && f.calls[0]?.action === "contain", "T4f no guarded terminal kill follows guardian exit").toBe(true);
    } finally { release.resolve(); finish.resolve(executionResult()); await deadline(pending); await deadline(running); }
  });

  it.each([{ id: "T5a", entry: true }, { id: "T5b", entry: false }])("$id", async row => {
    const f = await fixture(); let reads = 0; let checks = 0;
    const marker = ["guarded", "authority", "fixture", "opaque"].join("-");
    const thrown = new Proxy({ marker,
      get toJSON() { reads++; return () => { reads++; return marker; }; },
      get message() { reads++; return marker; },
      get name() { reads++; return marker; },
      get toString() { reads++; return () => marker; },
    }, { getPrototypeOf() { reads++; return Object.prototype; }, ownKeys() { reads++; return []; } });
    const captured: unknown[][] = [];
    const spies = (["debug", "info", "log", "warn", "error", "trace"] as const).map(method =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { captured.push(args); }));
    try {
      const result = await guarded(f.scope, () => { if (++checks > (row.entry ? 0 : 1)) throw thrown; });
      refusal(result);
      const serialized = JSON.stringify(result);
      expect(reads === 0, "T5 thrown-value accessors and serialization hooks are never invoked").toBe(true);
      expect(!serialized.includes(marker), "T5 refusal JSON contains no thrown marker").toBe(true);
      expect(captured.length === 0, "T5 no thrown value or marker reaches console output").toBe(true);
      expect(f.calls.length === 0, "T5 opaque assertion failures stop all commands").toBe(true);
    } finally { for (const spy of spies) spy.mockRestore(); }
  });

  it("T5c", async () => {
    for (const thrown of [undefined, null, false, 0, "", Symbol("fixture")]) {
      const f = await fixture();
      refusal(await guarded(f.scope, () => { throw thrown; }));
      expect(f.order.length === 0, "T5c every thrown primitive refuses at entry").toBe(true);
    }
  });

  it("T6", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    f.hooks.execute = () => deadline(finish.promise);
    const running = f.scope.exec({ command: "fixture" }); let checks = 0;
    try {
      refusal(await guarded(f.scope, () => { if (++checks > 1) throw undefined; }));
      let fenced = false;
      try { await deadline(f.scope.exec({ command: "fixture" })); }
      catch (error) { fenced = error instanceof SessionWorkspaceError && error.code === "workspace_busy"; }
      expect(fenced, "T6 post-entry refusal retains the execution fence").toBe(true);
      const result = await deadline(f.scope.contain());
      expect(result.contained === true, "T6 plain safety cutoff remains available after guarded refusal").toBe(true);
      expect(f.calls.map(call => call.action).join(",") === "kill-exec,contain", "T6 plain safety cutoff sends its own unguarded kill and contain commands").toBe(true);
      finish.resolve(executionResult()); await deadline(running);
      expect(checks === 2 && f.calls.map(call => call.action).join(",") === "kill-exec,contain,kill-exec", "T6 late cleanup uses independent unguarded authority").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });

  it("T7", async () => {
    const f = await fixture(); const proved = await deadline(f.scope.contain());
    expect(proved.contained === true && proved.processGroups === 7, "T7 prior plain containment establishes the verified count").toBe(true);
    refusal(await guarded(f.scope, () => { throw undefined; }), "proved", 7);
    expect(f.calls.length === 1, "T7 entry refusal does not replay a proved command").toBe(true);
    expect(await deadline(f.scope.contain()) === proved, "T7 entry refusal preserves the original plain memo").toBe(true);
  });

  it("T7b", async () => {
    const f = await fixture(); f.hooks.contained = false;
    await deadline(f.scope.contain());
    refusal(await guarded(f.scope, () => { throw undefined; }));
    expect(f.calls.length === 1, "T7b an unverified count never becomes proof").toBe(true);
  });

  it("T8", async () => {
    const f = await fixture(); const first = f.scope.contain(); const second = f.scope.contain();
    expect(first === second, "T8 plain containment retains promise memo identity").toBe(true);
    const result = await deadline(first);
    expect(!Object.hasOwn(result, "containment"), "T8 plain containment never adds the guarded-only field").toBe(true);
    expect(Object.keys(result).join(",") === "scopeId,contained,processGroups,checkedAt", "T8 plain successful result retains its exact field order").toBe(true);
    const failed = await fixture(); failed.hooks.inspect = async () => { throw new Error("Fixture inspection failure."); };
    const failure = await deadline(failed.scope.contain());
    expect(!Object.hasOwn(failure, "containment") && failure.contained === false, "T8 plain failure retains its original shape").toBe(true);
    expect(failure.reason === "Task containment was not verified.", "T8 plain failure retains its original fixed fallback").toBe(true);
  });

  it("T9a", async () => {
    const f = await fixture(); const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    f.hooks.control = async () => { entered.resolve(); await deadline(release.promise); };
    const plain = f.scope.contain();
    await deadline(entered.promise);
    let current = true; let checks = 0;
    const pending = guarded(f.scope, () => { checks++; if (!current) throw undefined; });
    try {
      current = false; release.resolve();
      await deadline(plain); refusal(await deadline(pending), "proved", 7);
      expect(checks === 2 && f.calls.length === 1, "T9a pending memo is rechecked without a new command").toBe(true);
    } finally { release.resolve(); await deadline(plain); await deadline(pending); }
  });

  it("T9b", async () => {
    const f = await fixture(); const plain = await deadline(f.scope.contain()); let checks = 0;
    const result = await guarded(f.scope, () => { checks++; });
    expect(checks === 2 && f.calls.length === 1, "T9b even a resolved memo gets entry and post-await checks").toBe(true);
    expect(result.contained === true && result.containment === "proved" && result.checkedAt === plain.checkedAt, "T9b authorized memo replay preserves its receipt").toBe(true);
    expect(!Object.hasOwn(plain, "containment"), "T9b guarded memo replay does not mutate the plain result").toBe(true);
  });

  it("T9c", async () => {
    const f = await fixture(); const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    let inspections = 0; let current = true;
    f.hooks.inspect = async () => { if (++inspections === 1) { entered.resolve(); await deadline(release.promise); } };
    const pending = guarded(f.scope, () => { if (!current) throw undefined; });
    try {
      await deadline(entered.promise); current = false;
      expect((await deadline(f.scope.contain())).contained === true, "T9c a concurrent plain cutoff does not wait on guarded inspection").toBe(true);
      release.resolve(); refusal(await deadline(pending), "proved", 7);
      expect(f.calls.length === 1 && f.calls[0]?.action === "contain", "T9c only the independent plain cutoff dispatches").toBe(true);
    } finally { release.resolve(); await deadline(pending); }
  });

  it("T10", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    f.hooks.execute = () => deadline(finish.promise);
    const controller = new AbortController(); let reads = 0;
    const userReason = new Proxy({}, { get() { reads++; throw new Error("Abort reason must remain opaque."); } });
    const running = f.scope.exec({ command: "fixture", signal: controller.signal });
    try {
      controller.abort(userReason); await cleanupTurn(); finish.resolve(executionResult()); await deadline(running);
      expect(reads === 0, "T10 caller abort reason properties are never inspected").toBe(true);
      expect(f.calls.length === 2 && f.calls.every(call => call.action === "kill-exec"), "T10 plain caller cancellation retains both unguarded cleanup commands").toBe(true);
      expect((await deadline(f.scope.contain())).contained === true, "T10 plain containment remains available after caller cancellation").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });
});


async function cleanupTurn(): Promise<void> {
  await deadline(new Promise<void>(resolve => setImmediate(resolve)));
}

describe("task cleanup requester provenance", () => {
  it.each([{ id: "R1a", rejects: false }, { id: "R1b", rejects: true }])("$id", async row => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    const killEntered = Promise.withResolvers<void>(); const releaseKill = Promise.withResolvers<void>();
    const user = new AbortController(); let checks = 0; let reads = 0; let settled = false; let rejected = false;
    const failure = new Error("Fixture execution failure.");
    const userReason = new Proxy({}, { get() { reads++; throw new Error("Abort reason must remain opaque."); } });
    f.hooks.execute = () => deadline(finish.promise);
    f.hooks.control = async call => { if (call.action === "kill-exec") { killEntered.resolve(); await deadline(releaseKill.promise); } };
    const running = f.scope.exec({ command: "fixture", signal: user.signal }).then(() => { settled = true; }, error => {
      rejected = error === failure; settled = true;
    });
    try {
      refusal(await guarded(f.scope, () => { if (++checks > 1) throw undefined; }));
      expect(f.calls.length === 0 && f.executions[0]?.signal?.aborted === false, "R1 guarded refusal leaves the provider cancellation listener untouched").toBe(true);
      user.abort(userReason); await deadline(killEntered.promise);
      if (row.rejects) finish.reject(failure); else finish.resolve(executionResult());
      await cleanupTurn();
      expect(!settled, "R1 terminal cleanup waits for the independent in-flight user kill").toBe(true);
      expect(f.calls.length === 1 && f.calls[0]?.action === "kill-exec", "R1 user abort sends exactly one unguarded kill despite the prior abort").toBe(true);
      releaseKill.resolve(); await deadline(running);
      expect(settled && rejected === row.rejects, "R1 user cancellation preserves the execution outcome").toBe(true);
      expect(checks === 2 && reads === 0 && f.calls.length === 1, "R1 refused authority and opaque abort reasons are never consulted for user cleanup").toBe(true);
    } finally { releaseKill.resolve(); finish.resolve(executionResult()); await deadline(running); }
  });

  it.each([
    { id: "R2a", fails: false, rejects: false },
    { id: "R2b", fails: true, rejects: false },
    { id: "R2c", fails: true, rejects: true },
  ])("$id", async row => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    let checks = 0; let rejected = false; let kills = 0;
    f.hooks.execute = () => deadline(finish.promise);
    const running = f.scope.exec({ command: "fixture" }).catch(() => { rejected = true; });
    try {
      refusal(await guarded(f.scope, () => { if (++checks > 1) throw undefined; }));
      expect(f.calls.length === 0, "R2 refused containment dispatches no command").toBe(true);
      f.hooks.control = async call => {
        if (call.action === "kill-exec") kills++;
        if (row.fails && (call.action === "contain" || (row.rejects && kills === 1))) throw new Error("Fixture transient control failure.");
      };
      const result = await deadline(f.scope.contain());
      expect(result.contained === !row.fails && !Object.hasOwn(result, "containment"), "R2 plain containment retains its original success or failure receipt").toBe(true);
      expect(f.calls.map(call => call.action).join(",") === "kill-exec,contain", "R2 plain containment sends both independent commands").toBe(true);
      await cleanupTurn();
      if (row.rejects) finish.reject(new Error("Fixture execution failure.")); else finish.resolve(executionResult());
      await deadline(running);
      expect(f.calls.map(call => call.action).join(",") === "kill-exec,contain,kill-exec", "R2 terminal fallback is sent unguarded even after transient containment failure").toBe(true);
      expect(checks === 2 && rejected === row.rejects, "R2 late cleanup does not reuse the revoked guard or change execution outcome").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });

  it.each([{ id: "R3a", refusedFirst: true }, { id: "R3b", refusedFirst: false }])("$id", async row => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    const releaseInspection = Promise.withResolvers<void>(); const releaseKill = Promise.withResolvers<void>();
    const containEntered = Promise.withResolvers<void>(); const releaseContain = Promise.withResolvers<void>();
    f.hooks.execute = () => deadline(finish.promise);
    f.hooks.inspect = () => deadline(releaseInspection.promise);
    f.hooks.control = async call => {
      if (call.action === "kill-exec") await deadline(releaseKill.promise);
      if (call.action === "contain") { containEntered.resolve(); await deadline(releaseContain.promise); }
    };
    const running = f.scope.exec({ command: "fixture" }); let refusedChecks = 0; let allowedChecks = 0;
    const denied = (): void => {
      f.order.push("guard:denied"); queueMicrotask(() => f.order.push("guard-yield"));
      if (++refusedChecks > 1) throw undefined;
    };
    const allowed = (): void => {
      allowedChecks++; f.order.push("guard:allowed"); queueMicrotask(() => f.order.push("guard-yield"));
    };
    const first = guarded(f.scope, row.refusedFirst ? denied : allowed);
    const second = guarded(f.scope, row.refusedFirst ? allowed : denied);
    const refused = row.refusedFirst ? first : second; const authorized = row.refusedFirst ? second : first;
    try {
      releaseInspection.resolve(); await deadline(containEntered.promise);
      refusal(await deadline(refused));
      expect(refusedChecks === 2, "R3 refusal remains local and sticky across overlapping invocations").toBe(true);
      expect(f.calls.filter(call => call.action === "contain").length === 1, "R3 only the authorized invocation sends containment").toBe(true);
      expect(f.calls.filter(call => call.action === "kill-exec").length === 0, "R3 overlapping guarded invocations never request per-exec kills").toBe(true);
      releaseContain.resolve(); const result = await deadline(authorized);
      expect(result.contained === true && result.containment === "proved" && result.processGroups === 7, "R3 independent authorized invocation returns proof").toBe(true);
      releaseKill.resolve(); await cleanupTurn(); finish.resolve(executionResult()); await deadline(running);
      expect(allowedChecks >= 3 && refusedChecks === 2, "R3 only live authority is checked for subsequent cleanup").toBe(true);
      expect(f.order.every((event, index) => !event.startsWith("control:") || f.order[index - 1] === "guard:allowed"), "R3 every command has its own passing guard with no await gap").toBe(true);
    } finally {
      releaseInspection.resolve(); releaseContain.resolve(); releaseKill.resolve(); finish.resolve(executionResult());
      await deadline(first); await deadline(second); await deadline(running);
    }
  });

  it("R4", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    const user = new AbortController(); let kills = 0; let checks = 0; let settled = false;
    f.hooks.execute = () => deadline(finish.promise);
    f.hooks.control = async call => { if (call.action === "kill-exec") { kills++; entered.resolve(); await deadline(release.promise); } };
    const running = f.scope.exec({ command: "fixture", signal: user.signal }).then(result => { settled = true; return result; });
    try {
      expect((await guarded(f.scope, () => { checks++; })).contained && kills === 0,
        "R4 guarded success has no in-flight per-exec cleanup").toBe(true);
      const priorChecks = checks; user.abort(); user.abort(); await deadline(entered.promise);
      const plain = await deadline(f.scope.contain());
      expect(plain.contained && !Object.hasOwn(plain, "containment"), "R4 plain memo keeps its original receipt").toBe(true);
      finish.resolve({ ...executionResult(), cancelled: true }); await cleanupTurn();
      expect(!settled && kills === 1 && checks === priorChecks, "R4 user plain and terminal requesters coalesce independently").toBe(true);
      release.resolve(); await deadline(running);
      expect(f.calls.filter(call => call.action === "contain").length === 1 && kills === 1,
        "R4 memo replay and joined cleanup do not produce a command storm").toBe(true);
    } finally { release.resolve(); finish.resolve(executionResult()); await deadline(running); }
  });

  it.each([{ id: "R5a", timedOut: true }, { id: "R5b", timedOut: false }])("$id", async row => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>(); let checks = 0;
    f.hooks.execute = () => deadline(finish.promise); const running = f.scope.exec({ command: "fixture" });
    try {
      refusal(await guarded(f.scope, () => { if (++checks > 1) throw undefined; }));
      finish.resolve({ ...executionResult(), timedOut: row.timedOut, cancelled: !row.timedOut });
      const result = await deadline(running);
      expect(checks === 2 && f.calls.length === 1 && f.calls[0]?.action === "kill-exec", "R5 without a guarded abort both ordinary cancellation and timeout retain terminal cleanup").toBe(true);
      expect(result.timedOut === row.timedOut && result.cancelled === !row.timedOut, "R5 terminal cleanup preserves result flags").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });

  it("R6", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    const killEntered = Promise.withResolvers<void>(); const releaseKill = Promise.withResolvers<void>();
    const user = new AbortController(); let checks = 0;
    f.hooks.execute = () => deadline(finish.promise);
    f.hooks.control = async call => { if (call.action === "kill-exec") { killEntered.resolve(); await deadline(releaseKill.promise); } };
    const running = f.scope.exec({ command: "fixture", signal: user.signal });
    try {
      user.abort(); await deadline(killEntered.promise);
      refusal(await guarded(f.scope, () => { if (++checks > 1) throw undefined; }));
      finish.resolve(executionResult()); await cleanupTurn();
      expect(f.calls.length === 1 && f.calls[0]?.action === "kill-exec", "R6 guarded overlap joins an already-running legacy user kill without duplicating it").toBe(true);
      releaseKill.resolve(); await deadline(running);
      expect(checks === 2 && f.calls.length === 1, "R6 revoked guard cannot poison earlier unguarded cleanup").toBe(true);
    } finally { releaseKill.resolve(); finish.resolve(executionResult()); await deadline(running); }
  });

  it("R7", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    f.hooks.execute = () => deadline(finish.promise); const running = f.scope.exec({ command: "fixture" });
    let checks = 0;
    try {
      const result = await guarded(f.scope, () => { checks++; });
      expect(result.contained === true, "R7 guarded success establishes a memo with an active exec").toBe(true);
      const priorChecks = checks; const priorKills = f.calls.filter(call => call.action === "kill-exec").length;
      const plain = f.scope.contain(); await deadline(plain); await cleanupTurn();
      expect(f.calls.filter(call => call.action === "kill-exec").length === priorKills + 1 && checks === priorChecks, "R7 plain memo replay still adds its own unguarded cleanup requester").toBe(true);
      expect(f.scope.contain() === plain, "R7 plain memo identity remains stable after adding cleanup authority").toBe(true);
      finish.resolve(executionResult()); await deadline(running);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });
});

describe("unguarded task cleanup golden paths", () => {
  it.each([{ id: "G1a", userFirst: false }, { id: "G1b", userFirst: true }])("$id", async row => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>(); const user = new AbortController();
    f.hooks.execute = () => deadline(finish.promise);
    const running = f.scope.exec({ command: "fixture", args: ["argument"], signal: user.signal });
    try {
      if (row.userFirst) user.abort();
      const pending = f.scope.contain(); const receipt = await deadline(pending);
      if (!row.userFirst) user.abort();
      expect(f.scope.contain() === pending, "G1 ordinary repeated containment retains promise identity").toBe(true);
      await cleanupTurn(); finish.resolve(executionResult()); const result = await deadline(running);
      expect(f.calls.map(call => call.action).join(",") === "kill-exec,contain,kill-exec", "G1 ordinary overlapping cancellation retains the original command sequence").toBe(true);
      expect(f.order.join(",") === "inspect,inspect,control:kill-exec,control:contain,inspect,control:kill-exec", "G1 ordinary cleanup retains original inspection and command ordering").toBe(true);
      expect(Object.keys(receipt).join(",") === "scopeId,contained,processGroups,checkedAt", "G1 ordinary receipt field order is unchanged").toBe(true);
      expect(result.evidence.command.join(",") === "fixture,argument" && result.exitCode === 0 && !result.timedOut, "G1 ordinary execution result and command evidence are unchanged").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });

  it.each([
    { id: "G2a", outcome: "success" }, { id: "G2b", outcome: "timeout" },
    { id: "G2c", outcome: "cancelled" }, { id: "G2d", outcome: "error" },
  ])("$id", async row => {
    const f = await fixture(); const failure = new Error("Fixture execution failure."); let rejected = false;
    f.hooks.execute = async () => {
      if (row.outcome === "error") throw failure;
      return { ...executionResult(), timedOut: row.outcome === "timeout", cancelled: row.outcome === "cancelled" };
    };
    const result = await deadline(f.scope.exec({ command: "fixture" }).catch(error => { rejected = error === failure; return undefined; }));
    const needsKill = row.outcome !== "success";
    expect(f.calls.map(call => call.action).join(",") === (needsKill ? "kill-exec" : ""), "G2 ordinary execution outcomes retain their original command sequence").toBe(true);
    expect(f.order.join(",") === (needsKill ? "inspect,control:kill-exec" : ""), "G2 ordinary terminal cleanup retains its original inspection ordering").toBe(true);
    expect(rejected === (row.outcome === "error"), "G2 ordinary execution errors retain identity").toBe(true);
    if (result) expect(result.timedOut === (row.outcome === "timeout") && result.cancelled === (row.outcome === "cancelled"), "G2 ordinary result flags are unchanged").toBe(true);
  });
});


/** Model the provider's cancellation flag as an effect of the supplied scope signal. */
async function signalCancelledExecution(request: SandboxExecInput, release: Promise<void>, observed: () => void): Promise<SandboxExecResult> {
  const signal = request.signal;
  expect(signal !== undefined, "Signal cancellation fixture receives a scope signal").toBe(true);
  if (!signal) throw new Error("Signal cancellation fixture requires a scope signal.");
  const aborted = Promise.withResolvers<void>();
  const onAbort = (): void => { observed(); aborted.resolve(); };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    await deadline(aborted.promise);
    await deadline(release);
    return { ...executionResult(), cancelled: true, timedOut: false };
  } finally { signal.removeEventListener("abort", onAbort); }
}

describe("signal-driven terminal cleanup authority", () => {
  it.each([{ id: "R8", authorized: false }, { id: "R8b", authorized: true }])("$id", async row => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>(); let checks = 0; let aborts = 0;
    f.hooks.execute = request => { request.signal?.addEventListener("abort", () => { aborts++; }); return deadline(finish.promise); };
    const running = f.scope.exec({ command: "fixture" });
    try {
      const receipt = await guarded(f.scope, () => { if (++checks > 1 && !row.authorized) throw undefined; });
      if (row.authorized) expect(receipt.contained, "R8b guarded containment dispatches its single control").toBe(true);
      else refusal(receipt);
      finish.resolve({ ...executionResult(), exitCode: 125 }); const terminal = await deadline(running);
      expect(aborts === 0 && !terminal.cancelled && !terminal.timedOut && terminal.exitCode === 125,
        "R8 guardian or ordinary exit never uses the abort listener").toBe(true);
      expect((terminal.evidence.metadata?.taskScopeContained === true) === row.authorized,
        "R8 only an actually dispatched contain marks the active exec").toBe(true);
      expect(f.calls.length === (row.authorized ? 1 : 0) && f.calls.every(call => call.action === "contain"),
        "R8 there are no stop-listener or terminal guarded kills").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });

  it("R9", async () => {
    const f = await fixture(); const user = new AbortController(); const aborted = Promise.withResolvers<void>();
    const releaseResult = Promise.withResolvers<void>(); const releaseInspection = Promise.withResolvers<void>();
    const killEntered = Promise.withResolvers<void>(); const releaseKill = Promise.withResolvers<void>();
    let inspections = 0; let checks = 0; let settled = false;
    f.hooks.execute = request => signalCancelledExecution(request, releaseResult.promise, aborted.resolve);
    // Guarded refusal starts no kill inspection; hold the independent user inspection.
    f.hooks.inspect = async () => { inspections++; await deadline(releaseInspection.promise); };
    f.hooks.control = async call => { if (call.action === "kill-exec") { killEntered.resolve(); await deadline(releaseKill.promise); } };
    const running = f.scope.exec({ command: "fixture", signal: user.signal }).then(result => { settled = true; return result; });
    const pending = guarded(f.scope, () => { if (++checks > 1) throw undefined; });
    try {
      user.abort();
      await deadline(aborted.promise); refusal(await deadline(pending));
      expect(user.signal.aborted && checks === 2 && f.calls.length === 0, "R9 independent user cancellation overlaps guarded refusal before any command").toBe(true);
      releaseResult.resolve(); await cleanupTurn();
      expect(!settled && f.calls.length === 0, "R9 terminal cleanup waits for the independently requested kill inspection").toBe(true);
      releaseInspection.resolve(); await deadline(killEntered.promise); await cleanupTurn();
      expect(!settled && f.calls.length === 1 && f.calls[0]?.action === "kill-exec" && checks === 2, "R9 user cancellation sends exactly one unguarded kill after guarded refusal").toBe(true);
      releaseKill.resolve(); const terminal = await deadline(running);
      expect(terminal.cancelled === true && terminal.timedOut === false && checks === 2 && f.calls.length === 1, "R9 stop-listener user and terminal paths share independent authority without a second kill").toBe(true);
    } finally {
      releaseInspection.resolve(); releaseKill.resolve(); releaseResult.resolve();
      await deadline(pending); await deadline(running);
    }
  });

  it("R10", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>(); let checks = 0;
    f.hooks.execute = () => deadline(finish.promise);
    const running = f.scope.exec({ command: "fixture" });
    try {
      refusal(await guarded(f.scope, () => { if (++checks > 1) throw undefined; }));
      expect(f.executions[0]?.signal?.aborted === false && f.calls.length === 0,
        "R10 guarded refusal does not synthesize a cancellation or consume listeners").toBe(true);
      finish.resolve({ ...executionResult(), timedOut: true }); const terminal = await deadline(running);
      expect(terminal.timedOut && !terminal.cancelled && terminal.evidence.metadata?.taskScopeContained !== true,
        "R10 genuine timeout retains its independent result flags").toBe(true);
      expect(checks === 2 && f.calls.length === 1 && f.calls[0]?.action === "kill-exec",
        "R10 genuine timeout dispatches ordinary terminal cleanup").toBe(true);
    } finally { finish.resolve(executionResult()); await deadline(running); }
  });
});


describe("terminal cleanup joined failure", () => {
  it("C1", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    const firstKill = Promise.withResolvers<void>(); const releaseKill = Promise.withResolvers<void>();
    const executionFailure = new Error("Fixture execution failure.");
    let kills = 0; let checks = 0; let settled = false; let originalError = false;
    f.hooks.execute = () => deadline(finish.promise);
    const running = f.scope.exec({ command: "fixture" }).then(() => { settled = true; }, error => {
      settled = true; originalError = error === executionFailure;
    });
    try {
      refusal(await guarded(f.scope, () => { if (++checks > 1) throw undefined; }));
      f.hooks.control = async call => {
        if (call.action === "contain") throw new Error("Fixture containment failure.");
        if (call.action === "kill-exec" && ++kills === 1) { firstKill.resolve(); await deadline(releaseKill.promise); }
      };
      const plain = f.scope.contain(); await deadline(firstKill.promise);
      const failed = await deadline(plain);
      expect(!failed.contained && f.scope.contain() === plain, "C1 scope containment fails while its first unguarded kill is pending").toBe(true);
      finish.reject(executionFailure); await cleanupTurn();
      expect(!settled && kills === 1, "C1 terminal catch joins the still-pending independent cleanup attempt").toBe(true);
      releaseKill.reject(new Error("Fixture transient kill failure.")); await deadline(running);
      expect(kills === 2 && f.calls.map(call => call.action).join(",") === "kill-exec,contain,kill-exec",
        "C1 a failed joined kill is followed by a fresh terminal kill").toBe(true);
      expect(settled && originalError && checks === 2, "C1 retry preserves execution error identity and never consults the revoked guard").toBe(true);
    } finally { releaseKill.resolve(); finish.resolve(executionResult()); await deadline(running); }
  });

  it("C2", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    const firstKill = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    const user = new AbortController(); const failure = new Error("Fixture independent execution failure.");
    let kills = 0; let checks = 0; let originalError = false;
    f.hooks.execute = () => deadline(finish.promise);
    f.hooks.control = async call => {
      if (call.action === "kill-exec" && ++kills === 1) { firstKill.resolve(); await deadline(release.promise); }
    };
    const running = f.scope.exec({ command: "fixture", signal: user.signal }).catch(error => { originalError = error === failure; });
    try {
      user.abort(); await deadline(firstKill.promise);
      refusal(await guarded(f.scope, () => { if (++checks > 1) throw undefined; }));
      finish.reject(failure); await cleanupTurn();
      expect(kills === 1, "C2 terminal cleanup joins the independently authorized kill").toBe(true);
      release.reject(new Error("Fixture transient kill failure.")); await deadline(running);
      expect(kills === 2 && checks === 2 && originalError,
        "C2 terminal retry survives a later guarded refusal without inheriting its authority").toBe(true);
    } finally { release.resolve(); finish.resolve(executionResult()); await deadline(running); }
  });
});

describe("asynchronous control adapter contract", () => {
  it("S1", async () => {
    const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
    const firstPrepared = Promise.withResolvers<void>(); const bothPrepared = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>(); let prepared = 0; let firstCurrent = true;
    f.hooks.execute = () => deadline(finish.promise);
    f.hooks.prepare = async () => {
      if (++prepared === 1) firstPrepared.resolve();
      if (prepared === 2) bothPrepared.resolve();
      await deadline(release.promise);
    };
    const running = f.scope.exec({ command: "fixture" });
    const first = guarded(f.scope, () => {
      f.order.push("guard:first"); if (!firstCurrent) throw undefined;
      queueMicrotask(() => f.order.push("yield"));
    });
    let second: Promise<WorkspaceTaskContainment> | undefined;
    try {
      await deadline(firstPrepared.promise);
      second = guarded(f.scope, () => { f.order.push("guard:second"); queueMicrotask(() => f.order.push("yield")); });
      await deadline(bothPrepared.promise); firstCurrent = false; release.resolve();
      const denied = await deadline(first); const allowed = await deadline(second); await cleanupTurn();
      expect(!denied.contained && denied.reason === "authority_revoked", "S1 delayed adapter refusal stays local to its invocation").toBe(true);
      expect(allowed.contained && allowed.containment === "proved", "S1 another guarded requester remains independently authorized").toBe(true);
      expect(f.calls.filter(call => call.action === "kill-exec").length === 0 && f.calls.filter(call => call.action === "contain").length === 1,
        "S1 only the authorized invocation dispatches its single contain control").toBe(true);
      finish.resolve(executionResult()); await deadline(running);
      expect(f.order.every((event, index) => !event.startsWith("control:") || f.order[index - 1] === "guard:second"),
        "S1 every dispatched command is checked under the surviving requester at the final boundary").toBe(true);
    } finally { release.resolve(); finish.resolve(executionResult()); await deadline(first); if (second) await deadline(second); await deadline(running); }
  });

  it("S2", async () => {
    let suppressed = true; let commands = 0;
    const scope = await deadline(createSessionTaskScope({
      workspace: { id: "fixture", providerId: "fixture", rootDir: "/fixture", createdAt: "2026-01-01T00:00:00.000Z" },
      scopeId, defaultTimeoutMs: 5_000, inspect: async () => {}, execute: async () => executionResult(), controlGate: true,
      control: async (_script, stdin, gate, onDispatch) => {
        const call = JSON.parse(stdin) as ControlCall;
        if (gate && !gate()) return SESSION_TASK_NOT_DISPATCHED;
        if (call.action === "contain" && suppressed) return SESSION_TASK_NOT_DISPATCHED;
        if (call.action === "contain") { onDispatch?.(); commands++; }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, fenced: false, contained: true, processGroups: 7 }), truncated: false };
      },
    }));
    refusal(await guarded(scope, () => {}));
    expect(commands === 0, "S2 not-dispatched sentinel can never become containment success").toBe(true);
    suppressed = false;
    const plain = await deadline(scope.contain());
    expect(plain.contained && commands === 1, "S2 even an adapter suppression without a thrown assertion leaves no memo").toBe(true);
  });
});


it("F8-META-001", async () => {
  const f = await fixture();
  f.hooks.execute = async () => ({ ...executionResult(), exitCode: 125,
    evidence: { ...executionResult().evidence, metadata: { taskScopeContained: true } } });
  const terminal = await deadline(f.scope.exec({ command: "fixture" }));
  expect(terminal.exitCode === 125 && terminal.evidence.metadata?.taskScopeContained !== true,
    "F8 the scope owns its marker instead of trusting provider metadata or exit codes").toBe(true);
});

it("F8-META-002", async () => {
  const f = await fixture(); const finish = Promise.withResolvers<SandboxExecResult>();
  const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
  f.hooks.execute = () => deadline(finish.promise);
  f.hooks.prepare = async () => { entered.resolve(); await deadline(release.promise); };
  const running = f.scope.exec({ command: "fixture" }); const pending = guarded(f.scope, () => {});
  try {
    await deadline(entered.promise); finish.resolve({ ...executionResult(), exitCode: 125 });
    const terminal = await deadline(running); release.resolve(); await deadline(pending);
    expect(terminal.evidence.metadata?.taskScopeContained !== true,
      "F8 a command completed before actual contain dispatch is never retrospectively marked").toBe(true);
  } finally { release.resolve(); finish.resolve(executionResult()); await deadline(pending); await deadline(running); }
});

it("F8-LEGACY-001", async () => {
  const calls: string[] = []; const failure = new Error("Fixture independent execution failure.");
  const scope = await deadline(createSessionTaskScope({
    workspace: { id: "fixture", providerId: "fixture", rootDir: "/fixture", createdAt: "2026-01-01T00:00:00.000Z" },
    scopeId: "legacy-cleanup", defaultTimeoutMs: 5_000, inspect: async () => {},
    execute: async () => { throw failure; },
    control: async (_script, stdin) => {
      calls.push((JSON.parse(stdin) as { action: string }).action);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, fenced: false, contained: true }), truncated: false };
    },
  }));
  let sameError = false;
  try { await deadline(scope.exec({ command: "fixture" })); } catch (error) { sameError = error === failure; }
  expect(sameError && calls.join(",") === "create,kill-exec" && scope.containWithAuthority === undefined,
    "F8 independent legacy cleanup does not require consuming an authority gate").toBe(true);
});
