// An agent node's About section (UX spec §4.15 "Teams"): one concern. Under the node's declared facts it adds what
// the agent's spec says: a summary of its instructions, the tools it may call and the agents it may hand off to (a
// lock word where the route needs approval). Read from the entry's handoff document, so a workflow's agent nodes
// (which name their agent by id) get it as well as a team's.

import type { ReactElement } from "react";
import type { StudioGraphDocument, StudioGraphNode, StudioHandoffGraph } from "@omega/studio-protocol/client";
import { useHandoffGraph } from "../handoffs/useHandoffs.js";
import "./team.css";

/** The longest instructions summary, in characters (the panel shows the whole first sentence when it is shorter). */
export const INSTRUCTIONS_SUMMARY_MAX = 200;

export function TeamAgentAbout({ node, graph }: { readonly node: StudioGraphNode; readonly graph: StudioGraphDocument }): ReactElement | null {
  const agentNode = node.kind === "agent" && node.parentId === null;
  const handoffs = useHandoffGraph(graph.entryId, agentNode);
  if (!agentNode || handoffs.state !== "ready" || handoffs.value === undefined) return null;
  const doc: StudioHandoffGraph = handoffs.value;
  const agent = doc.agents.find((item) => item.nodeIds.includes(node.id));
  if (agent === undefined) return null;
  const name = (agentId: string) => doc.agents.find((item) => item.agentId === agentId)?.name ?? agentId;
  const locked = (agentId: string) => doc.routes.some((route) => route.fromNodeId === node.id && route.toAgentId === agentId && route.requireApproval)
    || doc.elsewhere.some((route) => route.fromAgentId === agent.agentId && route.toAgentId === agentId && route.requireApproval);
  const onGraph = (agentId: string) => doc.agents.some((item) => item.agentId === agentId);
  const summary = instructionsSummary(agent.instructions);
  const whole = agent.instructions.trim();
  return (
    <section className="about-section team-about" data-testid="team-agent-about" data-agent-id={agent.agentId}>
      <h3 className="section-title">Agent</h3>
      <dl className="facts">
        <div className="fact"><dt>Model</dt><dd>{agent.model}</dd></div>
        <div className="fact" data-testid="team-instructions"><dt>Instructions</dt><dd>{summary}</dd></div>
        <div className="fact" data-testid="team-tools">
          <dt>Tools</dt>
          <dd>{agent.tools === null ? "Every tool the app registers" : agent.tools.length === 0 ? "None" : agent.tools.join(", ")}</dd>
        </div>
        <div className="fact" data-testid="team-handoffs">
          <dt>Hands off to</dt>
          <dd>
            {agent.handoffs.length === 0 ? "No one" : (
              <ul className="team-handoffs">
                {agent.handoffs.map((target) => (
                  <li key={target} data-testid="team-handoff" data-target={target} data-locked={locked(target)}>
                    {name(target)}{locked(target) ? " · needs approval" : ""}{onGraph(target) ? "" : " · not in this graph"}
                  </li>
                ))}
              </ul>
            )}
          </dd>
        </div>
      </dl>
      {summary !== whole && (
        <details className="team-instructions-all" data-testid="team-instructions-all">
          <summary>All instructions</summary>
          <p className="team-instructions-text">{whole}</p>
        </details>
      )}
    </section>
  );
}

/** In a finished step, beside what it used: the tools the agent has and whom it may hand work to, also an agent outside this graph. */
export function TeamAgentMay({ node, entryId }: { readonly node: StudioGraphNode; readonly entryId: string }): ReactElement | null {
  const handoffs = useHandoffGraph(entryId, node.kind === "agent" && node.parentId === null);
  const doc = handoffs.state === "ready" ? handoffs.value : undefined;
  const agent = doc?.agents?.find((item) => item.nodeIds.includes(node.id));
  if (doc === undefined || agent === undefined) return null;
  const targets = agent.handoffs.map((id) => {
    const known = doc.agents.find((item) => item.agentId === id);
    const locked = [...doc.routes.filter((route) => route.fromNodeId === node.id), ...doc.elsewhere.filter((route) => route.fromAgentId === agent.agentId)]
      .some((route) => route.toAgentId === id && route.requireApproval);
    const notes = [...(locked ? ["needs approval"] : []), ...(known === undefined ? ["not in this graph"] : [])];
    return `${known?.name ?? id}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`;
  });
  return (
    <div className="quiet" data-testid="step-agent-may">
      <p>{agent.tools === null ? "It has every tool the app registers." : agent.tools.length === 0 ? "It has no tools." : `Tools it has: ${agent.tools.join(", ")}`}</p>
      {targets.length > 0 && <p>May hand work to: {targets.join(", ")}</p>}
    </div>
  );
}

/** The first sentence (or line) of the instructions, whole when it is short enough. */
export function instructionsSummary(instructions: string): string {
  const text = instructions.trim().replace(/\s+/g, " ");
  const sentence = /^(.+?[.!?])(\s|$)/.exec(text)?.[1] ?? text;
  if (sentence.length <= INSTRUCTIONS_SUMMARY_MAX) return sentence;
  return `${sentence.slice(0, INSTRUCTIONS_SUMMARY_MAX).trimEnd()}…`;
}
