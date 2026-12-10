// The run an ask_agent call's ask started in the asked agent (`ask.runId`, protocol calls.ts) as a link to that agent's
// run in Studio: one concern. The link names the page it was opened from (`from`), so the asked run's page can lead
// back to the turn that asked. An ask with no run (refused, not sent) or no agent id has no link.

import type { ReactElement } from "react";
import type { StudioAskOutcome, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { isGraphRoute, parseRoute, routeHash } from "../router/routes.js";

type AskedRun = Pick<StudioAskOutcome, "agentId" | "runId">;
export type NamedAskedRun = Pick<StudioAskOutcome, "agentId" | "agentName" | "runId">;

/** The hash that opens the asked agent's run, carrying `from` (a page's hash); undefined with no run or no agent id. */
export function askedRunHref(ask: AskedRun, from: string): string | undefined {
  if (ask.runId === null || ask.runId === "" || ask.agentId === null || ask.agentId === "") return undefined;
  const back = parseRoute(from);
  return routeHash({ kind: "entry", entryId: ask.agentId, runId: ask.runId, xray: 0, view: "trace", ...(back.kind === "home" ? {} : { from: routeHash(isGraphRoute(back) ? { ...back, from: undefined } : back) }) });
}

/**
 * The run linked by a sending call: the outcome’s run, a retained run linked beside a returned handle, or a
 * retained child identified on a running send before it returns.
 */
export function askedRunOf(call: Pick<StudioNodeToolCall, "ask" | "askedRunId" | "askedAgentId" | "toolName" | "status">): NamedAskedRun | undefined {
  const ask = Object.hasOwn(call, "ask") ? call.ask : undefined;
  const runId = ask?.runId ?? (Object.hasOwn(call, "askedRunId") ? call.askedRunId : undefined);
  if (runId === undefined || runId === "") return undefined;
  if (ask !== undefined) return { agentId: ask.agentId, agentName: ask.agentName, runId };
  const agentId = Object.hasOwn(call, "askedAgentId") ? call.askedAgentId : undefined;
  return call.toolName === "ask_agent" && call.status === "running" && agentId !== undefined && agentId !== "" ? { agentId, agentName: null, runId } : undefined;
}

/** "Open Travel Desk's run": the asked agent's run, from this page; nothing when the ask started no run. */
export function AskedRunLink({ ask }: { readonly ask: NamedAskedRun }): ReactElement | null {
  const href = askedRunHref(ask, typeof window === "undefined" ? "#/" : window.location.hash);
  if (href === undefined) return null;
  return <a className="asked-run-link" href={href} data-testid="asked-run-link" data-run-id={ask.runId}>Open {ask.agentName ?? ask.agentId}'s run</a>;
}
