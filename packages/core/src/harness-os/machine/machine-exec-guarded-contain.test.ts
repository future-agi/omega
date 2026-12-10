import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpawnCappedResult } from "../sandbox/exec.js";
import { supportsSessionWorkspace, type SessionWorkspaceInspection, type WorkspaceTaskContainment, type WorkspaceTaskExecutionScope } from "../sandbox/session-workspace.js";
import type { SandboxExecResult, SandboxWorkspace } from "../sandbox/types.js";
import { plumb } from "./machine-exec-command.js";
import { createMachineExecSandboxProvider } from "./machine-exec-provider.js";

// Same module-mock pattern as machine-exec-permission.test.ts, at the actual
// provider dispatch seam. No Docker, network, process, or filesystem operations.
vi.mock("./machine-exec-command.js", async importOriginal => ({
  ...await importOriginal<typeof import("./machine-exec-command.js")>(),
  plumb: vi.fn(),
}));

const dispatch = vi.mocked(plumb);
const scopeId = "guarded-machine-fixture";
const workspace: SandboxWorkspace = {
  id: "guarded-machine-workspace", providerId: "fixture", rootDir: "/workspaces/fixture", createdAt: "2026-01-01T00:00:00.000Z",
};
const inspection: SessionWorkspaceInspection = {
  workspaceId: workspace.id, rootDir: workspace.rootDir,
  machine: { providerKind: "machine-exec", machineId: "fixture", instanceId: "a".repeat(64), ownershipNonce: "fixture" },
};

async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Machine dispatch fixture deadline exceeded.")), 2_000);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

function controlResult(): SpawnCappedResult {
  return { exitCode: 0, stdout: JSON.stringify({ ok: true, fenced: false, contained: true, processGroups: 3 }),
    stderr: "", timedOut: false, truncated: false, stdoutBytes: 0, stderrBytes: 0 };
}

function executionResult(): SandboxExecResult {
  return { exitCode: 125, stdout: "", stderr: "", durationMs: 0, timedOut: false, truncated: false,
    evidence: { command: ["fixture"], cwd: workspace.rootDir, exitCode: 0, durationMs: 0, metadata: {} } };
}

function guarded(scope: WorkspaceTaskExecutionScope, assertCurrent: () => void): Promise<WorkspaceTaskContainment> {
  const contain = scope.containWithAuthority;
  expect(typeof contain === "function", "Machine fixture exposes guarded containment").toBe(true);
  if (!contain) throw new Error("Machine guarded containment is missing.");
  return deadline(contain.call(scope, assertCurrent));
}

function assertRefusal(result: WorkspaceTaskContainment): void {
  expect(result.scopeId === scopeId && !result.contained && result.reason === "authority_revoked"
    && result.containment === "unknown" && result.processGroups === 0, "Machine adapter refusal is fixed and unproved").toBe(true);
}

beforeEach(() => { dispatch.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

async function fixture() {
  const provider = createMachineExecSandboxProvider({ machine: { providerRef: "guarded-machine-fixture" } });
  if (!supportsSessionWorkspace(provider)) throw new Error("Machine session capability is missing.");
  const seams = provider as unknown as { inspectTaskWorkspace(workspace: SandboxWorkspace): Promise<SessionWorkspaceInspection["machine"]> };
  const inspect = vi.spyOn(seams, "inspectTaskWorkspace").mockResolvedValue(inspection.machine);
  const order: string[] = []; const calls: string[] = [];
  dispatch.mockImplementation((_binary, _instance, _script, _args, options) => {
    const call = JSON.parse(options?.stdin ?? "{}") as { action?: string };
    const action = call.action ?? "missing";
    calls.push(action); order.push(`dispatch:${action}`);
    return Promise.resolve(controlResult());
  });
  const scope = await deadline(provider.createWorkspaceTaskScope(workspace, scopeId));
  calls.length = 0; order.length = 0; dispatch.mockClear(); inspect.mockClear();
  return { provider, inspect, scope, order, calls };
}

describe("machine task dispatch authority", () => {
  it.each([{ id: "M1a", authorized: false }, { id: "M1b", authorized: true }])("$id", async row => {
    const f = await fixture(); const nested = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    let inspections = 0; let current = true; let checks = 0;
    f.inspect.mockImplementation(async () => {
      if (++inspections === 2) { nested.resolve(); await deadline(release.promise); }
      return inspection.machine;
    });
    const pending = guarded(f.scope, () => {
      checks++; f.order.push("guard"); queueMicrotask(() => f.order.push("yield"));
      if (!current) throw undefined;
    });
    try {
      await deadline(nested.promise);
      expect(checks === 3 && dispatch.mock.calls.length === 0, "M1 pauses after the wrapper assertion but before actual dispatch").toBe(true);
      current = row.authorized; release.resolve(); const result = await deadline(pending);
      if (row.authorized) {
        expect(result.contained && result.containment === "proved" && result.processGroups === 3, "M1 authorized adapter returns verified containment").toBe(true);
        expect(checks === 4 && f.calls.join(",") === "contain", "M1 authorized dispatch performs a distinct final gate check").toBe(true);
        const at = f.order.indexOf("dispatch:contain");
        expect(at > 0 && f.order[at - 1] === "guard", "M1 final authority check is adjacent to plumb without a microtask gap").toBe(true);
        const memo = await deadline(f.scope.contain());
        expect(memo.contained && !Object.hasOwn(memo, "containment") && dispatch.mock.calls.length === 1, "M1 only dispatched success populates the plain memo").toBe(true);
      } else {
        assertRefusal(result);
        expect(checks === 4 && dispatch.mock.calls.length === 0 && f.calls.length === 0, "M1 nested inspection revocation issues no plumb command").toBe(true);
        const plain = await deadline(f.scope.contain());
        expect(plain.contained && f.calls.join(",") === "contain" && checks === 4, "M1 adapter refusal leaves the plain memo empty and cutoff unguarded").toBe(true);
      }
    } finally { release.resolve(); await deadline(pending); }
  });

  it.each([{ id: "M2a", authorized: false }, { id: "M2b", authorized: true }])("$id", async row => {
    const f = await fixture(); const nested = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<SandboxExecResult>(); const executionEntered = Promise.withResolvers<void>();
    let inspections = 0; let current = true;
    vi.spyOn(f.provider, "exec").mockImplementation(() => { executionEntered.resolve(); return deadline(finish.promise); });
    f.inspect.mockImplementation(async () => {
      // Only contain inspects: first the scope wrapper, then the adapter.
      if (++inspections === 2) {
        nested.resolve();
        await deadline(release.promise);
      }
      return inspection.machine;
    });
    const running = f.scope.exec({ command: "fixture" });
    await deadline(executionEntered.promise);
    const pending = guarded(f.scope, () => {
      f.order.push("guard"); queueMicrotask(() => f.order.push("yield"));
      if (!current) throw undefined;
    });
    try {
      await deadline(nested.promise);
      expect(f.calls.length === 0 && dispatch.mock.calls.length === 0, "M2 both nested adapter inspections precede command dispatch").toBe(true);
      current = row.authorized; release.resolve(); const result = await deadline(pending);
      await deadline(new Promise<void>(resolve => setImmediate(resolve)));
      if (row.authorized) {
        expect(result.contained && result.containment === "proved", "M2 authorized active containment returns proof").toBe(true);
        expect(f.calls.filter(action => action === "kill-exec").length === 0 && f.calls.filter(action => action === "contain").length === 1,
          "M2 repeated gate checks do not self-join or duplicate the stop-listener command").toBe(true);
      } else {
        assertRefusal(result);
        expect(dispatch.mock.calls.length === 0 && f.calls.length === 0, "M2 revocation suppresses both kill-exec and contain at plumb").toBe(true);
      }
      finish.resolve(executionResult()); const terminal = await deadline(running);
      expect(!terminal.cancelled && !terminal.timedOut && terminal.exitCode === 125, "M2 guardian exit is not provider cancellation").toBe(true);
      if (row.authorized) {
        expect(f.calls.filter(action => action === "kill-exec").length === 0, "M2 guardian exit needs no per-exec cleanup").toBe(true);
        expect(f.order.every((event, index) => !event.startsWith("dispatch:") || f.order[index - 1] === "guard"),
          "M2 every authorized command has a final gate immediately before plumb").toBe(true);
      } else {
        expect(dispatch.mock.calls.length === 0, "M2 cancelled execution cannot promote the refused gate").toBe(true);
        const plain = await deadline(f.scope.contain());
        expect(plain.contained && f.calls.join(",") === "contain", "M2 neither suppressed command memoizes containment").toBe(true);
      }
    } finally { release.resolve(); finish.resolve(executionResult()); await deadline(pending); await deadline(running); }
  });
});
