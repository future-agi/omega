import type { ReactElement } from "react";
import type { CollectableAsk } from "./chat-asks.js";

/**
 * Collect on a stopped ask's row: hands the ask's exact askId and agent to `onCollect` (Chat sends the collection
 * message in the same thread, collectMessageText). Absent without an ask to collect or without `onCollect`; disabled
 * while `disabled` (a turn is being sent or answered).
 */
export function AskCollectAction({ ask, onCollect, disabled = false }: {
  readonly ask: CollectableAsk | undefined;
  readonly onCollect: ((ask: CollectableAsk) => void) | undefined;
  readonly disabled?: boolean | undefined;
}): ReactElement | null {
  if (ask === undefined || onCollect === undefined) return null;
  const title = disabled
    ? `Collect the answer of ask ${ask.askId} from ${ask.agentName} once this turn finishes`
    : `Collect the answer of ask ${ask.askId} from ${ask.agentName} in this chat`;
  return (
    <button type="button" className="link-button chat-ask-collect" aria-label="Collect" title={title} disabled={disabled}
      data-testid="chat-ask-collect" data-ask-id={ask.askId} onClick={() => onCollect({ askId: ask.askId, agentName: ask.agentName })}>
      Collect
    </button>
  );
}
