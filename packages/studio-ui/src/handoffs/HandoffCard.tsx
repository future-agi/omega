// One handoff route's card (UX spec §4.15 "Handoffs"): "HANDOFF researcher -> writer", the policy as the spec
// declares it, the approval it needs, and this run's delegations along it (time and a short summary). Only what the
// spec and the run's stored events say.

import type { ReactElement } from "react";
import type { StudioHandoffGraph, StudioHandoffRouteFold } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";

/** What the runtime writes for a step without a description of its own (core workflow.ts): names of the code, no words of a person. */
const UNSAID = /^Execute workflow node '[^']*' in '.*'\.$/s;

export interface HandoffCardProps {
  readonly fold: StudioHandoffRouteFold;
  readonly graph: StudioHandoffGraph;
  readonly runId: string | undefined;
  readonly close: () => void;
}

export function HandoffCard({ fold, graph, runId, close }: HandoffCardProps): ReactElement {
  const { route, delegations } = fold;
  const name = (agentId: string) => graph.agents.find((agent) => agent.agentId === agentId)?.name ?? agentId;
  const policy = route.policy;
  return (
    <section className="handoff-card" data-testid="handoff-card" data-route-id={route.id}
      aria-label={`Handoff ${name(route.fromAgentId)} to ${name(route.toAgentId)}`}>
      <header className="handoff-card-head">
        <h2 className="panel-title"><span className="panel-kicker">Handoff</span> {name(route.fromAgentId)} → {name(route.toAgentId)}</h2>
        <button type="button" className="icon-button" aria-label="Close handoff" onClick={close} data-testid="handoff-card-close"><Icon name="cross" /></button>
      </header>
      <dl className="handoff-facts">
        <dt>Approval</dt>
        <dd data-testid="handoff-approval">{route.requireApproval ? "Needed: a run waits for an approval before the target starts" : "Not needed"}</dd>
        <dt>Declared in</dt><dd>{route.declaredIn.map((place) => (place === "handoffs" ? "handoffs" : "a handoff policy")).join(" and ")}</dd>
        {policy?.purpose !== null && policy?.purpose !== undefined && <><dt>Purpose</dt><dd data-testid="handoff-purpose">{policy.purpose}</dd></>}
        {policy?.trustLevel !== null && policy?.trustLevel !== undefined && <><dt>Trust</dt><dd>{policy.trustLevel}</dd></>}
        {policy?.trustDomain !== null && policy?.trustDomain !== undefined && <><dt>Domain</dt><dd>{policy.trustDomain}</dd></>}
        {policy !== null && policy.expectedEvidence.length > 0 && <><dt>Expects</dt><dd>{policy.expectedEvidence.join(", ")}</dd></>}
        {policy?.escalationAgentId !== null && policy?.escalationAgentId !== undefined && <><dt>Escalates to</dt><dd>{policy.escalationAgentId}</dd></>}
      </dl>
      <h3 className="handoff-subhead">This run</h3>
      {runId === undefined
        ? <p className="muted">No run is shown.</p>
        : delegations.length === 0
          ? <p className="muted" data-testid="handoff-none">No delegation along this route in this run.</p>
          : (
            <ol className="handoff-delegations">
              {delegations.map((delegation) => (
                <li key={delegation.taskId} data-testid="handoff-delegation" data-task-id={delegation.taskId}>
                  <time dateTime={delegation.timestamp}>{new Date(delegation.timestamp).toLocaleTimeString("en-US", { hour12: false })}</time>
                  <span> {delegation.objective === null ? "No objective was recorded."
                    : UNSAID.test(delegation.objective) ? `${name(route.fromAgentId)} handed the work to ${name(route.toAgentId)}.` : delegation.objective}</span>
                </li>
              ))}
            </ol>
          )}
    </section>
  );
}
