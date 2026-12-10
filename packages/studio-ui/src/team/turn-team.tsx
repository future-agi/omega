// The agents a turn's tool step ran, under the turn's steps and above its answer: "Planner and Reviewer answered in
// this turn." Each name is the agent's, from the runs the run recorded (`studio.agent_run`), in the order they
// started; an agent whose run failed "failed", one with no end recorded "started". When the answer reads as their
// words, each part led by its agent's name and a colon, a short line per agent says which agent said what. The
// answer itself stays one post (AnswerView). With no agent run recorded it shows nothing.

import { Fragment, type ReactElement, type ReactNode } from "react";
import type { StudioAgentRun, StudioAgentRunStatus } from "@omega/studio-protocol/client";
import { agentRunName, teamLines } from "./team-lines.js";
import { useAgentRuns } from "./useAgentRuns.js";
import "./turn-team.css";

export interface TurnTeamProps {
  readonly runId: string;
  /** The turn's answer as text. */
  readonly answer: string;
}

const VERBS: Readonly<Record<StudioAgentRunStatus, string>> = { succeeded: "answered", failed: "failed", running: "started" };

export function TurnTeam({ runId, answer }: TurnTeamProps): ReactElement | null {
  const runs = useAgentRuns(runId);
  if (runs.length === 0) return null;
  const lines = teamLines(runs, answer);
  return (
    <div className="turn-team" data-testid="turn-team">
      <p className="turn-team-said">{said(runs)}</p>
      {lines !== undefined && (
        <ul className="turn-team-lines">
          {lines.map((line) => (
            <li key={line.run.runId} data-testid="turn-team-line" data-agent-id={line.run.agentId}>
              <span className="turn-team-name">{line.name}</span> {line.words}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** "Planner and Reviewer answered in this turn.", one part per status in the order the runs started. */
function said(runs: readonly StudioAgentRun[]): ReactNode {
  const groups = new Map<StudioAgentRunStatus, StudioAgentRun[]>();
  for (const run of runs) groups.set(run.status, [...groups.get(run.status) ?? [], run]);
  const parts = [...groups].map(([status, group], index) => (
    <Fragment key={status}>
      {index > 0 && " and "}
      {names(group)} {VERBS[status]}
    </Fragment>
  ));
  return <>{parts} in this turn.</>;
}

/** "A", "A and B", "A, B and C", each name the agent's. */
function names(runs: readonly StudioAgentRun[]): ReactNode {
  return runs.map((run, index) => (
    <Fragment key={run.runId}>
      {index === 0 ? "" : index === runs.length - 1 ? " and " : ", "}
      <span className="turn-team-name" data-testid="turn-team-agent" data-agent-id={run.agentId}>{agentRunName(run)}</span>
    </Fragment>
  ));
}
