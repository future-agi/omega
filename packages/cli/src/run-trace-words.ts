// Human output shared by remote run and trace reads. Older servers may omit the link and usage metadata.
const ASK_WORDS: Readonly<Record<string, string>> = {
  done: "answered", refused: "refused", not_sent: "not sent", timed_out: "timed out", failed: "failed", open: "open", running: "running"
};
export const OPEN_WAIT_WORDS = "stopped waiting; answer can be collected later";

/**
 * The words for an ask that stopped waiting with its answer still to collect. With the ask's handle known, they add the
 * exact collect call to make in the same thread:
 * `stopped waiting; answer can be collected later · collect it: ask_agent_result {"askId":"ask_1"} in the same thread`.
 */
export function openWaitWords(askId: string | undefined): string {
  return askId === undefined ? OPEN_WAIT_WORDS : `${OPEN_WAIT_WORDS} · collect it: ask_agent_result ${JSON.stringify({ askId })} in the same thread`;
}

/** An ask_agent call's handle: the call's own `askId`, else its kept result's `askId`; undefined when neither was recorded. */
export function askHandleOf(call: unknown): string | undefined {
  return text(field(call, "askId")) ?? text(field(field(call, "result"), "askId"));
}
export const UNKNOWN_USAGE_COST = "cost unknown (no call reported tokens)";
export const COLLECTION_FAILURE_NEXT = " · check ask_agent_result's code with --tree --json";

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}
function text(value: unknown): string | undefined { return typeof value === "string" && value.length > 0 ? value : undefined; }

export function askStatusWords(status: unknown): string | undefined {
  return typeof status === "string" ? field(ASK_WORDS, status) as string | undefined : undefined;
}

export interface AskedBy { readonly runId: string; readonly callId: string; readonly agentId: string; readonly agentName?: string; readonly question?: string }

export function askedByOf(view: unknown): AskedBy | undefined {
  const link = field(view, "askedBy");
  const runId = text(field(link, "runId")), callId = text(field(link, "callId")), agentId = text(field(link, "agentId"));
  const agentName = text(field(link, "agentName")), question = text(field(link, "question"));
  if (runId !== undefined && callId !== undefined && agentId !== undefined) {
    return { runId, callId, agentId, ...(agentName === undefined ? {} : { agentName }), ...(question === undefined ? {} : { question }) };
  }
  return undefined;
}

export function askedByLine(view: unknown): string | undefined {
  const link = askedByOf(view);
  if (link === undefined) return undefined;
  const kind = link.runId.startsWith("run_") ? "asked run" : link.runId.startsWith("workflow_run_") ? "workflow run" : "run";
  return `asked by ${link.agentName ?? link.agentId} (${kind} ${link.runId}, ask call ${link.callId})`
    + (link.question === undefined ? "" : `: ${JSON.stringify(link.question)}`);
}

/** The words for a collect that did not return an answer, distinct from the original ask's wait. */
export function collectionFailureWords(status: unknown): string | undefined {
  return status === "failed" ? "collect failed" : status === "timed_out" ? "collect timed out" : undefined;
}

function askedRunOutcome(status: unknown, sentAsk: unknown, handle?: string): string | undefined {
  const by = field(sentAsk, "collectedBy");
  const initial = field(sentAsk, "status"), collector = text(field(by, "callId"));
  const failure = collectionFailureWords(field(by, "status") ?? (status === "failed" ? status : undefined));
  if (collector !== undefined && failure !== undefined) return `${failure} in ${collector}${initial === "timed_out" ? " (ask wait timed out)" : ""}${COLLECTION_FAILURE_NEXT}`;
  if (status === "failed") return askStatusWords(status);
  if (initial === "timed_out") {
    if (collector !== undefined) return `timed out, collected by ${collector}`;
    if (field(sentAsk, "open") === true) return openWaitWords(handle);
  }
  if (initial === "open" && collector !== undefined) return `collected by ${collector}`;
  return askStatusWords(status);
}

function askedAgentName(agent: unknown): string {
  return text(field(agent, "agentName")) ?? text(field(agent, "agentId")) ?? "an agent";
}

function askedRunLine(runId: string, callId: string, kind: string, agent: unknown, status: unknown, sentAsk: unknown, handle?: string): string | undefined {
  const outcome = askedRunOutcome(status, sentAsk, handle);
  const name = askedAgentName(agent);
  return outcome === undefined ? undefined : `asked run ${runId}  ${name}  ${outcome}  ${kind} call ${callId}`;
}

/**
 * Forward links served with a trace tree or span read. `sentAsks` holds each sending call's ask by call id;
 * `sentHandles` its recorded askId, which a stopped ask's line names as the collect call to make.
 */
export function traceAskedLines(view: unknown, sentAsks?: ReadonlyMap<string, unknown>, sentHandles?: ReadonlyMap<string, string | undefined>): string[] {
  const links = field(view, "askedRuns");
  if (!Array.isArray(links)) return [];
  return links.slice(0, 10000).flatMap((link: unknown) => {
    const runId = text(field(link, "toRunId")) ?? text(field(link, "runId"));
    const sent = text(field(link, "askCallId")), callId = sent ?? text(field(link, "callId"));
    if (runId === undefined || callId === undefined) return [];
    const kind = sent === undefined && field(link, "toolName") === "ask_agent_result" ? "collect" : "ask";
    const ask = kind === "ask" ? sentAsks?.get(callId) : undefined;
    const askedId = text(field(ask, "runId"));
    const sentAsk = askedId === undefined || askedId === runId ? ask : undefined;
    return askedRunLine(runId, callId, kind, link, field(link, "status"), sentAsk, sentAsk === undefined ? undefined : sentHandles?.get(callId)) ?? [];
  });
}

/** Legacy run views can lack a handle on either side, but two recorded handles must agree. */
function matchingAskHandles(sender: unknown, collector: unknown): boolean {
  const handleOf = (call: unknown) => text(field(call, "askId")) ?? text(field(field(call, "result"), "askId"));
  const sent = handleOf(sender), collected = handleOf(collector);
  return sent === undefined || collected === undefined || sent === collected;
}

/** A run view lists sends with or without a child, and identifies the sender of a collected link when possible. */
export function runAskedLines(view: unknown): string[] {
  const raw = field(view, "askCalls"), calls: readonly unknown[] = Array.isArray(raw) ? raw : [];
  type Send = { callId: string; ask: unknown; call: unknown };
  const sent = new Map<string, Send>(), collected = new Map<string, Send | null>();
  const collectionKey = (ask: unknown, callId: string): string => {
    const agentId = text(field(ask, "agentId")) ?? "";
    return `${agentId.length}:${agentId}${callId}`;
  };
  for (const call of calls) {
    if (field(call, "toolName") !== "ask_agent") continue;
    const callId = text(field(call, "callId")), ask = field(call, "ask");
    if (callId === undefined) continue;
    const marker = field(ask, "collectedBy");
    const runId = text(field(ask, "runId")), by = text(field(marker, "callId"));
    if (runId !== undefined) sent.set(runId, { callId, ask, call });
    else if (by !== undefined) {
      const key = collectionKey(ask, by);
      collected.set(key, collected.has(key) ? null : { callId, ask, call });
    }
  }
  const lines = new Map<unknown, string>();
  for (const call of calls) {
    const kind = field(call, "toolName");
    if (kind !== "ask_agent" && kind !== "ask_agent_result") continue;
    const ask = field(call, "ask"), runId = text(field(ask, "runId")), callId = text(field(call, "callId"));
    if (callId === undefined) continue;
    const status = field(ask, "status");
    if (runId === undefined) {
      if (kind !== "ask_agent" || lines.has(call)) continue;
      const outcome = askedRunOutcome(status, ask, askHandleOf(call));
      if (outcome === undefined) continue;
      const notDispatched = status === "refused" || status === "not_sent";
      const code = notDispatched ? text(field(ask, "code")) : undefined;
      lines.set(call, `ask call ${callId}  ${askedAgentName(ask)}  ${outcome}${code === undefined ? "" : ` (${code})`}  ${notDispatched ? "no asked run" : "no asked run recorded"}`);
      continue;
    }
    const linkedSender = sent.get(runId);
    const markedSender = kind === "ask_agent_result" ? collected.get(collectionKey(ask, callId)) : undefined;
    const markerStatus = field(field(markedSender?.ask, "collectedBy"), "status");
    const origin = linkedSender ?? (markedSender != null && (markerStatus === undefined || markerStatus === status) &&
      matchingAskHandles(markedSender.call, call) ? markedSender : undefined);
    const line = askedRunLine(runId, origin?.callId ?? callId, origin != null || kind === "ask_agent" ? "ask" : "collect",
      ask, status, origin?.ask, origin == null ? undefined : askHandleOf(origin.call));
    // A collector can supply the sender's missing link. Replace its unlinked row in place.
    if (line !== undefined) lines.set(linkedSender === undefined && origin != null ? origin.call : runId, line);
  }
  const pending = field(view, "pendingAsks");
  if (Array.isArray(pending)) for (const ask of pending as unknown[]) {
    const callId = text(field(ask, "callId")), runId = text(field(ask, "runId"));
    if (callId === undefined) continue;
    const name = askedAgentName(ask);
    if (runId === undefined) lines.set(ask, `ask call ${callId}  ${name}  waiting for outcome  no asked run recorded`);
    else if (!lines.has(runId)) lines.set(runId, `asked run ${runId}  ${name}  waiting for outcome  ask call ${callId}`);
  }
  return [...lines.values()];
}

export function noTokenReports(calls: unknown, tokens: unknown): boolean {
  return typeof calls === "number" && calls > 0 && field(tokens, "reportedCalls") === 0;
}

/** Match Studio's distinction between no model calls, missing usage, and a reported count (including zero). */
export function tokenWords(calls: unknown, tokens: unknown, reported: string): string | undefined {
  if (calls === 0) return undefined;
  return noTokenReports(calls, tokens) ? "no token counts reported" : `tokens ${reported}`;
}

/** Shares HTTP 404 recovery steps between remote run and trace reads. */
export function missingRunMessage(runId: string, workflowRunId?: string): string {
  return `Run ${runId} was not found on this server (HTTP 404). `
    + (workflowRunId === undefined ? "" : `Use the enclosing workflow run ${workflowRunId}. `)
    + "If you copied an internal agent run ID from a trace file, use the enclosing workflow run ID instead. "
    + "On the same server and token, omega runs list --json lists workflow run IDs in runs[].id. "
    + "To list a workflow's recorded agent run IDs, run omega runs get <workflow-run-id> --json and check run.agentRuns.";
}
