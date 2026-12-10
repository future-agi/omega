// The passive candidate lifecycle, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off). A staged start loads the project's code
// and then waits at the staged code-ready listener: no store, recovery, cron, notice or listener starts until an explicit
// admission enable. Also the revision digest `omega serve` runs under and the cron loop's revision fence.
import { randomUUID } from "node:crypto";
import { createId } from "@omega/core";
import { revisionOverlapEnabled, type StudioCronSchedulerOptions, type StudioDevStore, type StudioWorkerHost } from "@omega/studio";

/** Called by startAgentServer once the project's code is loaded and before anything else starts; it continues when this resolves. */
export interface AgentServerStage {
  codeReady(worker: StudioWorkerHost): Promise<void>;
}

/** One staged start: `code` resolves once the code is loaded; `admit()` lets the start continue and `refuse()` ends it. */
export function createAdmissionGate() {
  let loaded!: () => void, admit!: () => void, refuse!: (error: Error) => void;
  const code = new Promise<void>((resolve) => { loaded = resolve; });
  const admitted = new Promise<void>((resolve, reject) => { admit = resolve; refuse = reject; });
  admitted.catch(() => undefined);
  const stage: AgentServerStage = { codeReady: async () => { loaded(); await admitted; } };
  return { code, stage, admit: () => admit(), refuse: () => refuse(new Error("Staged revision closed before admission")) };
}

/** Flag on only: the digest of the code this server runs (OMEGA_DEPLOY_REVISION_DIGEST, `sha256:<64 lowercase hex>`); empty or unset is none. */
export function serveRevisionDigest(env: NodeJS.ProcessEnv): string | undefined {
  const value = revisionOverlapEnabled() && Object.hasOwn(env, "OMEGA_DEPLOY_REVISION_DIGEST") ? env.OMEGA_DEPLOY_REVISION_DIGEST : undefined;
  if (value === undefined || value === "") return undefined;
  if (!/^sha256:[0-9a-f]{64}$/.test(value)) throw new Error("OMEGA_DEPLOY_REVISION_DIGEST must be sha256:<64 lowercase hex digits>");
  return value;
}

/**
 * With revision overlap on, a managed runtime and a digest, cron claims are fenced by this runtime's admitted generation. With a run store URL
 * (`external`) the generation is checked in a gate on that database, so it is read through `verify`, which answers with a promise.
 */
export function serveCronRevision(managed: { readonly identity: NonNullable<StudioCronSchedulerOptions["revision"]>["runtime"]; check(): number; verify?(): Promise<number> } | undefined,
  revisionDigest: string | undefined, external = false): StudioCronSchedulerOptions["revision"] {
  return managed === undefined || revisionDigest === undefined || !revisionOverlapEnabled() ? undefined
    : { runtime: managed.identity, revisionDigest, admittedGeneration: external && managed.verify !== undefined ? () => managed.verify!() : () => managed.check(), newRunId: () => createId("workflow_run") };
}

/** The pre-body admission handshake: one private ticket per fresh-work request, issued before its body is forwarded. */
export interface ServeAdmission {
  /** A ticket's request id, or "switching" while a switch holds its barrier. Throws once this runtime lost admission. */
  issue(): Promise<string>;
  /** Studio answered: accepted (2xx) consumes the ticket, anything else is a confirmed cancellation. */
  settle(requestId: string, accepted: boolean): Promise<void>;
}
/** Flag on and a managed runtime only. A ticket's deadline is the front's existing body timeout (Node's default request timeout). */
export function serveAdmission(store: Pick<StudioDevStore, "revisionLedger">, managed: { readonly identity: NonNullable<StudioCronSchedulerOptions["revision"]>["runtime"] } | undefined): ServeAdmission | undefined {
  if (managed === undefined || !revisionOverlapEnabled()) return undefined;
  const deploymentId = managed.identity.deploymentId;
  return {
    issue: async () => {
      const requestId = randomUUID();
      return (await store.revisionLedger.issueAdmissionTicket({ deploymentId, requestId, runtime: managed.identity, bodyTimeoutMs: 300_000 })).issued ? requestId : "switching";
    },
    settle: async (requestId, accepted) => { await store.revisionLedger.settleAdmissionTicket({ deploymentId, requestId, accepted }); }
  };
}
