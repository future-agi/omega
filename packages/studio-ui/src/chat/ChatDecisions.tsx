// What a person decided in a reply, in Chat: one line for each decision, with its reason. The waiting card goes away once
// it is decided, here or in another window, and the reply after it does not say who decided or why. Graph's story says the
// same on its folded cards (interrupts/DecisionCard.tsx).

import type { ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { childStepName } from "../interrupts/decision-words.js";
import { decisionWords } from "../story/step-rows.js";
import "../interrupts/interrupts.css";

/** A run's decided questions in the order they were decided; a pause point is no decision. */
export function decidedInOrder(
  items: Iterable<StudioInterrupt>,
  runId: string,
): readonly StudioInterrupt[] {
  return [...items]
    .filter(
      (item) =>
        item.runId === runId &&
        item.kind !== "breakpoint" &&
        item.status === "resolved" &&
        item.resolution != null,
    )
    .sort((a, b) => a.resolution!.resolvedAt.localeCompare(b.resolution!.resolvedAt));
}

/** "Approved with edits by you · issue_refund · 14:02". */
function lineWords(item: StudioInterrupt): string {
  const resolution = item.resolution!;
  const words = decisionWords(resolution.decision, resolution.actor);
  const at = Date.parse(resolution.resolvedAt);
  return [
    resolution.edits === undefined ? words : words.replace(/^Approved\b/, "Approved with edits"),
    item.tool?.toolName ?? childStepName(item) ?? item.label ?? undefined,
    Number.isFinite(at)
      ? new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : undefined,
  ]
    .filter((part) => part !== undefined && part !== "")
    .join(" · ");
}

export function ChatDecisions({
  decided,
}: {
  readonly decided: readonly StudioInterrupt[];
}): ReactElement | null {
  if (decided.length === 0) return null;
  return (
    <ul className="chat-calls" aria-label="Decisions" data-testid="chat-decisions">
      {decided.map((item) => {
        const { decision, reason } = item.resolution!;
        const no = decision === "reject" || decision === "respond";
        return (
          <li
            key={item.id}
            className="decided-line"
            data-testid="chat-decision-line"
            data-interrupt-id={item.id}
            data-decision={decision}
          >
            <Icon
              name={no ? "cross" : "check"}
              size={14}
              className={no ? "tone-error" : "tone-success"}
            />
            <span>{lineWords(item)}</span>
            {reason !== null && reason.trim() !== "" && (
              <span className="quiet" data-testid="chat-decision-reason">
                “{reason.trim()}”
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
