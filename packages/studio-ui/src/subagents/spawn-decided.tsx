// A spawn's ask once it is decided against it, in Chat (chat/ChatAsk.tsx): one concern. A person's rejection keeps a
// decided card, "You rejected <tool>", over "<tool> not started: <reason>"; a withdrawn ask says only that it did not start.

import type { ReactElement } from "react";
import { Icon } from "../icons/icons.js";
import { ownerFirst } from "../run/reader-words.js";

export interface SpawnDecidedProps {
  readonly toolName: string;
  /** A person rejected it (else the ask was withdrawn). */
  readonly rejected: boolean;
  /** Why, as recorded ("" or null: no reason). */
  readonly reason: string | null;
}

export function SpawnDecided({ toolName, rejected, reason }: SpawnDecidedProps): ReactElement {
  const why = reason?.trim() ?? "";
  return (
    <div className="chat-decision" data-testid="decision-decided">
      {rejected && (
        <p className="decided-line" role="status" data-testid="decision-rejected">
          <Icon name="cross" size={14} className="tone-error" />
          <span>{`${ownerFirst()} rejected ${toolName}`}</span>
        </p>
      )}
      <p className={rejected ? "decided-line decided-sub" : "decided-line"} role={rejected ? undefined : "status"} data-testid="decision-not-started">
        {!rejected && <Icon name="cross" size={14} className="tone-error" />}
        <span>{`${toolName} not started${why === "" ? "" : `: ${why}`}`}</span>
      </p>
    </div>
  );
}
