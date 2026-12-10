import type { ReactElement } from "react";

/** An ask held back by the run limit can be reviewed in the composer before a person sends it. */
export function AskLimitAction({ question, onDraftQuestion }: {
  readonly question: string | undefined;
  readonly onDraftQuestion: ((question: string) => void) | undefined;
}): ReactElement | null {
  if (question === undefined || onDraftQuestion === undefined) return null;
  return <button type="button" className="link-button chat-ask-resend" onClick={() => onDraftQuestion(question)}>Send as new message</button>;
}
