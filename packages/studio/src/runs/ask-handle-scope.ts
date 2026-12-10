import type { StudioExecutionContext } from "../run-execution.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { keepReplicaIncarnation } from "./replica-lease.js";
import type { StudioStoredRunPolicy } from "./durability.js";

const HEADER = "x-omega-ask-principal";
const OPERATOR = "studio-operator";
const STAMP = /^[0-9a-f]{64}$/;

export async function recordedStudioAskPrincipal({ devStore }: StudioServerState, runId: string): Promise<string | undefined> {
  const policy = devStore.runStoreExternal ? await devStore.records.policies?.get(runId) : devStore.policies.get(runId);
  return studioAskPrincipalOfPolicy(policy);
}

export function studioAskPrincipalOfPolicy(policy: StudioStoredRunPolicy | undefined): string | undefined {
  const principal = policy !== undefined && Object.hasOwn(policy, "askPrincipal") ? policy.askPrincipal : undefined;
  return typeof principal === "string" && (principal === OPERATOR || STAMP.test(principal)) ? principal : undefined;
}

export interface StudioAskHandleBinding {
  /** Partition unique to this Studio server start. */
  readonly workspaceId: string;
  /** Partition of the principal verified by the front or by standalone Studio. */
  readonly userId: string;
  /** The recorded thread, or null for a stateless run. */
  readonly threadId: string | null;
  /** Studio's durable run ID, set in advance for a queued or continued run. */
  readonly runId?: string;
}

function askPrincipal({ req, state, tokenAccepted }: StudioRouteContext): string | undefined {
  if (tokenAccepted !== true) return undefined;
  if (state.identity.mode !== "serve") return state.privateAskPrincipal === true ? undefined : OPERATOR;
  if (state.privateAskPrincipal !== true) return undefined;
  const header = Object.hasOwn(req.headers, HEADER) ? req.headers[HEADER] : undefined;
  if (typeof header !== "string" || !STAMP.test(header)) return undefined;
  const raw = req.rawHeaders ?? [];
  let count = 0;
  for (let i = 0; i < raw.length; i += 2) if (raw[i]?.toLowerCase() === HEADER) count++;
  return count === 1 ? header : undefined;
}

export function withStudioAskHandleBinding(
  context: StudioRouteContext, execution: StudioExecutionContext, threadId: string | null
): StudioExecutionContext {
  return bind(execution, threadId, askPrincipal(context));
}

/** Rebuild a recorded run's authority in this server's partition, not the partition of the server it ran on before. */
export function restoreStudioAskHandleBinding(
  state: Pick<StudioServerState, "identity" | "privateAskPrincipal">, execution: StudioExecutionContext,
  threadId: string | null, principal: string | undefined
): StudioExecutionContext {
  const valid = state.identity?.mode === "serve"
    ? state.privateAskPrincipal === true && principal !== undefined && STAMP.test(principal)
    : state.privateAskPrincipal !== true && principal === OPERATOR;
  return bind(execution, threadId, valid ? principal : undefined);
}

/** The decider authorizes the action, but cannot endow the resumed run with a different principal's handles. */
export function authorizeStudioAskContinuation(context: StudioRouteContext, execution: StudioExecutionContext): StudioExecutionContext {
  const principal = askPrincipal(context);
  return principal !== undefined && execution.askHandles?.userId === principal ? execution : bind(execution, null, undefined);
}

function bind(execution: StudioExecutionContext, threadId: string | null, userId: string | undefined): StudioExecutionContext {
  const askHandles = userId === undefined ? null : { workspaceId: execution.server, userId, threadId };
  return keepReplicaIncarnation({ ...execution, askHandles }, execution);
}
