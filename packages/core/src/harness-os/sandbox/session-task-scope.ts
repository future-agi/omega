import { createHash, randomBytes } from "node:crypto";
import { SESSION_TASK_CONTROL, SESSION_TASK_GUARDIAN } from "./session-task-script.js";
import { SandboxError } from "./errors.js";
import { positiveOr } from "./exec.js";
import { SessionWorkspaceError, type WorkspaceTaskContainment, type WorkspaceTaskExecutionScope } from "./session-workspace.js";
import type { SandboxExecInput, SandboxExecResult, SandboxOutputObserver, SandboxWorkspace } from "./types.js";

/** Bind guardian admission to the active epoch without putting its recovery token in argv. */
export function projectGuardianSelection(workspace: SandboxWorkspace): string {
  const attachment = workspace.projectAttachment;
  if (!attachment || !/^[a-f0-9]{64}$/u.test(workspace.recoveryToken ?? "")) {
    throw new SessionWorkspaceError("workspace_unavailable", "Project guardian requires its ownership epoch.");
  }
  return JSON.stringify({ workspaceId: workspace.id, createdAt: workspace.createdAt, rootDir: workspace.rootDir,
    rootDevice: attachment.rootDevice, rootInode: attachment.rootInode,
    ownershipEpoch: createHash("sha256").update(`${workspace.providerId}\0${workspace.recoveryToken}`).digest("hex") });
}

/** Inspect only daemon-owned task registries when detaching an existing project after a crash. */
export async function containSessionTaskScopes(input: {
  controlRoot: string;
  control: SessionTaskControl;
}): Promise<void> {
  const scan = await input.control(String.raw`
import json,os,re,stat,sys
root=json.load(sys.stdin)['root'];meta=os.path.dirname(root)+'/.omega-session-ownership'
if os.path.realpath(root)!=root or os.path.realpath(meta)!=meta:raise ValueError('Noncanonical control directory')
fd=os.open(meta,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW);scopes=[];count=0
try:
 with os.scandir(fd) as entries:
  for entry in entries:
   count+=1
   if count>10000:raise ValueError('Task registry enumeration limit')
   if not re.fullmatch(r'[a-f0-9]{64}',entry.name):continue
   area=os.open(entry.name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
   try:
    try:source=os.open('scope.json',os.O_RDONLY|os.O_NOFOLLOW,dir_fd=area)
    except FileNotFoundError:continue
    with os.fdopen(source) as stream:
     if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):raise ValueError('Invalid task registry')
     raw=stream.read(16385)
    if len(raw)>16384:raise ValueError('Oversized task registry')
    if json.loads(raw).get('root')==root:scopes.append(entry.name)
   finally:os.close(area)
finally:os.close(fd)
print(json.dumps(scopes))
`, JSON.stringify({ root: input.controlRoot }));
  let scopes: unknown;
  try { scopes = JSON.parse(scan.stdout); } catch { /* Fail closed below. */ }
  if (scan.exitCode !== 0 || scan.truncated || !Array.isArray(scopes)
    || scopes.some(scope => typeof scope !== "string" || !/^[a-f0-9]{64}$/u.test(scope))) {
    throw new SessionWorkspaceError("workspace_unavailable", "Attached project task registries could not be inspected.");
  }
  for (const scope of scopes) {
    const run = await input.control(SESSION_TASK_CONTROL, JSON.stringify({ action: "contain", root: input.controlRoot, scope }));
    let result: { ok?: boolean; contained?: boolean } = {};
    try { result = JSON.parse(run.stdout); } catch { /* Fail closed below. */ }
    if (run.exitCode !== 0 || run.truncated || result.ok !== true || result.contained !== true) {
      throw new SessionWorkspaceError("workspace_unavailable", "Attached project task containment could not be verified.");
    }
  }
}

export async function createSessionTaskScope(input: {
  workspace: SandboxWorkspace;
  scopeId: string;
  defaultTimeoutMs: number;
  inspect: () => Promise<unknown>;
  /** Optional proof-only cleanup inspection for an attached project that has moved. */
  inspectCleanup?: () => Promise<unknown>;
  /** Recovery never enables execution; an unstarted project lease gets only a durable fenced tombstone. */
  cleanupOnly?: boolean;
  execute: (request: SandboxExecInput, onOutput?: SandboxOutputObserver) => Promise<SandboxExecResult>;
  control: SessionTaskControl;
  /** Explicit provider declaration: control consumes its gate at the actual dispatch primitive. */
  controlGate?: true;
}): Promise<WorkspaceTaskExecutionScope> {
  const workspace = runOutsideDispatchAuthority(() => snapshotTaskWorkspace(ownField(input, "workspace")!));
  if (!input.scopeId || input.scopeId.length > 512 || /[\u0000-\u001f]/u.test(input.scopeId)) throw new SessionWorkspaceError("workspace_path_refused", "Task scope identity is invalid.");
  const scope = createHash("sha256").update(`${workspace.id}\0${input.scopeId}`).digest("hex");
  // Trusted guardian state belongs to the daemon, not to an attached user project.
  // The execute callback still uses workspace.rootDir as the real command cwd.
  const controlRoot = workspace.projectAttachment?.controlDir ?? workspace.rootDir;
  let final: Promise<WorkspaceTaskContainment> | undefined;
  const active = new Set<TaskExecCleanup>(); const authority = new TaskScopeAuthority(input.scopeId);
  const control = async (action: string, execId?: string, guard?: TaskControlAuthority): Promise<TaskContainmentControlResult> => {
    let denied = false; const dispatch = (): boolean => { const permitted = guard?.check() ?? true; if (!permitted) denied = true; return permitted; }; if (!dispatch()) return { notDispatched: true }; const inspect = action === "create" ? input.inspect : input.inspectCleanup ?? input.inspect; try { await (guard ? runWithDispatchAuthority(dispatch, inspect) : runUnguarded(inspect)); } catch (error) { if (denied) return { notDispatched: true }; throw error; } if (!dispatch()) return { notDispatched: true };
    let consumed = false; let allowed = false; let open = true;
    const gate = (): boolean => { if (!open) return false; consumed = true; allowed = dispatch(); return allowed; };
    let run: Awaited<ReturnType<SessionTaskControl>>;
    try {
      const invoke = () => input.control(SESSION_TASK_CONTROL, JSON.stringify({ action, root: controlRoot, scope,
        ...(workspace.projectAttachment ? { projectSession: true } : {}), ...(execId ? { execId } : {}) }), guard ? gate : undefined, action === "contain" ? () => {
          if (open && !denied && (!guard || (consumed && allowed))) for (const cleanup of active) cleanup.markContained();
        } : undefined); run = await (guard ? runWithDispatchAuthority(dispatch, invoke) : runUnguarded(invoke));
    } catch (error) {
      if (denied) return { notDispatched: true }; if (guard?.requiresGate && !consumed) { guard.rejectDispatch(); return { notDispatched: true }; }
      throw error;
    } finally { open = false; }
    if (guard?.requiresGate && !consumed) { guard.rejectDispatch(); return { notDispatched: true }; }
    if (denied || (guard?.requiresGate && !allowed) || ownField(run, "notDispatched") === true) return { notDispatched: true }; let result: { ok?: boolean; fenced?: boolean; contained?: boolean; processGroups?: number; reason?: string } = {};
    try { result = JSON.parse(run.stdout) as typeof result; } catch { /* Fail closed below. */ }
    if (run.exitCode !== 0 || run.truncated || result.ok !== true) throw new SessionWorkspaceError("workspace_unavailable", result.reason ?? "Task scope containment could not be verified.");
    return result;
  };
  const restored = await control(input.cleanupOnly ? "recover" : "create");
  // Missing/corrupt state must not grant execution; containment remains available for recovery.
  let fenced = input.cleanupOnly === true || restored.fenced !== false;
  return {
    scopeId: input.scopeId, ...(ownField(input, "controlGate") === true ? authority.capability({ control, fence: () => { fenced = true; }, getFinal: () => final, setFinal: value => { final = value; } }) : {}),
    async exec(request, onOutput) {
      if (fenced) throw new SessionWorkspaceError("workspace_busy", "Task execution scope is fenced.");
      if (typeof request.command !== "string" || !request.command.trim()) throw new SandboxError("invalid_command", "SandboxExecInput.command must be a non-empty string.");
      request.signal?.throwIfAborted();
      const controller = new AbortController(); const cleanup = new TaskExecCleanup(controller, randomBytes(16).toString("hex"), control);
      const abort = (): void => cleanup.abort(request.signal?.reason);
      request.signal?.addEventListener("abort", abort, { once: true });
      active.add(cleanup);
      const execId = cleanup.execId;
      const stop = (): void => { void cleanup.kill().catch(() => undefined); };
      controller.signal.addEventListener("abort", stop, { once: true });
      let result: SandboxExecResult | undefined;
      try {
        // Isolate trusted guardian imports from the workspace and Python startup hooks. The
        // user's command/argv follows unchanged; its normal project imports remain available.
        result = await runOutsideDispatchAuthority(() => input.execute({ ...request, command: "python3", args: ["-I", "-S", "-c", SESSION_TASK_GUARDIAN, controlRoot, scope, execId,
          String(positiveOr(request.timeoutMs, input.defaultTimeoutMs)), ...(workspace.projectAttachment ? ["--omega-project-session",
            projectGuardianSelection(workspace)] : []), request.command, ...(request.args ?? [])], signal: controller.signal }, onOutput));
        const cancelled = result.timedOut || result.cancelled; if (cancelled || controller.signal.aborted) await cleanup.kill(true);
        const metadata = { ...result.evidence.metadata }; delete metadata.taskScopeContained;
        return { ...result, evidence: { ...result.evidence, command: [request.command, ...(request.args ?? [])], metadata: { ...metadata, sessionTaskScopeId: input.scopeId, supervisedProcessSession: true, ...(cleanup.contained ? { taskScopeContained: true as const } : {}) } } };
      } catch (error) {
        await cleanup.kill(true).catch(() => { /* Final task containment remains mandatory and may fence the session. */ });
        throw error;
      } finally {
        active.delete(cleanup);
        request.signal?.removeEventListener("abort", abort);
        controller.signal.removeEventListener("abort", stop);
      }
    },
    contain() {
      if (final) { for (const cleanup of active) cleanup.abort(); return final; }
      fenced = true;
      for (const cleanup of active) cleanup.abort(new Error("Task execution scope was contained."));
      final = (async () => {
        try {
          const result = await control("contain");
          return authority.record({ scopeId: input.scopeId, contained: result.contained === true, processGroups: result.processGroups ?? 0, checkedAt: new Date().toISOString() });
        } catch (error) {
          return { scopeId: input.scopeId, contained: false, processGroups: 0, checkedAt: new Date().toISOString(), reason: error instanceof SessionWorkspaceError ? error.message : "Task containment was not verified." };
        }
      })();
      return final;
    },
  };
}

/** One invocation's refusal is sticky across all of its asynchronous control paths. */
class TaskContainmentGuard {
  readonly requiresGate = true;
  refused = false;
  dispatchUnverified = false;
  constructor(private readonly assertCurrent: () => void) {}

  rejectDispatch(): void { this.dispatchUnverified = true; this.refused = true; }

  check(): boolean {
    if (this.refused) return false;
    const assertCurrent = this.assertCurrent;
    try { runOutsideDispatchAuthority(assertCurrent); return true; }
    catch { this.refused = true; return false; } // Never bind or inspect the thrown value.
  }
}

type TaskContainmentControlResult = { fenced?: boolean; contained?: boolean; processGroups?: number; reason?: string; notDispatched?: true };
interface TaskContainmentContext {
  control(action: string, execId?: string, guard?: TaskControlAuthority): Promise<TaskContainmentControlResult>;
  fence(): void;
  getFinal(): Promise<WorkspaceTaskContainment> | undefined;
  setFinal(result: Promise<WorkspaceTaskContainment>): void;
}

/** Scope-local proof; execution cleanup authority is independent of abort reasons. */
class TaskScopeAuthority {
  private verifiedProcessGroups: number | undefined;
  constructor(private readonly scopeId: string) {}

  record(result: WorkspaceTaskContainment): WorkspaceTaskContainment {
    if (result.contained === true) this.verifiedProcessGroups = result.processGroups;
    return result; // Plain contain() retains its original object and exact field set.
  }

  private refusal(guard: TaskContainmentGuard): WorkspaceTaskContainment {
    guard.refused = true; const proof = guard.dispatchUnverified ? undefined : this.verifiedProcessGroups;
    return { scopeId: this.scopeId, contained: false, processGroups: proof ?? 0,
      checkedAt: new Date().toISOString(), reason: "authority_revoked",
      containment: proof === undefined ? "unknown" : "proved" };
  }

  private withProof(result: WorkspaceTaskContainment): WorkspaceTaskContainment {
    return { ...result, containment: result.contained === true ? "proved" : "unknown" };
  }

  capability(context: TaskContainmentContext): Pick<WorkspaceTaskExecutionScope, "containWithAuthority"> {
    return { containWithAuthority: async (assertCurrent: () => void): Promise<WorkspaceTaskContainment> => {
      const guard = new TaskContainmentGuard(assertCurrent);
      // Entry refusal must not fence, abort, inspect, dispatch, or change the plain memo.
      if (!guard.check()) return this.refusal(guard);
      const final = context.getFinal();
      if (final) {
        const result = await final;
        return guard.check() ? this.withProof(result) : this.refusal(guard);
      }
      context.fence();
      // Guarded containment never aborts exec controllers. The one gated contain
      // command stops guardians; their parents settle on result-pipe EOF.
      let result: WorkspaceTaskContainment;
      try {
        const controlled = await context.control("contain", undefined, guard); if (controlled.notDispatched) return this.refusal(guard);
        result = { scopeId: this.scopeId, contained: controlled.contained === true,
          processGroups: controlled.processGroups ?? 0, checkedAt: new Date().toISOString() };
      } catch (error) {
        result = { scopeId: this.scopeId, contained: false, processGroups: 0, checkedAt: new Date().toISOString(),
          reason: error instanceof SessionWorkspaceError ? error.message : "Task containment was not verified." };
      }
      if (guard.refused) return this.refusal(guard);
      this.record(result);
      // Never publish an in-flight guarded promise: a refusal must leave M6's
      // unguarded contain() free to dispatch its own safety cutoff.
      if (!context.getFinal()) context.setFinal(Promise.resolve(result));
      return this.withProof(result);
    } };
  }
}


/** Rechecked by the adapter after its final await, synchronously before dispatch. */
interface TaskControlAuthority { readonly requiresGate?: true; check(): boolean; rejectDispatch(): void }
type TaskControl = TaskContainmentContext["control"];

/** Independent cleanup never creates a guarded store or consults containment authority. */
class TaskExecCleanup {
  private pending: Promise<TaskContainmentControlResult> | undefined;
  contained = false;

  constructor(private readonly controller: AbortController, readonly execId: string, private readonly control: TaskControl) {}

  // Only the contain command's actual primitive marks the active execution.
  markContained(): void { this.contained = true; }

  abort(reason?: unknown): void {
    // User cancellation and plain containment share the original one-shot abort.
    // Repeated/memoized plain requests must not synthesize another stop event.
    if (!this.controller.signal.aborted) this.controller.abort(reason);
  }

  kill(retryJoined = false): Promise<TaskContainmentControlResult> {
    const joined = this.pending;
    if (joined) {
      // A terminal result may arrive before an independent inspection fails (in
      // particular local filesystem preparation). It must retry that joined
      // failure, not turn a cancelled result into workspace_unavailable.
      return retryJoined ? joined.catch(() => this.kill()) : joined;
    }
    // No fake guard, reservation or nested guarded store: start inspection in
    // the same turn as the stop event, before the separate plain contain command.
    const result = runUnguarded(() => this.control("kill-exec", this.execId));
    this.pending = result;
    const finished = (): void => { if (this.pending === result) this.pending = undefined; };
    void result.then(finished, finished);
    return result;
  }
}

/**
 * Provider control contract: finish ALL asynchronous preparation, then call gate
 * synchronously immediately before spawn/plumb/exec. A false gate issues nothing
 * and returns SESSION_TASK_NOT_DISPATCHED; never report it as command success.
 * Omitted gates preserve ordinary command dispatch. Gates may be called more than
 * once (the scope also checks defensively), and must never be awaited.
 * onDispatch is an internal witness: use runWithDispatchAcknowledgement around
 * only the final command primitive, never around inspection/preparation. It is
 * independent of abort listeners and is not a cleanup permission or public input.
 */
export type SessionTaskControl = (script: string, stdin: string, gate?: () => boolean, onDispatch?: () => void) => Promise<{
  exitCode: number; stdout: string; truncated: boolean; notDispatched?: true;
}>;

/** Value-free refusal sentinel, shared by every task-scope control adapter. */
export const SESSION_TASK_NOT_DISPATCHED = Object.freeze({ exitCode: -1, stdout: "", truncated: false, notDispatched: true } as const);


/**
 * CLASS INVARIANT: guarded containment checks authority at EVERY process primitive
 * in inspection and its single contain control. It never aborts an exec, so it
 * cannot consume provider cancellation listeners or grant terminal cleanup.
 * Independent user/plain/timeout cleanup remains unguarded and unchanged.
 */
import { ownField } from "../../own-fields.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { runOutsideDispatchAuthority, runUnguarded, runWithDispatchAuthority } from "./dispatch-authority.js";

import { snapshotTaskWorkspace } from "./task-workspace-snapshot.js";
