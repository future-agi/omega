// Where the reply box is, after a run started in Graph with fields: one plain sentence on what the next reply sees. A reply
// goes on the same conversation and is given its messages (the server builds a turn from the chat's messages only); a run
// started with fields is no message, so its input and result are not in what the reply is given. With no messages above,
// the next reply starts the conversation. One concern; nothing while the thread has no such run.

import type { ReactElement } from "react";

/** `elsewhere`: how many of those runs an API client or a schedule started (their stamp), which are not called Graph runs. */
export function FreshNote({ graphRuns, messages, elsewhere = 0 }: { readonly graphRuns: number; readonly messages: number; readonly elsewhere?: number }): ReactElement | null {
  if (graphRuns === 0) return null;
  const sees = messages === 0 ? "Your next reply starts this conversation." : "Your next reply sees the messages above.";
  const where = elsewhere > 0 ? "outside this chat" : "in Graph";
  const run = graphRuns === 1 ? `the run started ${where} or its result` : `the runs started ${where} or their results`;
  return <p className="quiet chat-note chat-fresh-note" data-testid="chat-fresh-note">{sees} It does not see {run}.</p>;
}
