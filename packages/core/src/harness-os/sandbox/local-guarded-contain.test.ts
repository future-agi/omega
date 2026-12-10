import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnCapped, type SpawnCappedResult } from "./exec.js";
import { LocalSandboxProvider } from "./local-provider.js";
import { localSessionRequest } from "./local-session-workspace.js";
import { SESSION_TASK_NOT_DISPATCHED } from "./session-task-scope.js";
import type { SessionWorkspaceInspection, WorkspaceTaskContainment, WorkspaceTaskExecutionScope } from "./session-workspace.js";
import type { SandboxExecInput, SandboxExecResult, SandboxWorkspace } from "./types.js";

vi.mock("./exec.js", async importOriginal => ({
  ...await importOriginal<typeof import("./exec.js")>(), spawnCapped: vi.fn(),
}));
vi.mock("./local-session-workspace.js", async importOriginal => ({
  ...await importOriginal<typeof import("./local-session-workspace.js")>(), localSessionRequest: vi.fn(),
}));

const dispatch = vi.mocked(spawnCapped);
const workspace: SandboxWorkspace = {
  id: "guarded-local-workspace", providerId: "fixture", rootDir: "/fixture", createdAt: "2026-01-01T00:00:00.000Z",
};
const inspection: SessionWorkspaceInspection = {
  workspaceId: workspace.id, rootDir: workspace.rootDir,
  machine: { providerKind: "local", machineId: "fixture", instanceId: "fixture", ownershipNonce: "fixture" },
};
// Existing local-project-workspace tests also access this private seam. The real
// runSessionControl is never replaced here: the assertions observe spawnCapped.
type LocalSeams = {
  inspectTaskWorkspace(workspace: SandboxWorkspace): Promise<void>;
  executeWorkspaceCommand(workspace: SandboxWorkspace, input: SandboxExecInput): Promise<SandboxExecResult>;
  resolveSessionBase(workspace: SandboxWorkspace, base: string): Promise<string>;
  runSessionControl(script: string, stdin: string, gate?: () => boolean): Promise<SpawnCappedResult | typeof SESSION_TASK_NOT_DISPATCHED>;
};

async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Local dispatch fixture deadline exceeded.")), 2_000);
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
  if (!contain) throw new Error("Local guarded containment is missing.");
  return deadline(contain.call(scope, assertCurrent));
}

beforeEach(() => { dispatch.mockReset(); vi.mocked(localSessionRequest).mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

async function fixture(recover = false) {
  const provider = new LocalSandboxProvider(); const seams = provider as unknown as LocalSeams;
  vi.spyOn(seams, "inspectTaskWorkspace").mockResolvedValue(undefined);
  const calls: string[] = []; const order: string[] = [];
  dispatch.mockImplementation(options => {
    const call = JSON.parse(options.stdin ?? "{}") as { action?: string };
    const action = call.action ?? "missing";
    calls.push(action); order.push(`dispatch:${action}`);
    return Promise.resolve(controlResult());
  });
  let scope: WorkspaceTaskExecutionScope;
  if (recover) {
    vi.spyOn(seams, "resolveSessionBase").mockResolvedValue("/fixture-control");
    vi.mocked(localSessionRequest).mockResolvedValue({ value: {}, machine: inspection.machine });
    scope = await deadline(provider.recoverWorkspaceTaskScopeForCleanup({ ...workspace,
      projectAttachment: { kind: "existing-project", controlDir: "/fixture-control/attachment", rootDevice: "1", rootInode: "2" },
    }, "guarded-local-fixture", { approvedBaseDir: "/fixture-control", ownershipScope: "fixture" }));
  } else scope = await deadline(provider.createWorkspaceTaskScope(workspace, "guarded-local-fixture"));
  calls.length = 0; order.length = 0; dispatch.mockClear();
  return { seams, scope, calls, order };
}

describe("local task dispatch authority", () => {
  it.each([
    { id: "L1a", active: false, authorized: false, recover: false },
    { id: "L1b", active: false, authorized: true, recover: false },
    { id: "L1c", active: true, authorized: false, recover: false },
    { id: "L1d", active: true, authorized: true, recover: false },
    { id: "L1e", active: false, authorized: false, recover: true },
    { id: "L1f", active: false, authorized: true, recover: true },
  ])("$id", async row => {
    const f = await fixture(row.recover); const finish = Promise.withResolvers<SandboxExecResult>();
    vi.spyOn(f.seams, "executeWorkspaceCommand").mockImplementation(() => deadline(finish.promise));
    const running = row.active ? f.scope.exec({ command: "fixture" }) : undefined;
    let checks = 0; let atBoundary = false; let boundaryRefusals = 0;
    const realControl = f.seams.runSessionControl.bind(f.seams);
    vi.spyOn(f.seams, "runSessionControl").mockImplementation((script, stdin, gate) => {
      atBoundary = true; try { return realControl(script, stdin, gate); } finally { atBoundary = false; }
    });
    try {
      const result = await guarded(f.scope, () => {
        checks++; f.order.push("guard"); queueMicrotask(() => f.order.push("yield"));
        // Entry and wrapper checks pass. Only runSessionControl's final gate
        // discovers the loss of authority, immediately before spawnCapped.
        if (!row.authorized && atBoundary) { boundaryRefusals++; throw undefined; }
      });
      await deadline(new Promise<void>(resolve => setImmediate(resolve)));
      if (row.authorized) {
        expect(result.contained && result.containment === "proved", "L1 authorized local containment returns proof").toBe(true);
        expect(f.calls.filter(action => action === "contain").length === 1
          && f.calls.filter(action => action === "kill-exec").length === 0, "L1 authorized local commands each dispatch once").toBe(true);
      } else {
        expect(!result.contained && result.reason === "authority_revoked" && result.containment === "unknown"
          && result.processGroups === 0, "L1 final local gate maps to an unproved refusal").toBe(true);
        expect(checks >= 4 && boundaryRefusals === 1 && dispatch.mock.calls.length === 0, "L1 boundary-only revocation dispatches neither contain nor kill-exec").toBe(true);
      }
      finish.resolve(executionResult()); if (running) await deadline(running);
      if (row.authorized) {
        expect(f.order.every((event, index) => !event.startsWith("dispatch:") || f.order[index - 1] === "guard"),
          "L1 every actual local dispatch immediately follows its gate without yielding").toBe(true);
      } else expect(dispatch.mock.calls.length === 0, "L1 terminal cancellation does not bypass local refusal").toBe(true);
      const plain = await deadline(f.scope.contain());
      expect(plain.contained && !Object.hasOwn(plain, "containment") && f.calls.filter(action => action === "contain").length === 1,
        "L1 suppressed dispatch never memoizes and plain safety cutoff remains available").toBe(true);
    } finally { finish.resolve(executionResult()); if (running) await deadline(running); }
  });

  it("L2", async () => {
    const f = await fixture(); let checks = 0;
    const refused = await deadline(f.seams.runSessionControl("fixture", "{}", () => { checks++; return false; }));
    expect(refused === SESSION_TASK_NOT_DISPATCHED && checks === 1 && dispatch.mock.calls.length === 0,
      "L2 false dispatch gate returns only the fixed sentinel and starts no process").toBe(true);
    const result = await deadline(f.seams.runSessionControl("fixture", "{}"));
    expect(result.exitCode === 0 && dispatch.mock.calls.length === 1, "L2 omitted gate preserves ordinary local dispatch").toBe(true);
  });
});
