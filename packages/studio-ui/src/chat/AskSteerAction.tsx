import { useState, useSyncExternalStore, type ReactElement } from "react";
import { lazyChunk } from "../app/lazy-chunk.js";
import { CopyButton } from "../connection/CopyButton.js";
import { steerReceipt, subscribeSteerReceipts } from "./ask-steer-receipts.js";

const AskSteerBox = lazyChunk(() => import("./AskSteerBox.js").then((module) => module.AskSteerBox));

/** The resend command with this page's server: the route cannot see the address the page reached it by. */
const withServer = (command: string): string =>
  / --server \S+$/.test(command) || typeof window === "undefined" ? command : `${command} --server ${window.location.origin}`;

/** The receipt of a steer sent to this run: what happened, and the command that sends it again when the agent finished first. */
export function SteerReceipt({ runId }: { readonly runId: string }): ReactElement | null {
  const result = useSyncExternalStore(subscribeSteerReceipts, () => steerReceipt(runId), () => undefined);
  if (result === undefined) return null;
  return (
    <p className="quiet chat-ask-steer-receipt" role="status" data-testid="chat-ask-steer-receipt">
      {result.receipt}
      {result.status === "not_delivered" && <><br /><code>{withServer(result.resend)}</code> <CopyButton text={withServer(result.resend)} label="Copy" /></>}
    </p>
  );
}

/**
 * Steer on a row whose asked agent still works: opens a one-line message box (a chunk of its own) that posts to the
 * asked run. The receipt of a steer stays on the row, also once the agent has answered.
 */
export function AskSteerAction({ runId, agentName, waiting }: { readonly runId: string | undefined; readonly agentName: string; readonly waiting: boolean }): ReactElement | null {
  const [open, setOpen] = useState(false);
  if (runId === undefined) return null;
  return (
    <>
      {waiting && !open && <button type="button" className="link-button chat-ask-steer" aria-label={`Steer ${agentName}`} title={`Send ${agentName} a message it reads at its next step`}
        data-testid="chat-ask-steer" onClick={() => setOpen(true)}>Steer</button>}
      {waiting && open && <AskSteerBox runId={runId} agentName={agentName} onClose={() => setOpen(false)} />}
      <SteerReceipt runId={runId} />
    </>
  );
}
