// The message box of Steer (AskSteerAction.tsx): one line, Send and Cancel. Send posts it to the asked run
// (StudioClient.steer); the receipt it gets back is kept by run id (ask-steer-receipts.ts). A refusal is worded here.

import { useState, type FormEvent, type ReactElement } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { noteSteerReceipt } from "./ask-steer-receipts.js";

export function AskSteerBox({ runId, agentName, onClose }: { readonly runId: string; readonly agentName: string; readonly onClose: () => void }): ReactElement {
  const { connection } = useConnection();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const send = (event: FormEvent) => {
    event.preventDefault();
    const message = text.trim();
    if (message === "" || busy) return;
    setBusy(true);
    connection.call((api) => api.steer(runId, message)).then(
      (result) => { noteSteerReceipt(runId, result); onClose(); },
      (error: unknown) => { setProblem(error instanceof Error ? error.message : String(error)); setBusy(false); }
    );
  };
  return (
    <form className="chat-ask-steer-box" onSubmit={send}>
      <input type="text" className="chat-ask-steer-input" aria-label={`Message for ${agentName}`} value={text} maxLength={2000}
        autoFocus placeholder={`Tell ${agentName} something at its next step`} onChange={(event) => setText(event.target.value)} />
      <button type="submit" className="link-button" disabled={busy || text.trim() === ""}>Send</button>
      <button type="button" className="link-button" onClick={onClose}>Cancel</button>
      {problem !== undefined && <p className="problem chat-ask-steer-problem" role="status" data-testid="chat-ask-steer-receipt">{problem}</p>}
    </form>
  );
}
