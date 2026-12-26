import { useState, useSyncExternalStore, type ReactElement } from "react";
import type { StudioRunSteer } from "@omega/studio-protocol/client";
import { lazyChunk } from "../app/lazy-chunk.js";
import { CopyButton } from "../connection/CopyButton.js";
import { steerReceiptEntry, subscribeSteerReceipts } from "./ask-steer-receipts.js";
import { ownerFirst } from "../run/reader-words.js";

const AskSteerBox = lazyChunk(() => import("./AskSteerBox.js").then((module) => module.AskSteerBox));

/** The resend command with this page's server: the route cannot see the address the page reached it by. */
const withServer = (command: string): string =>
  / --server \S+$/.test(command) || typeof window === "undefined" ? command : `${command} --server ${window.location.origin}`;

/** Format one durable steer row in calm words (never contains message text). */
export function steerLineText(steer: StudioRunSteer): string {
  const who = steer.actor === "local" || steer.actor === "" ? ownerFirst() : steer.actor;
  const target = steer.agent.name;
  if (steer.status === "delivered") {
    return `${who} steered ${target} - delivered at step ${steer.step}${steer.afterTool === undefined ? "" : ` after ${steer.afterTool}`}`;
  }
  if (steer.status === "queued") {
    return `${who} steered ${target} - queued`;
  }
  return `${who} steered ${target} - not delivered (finished first). Resend:`;
}

/** One durable steer row rendered from the server's `steers` array. */
export function SteerRow({ steer }: { readonly steer: StudioRunSteer }): ReactElement {
  return (
    <p className="quiet chat-ask-steer-receipt" role="status" data-testid="run-steer-row" data-status={steer.status}>
      {steerLineText(steer)}
      {steer.status === "not_delivered" && (
        <><br /><code>{withServer(steer.resend)}</code> <CopyButton text={withServer(steer.resend)} label="Copy" /></>
      )}
    </p>
  );
}

/**
 * The durable steer rows for `runId` from the server, plus an optimistic cache entry only until the next server read
 * includes it. Renders nothing when no steers exist.
 */
export function SteerReceipt({ runId, steers }: { readonly runId: string; readonly steers?: readonly StudioRunSteer[] | undefined }): ReactElement | null {
  const optimistic = useSyncExternalStore(subscribeSteerReceipts, () => steerReceiptEntry(runId), () => undefined);
  const durable = (steers ?? []).filter((item) => item.runId === runId);
  const showOptimistic = optimistic !== undefined && durable.length <= optimistic.afterCount;
  if (durable.length === 0 && !showOptimistic) return null;
  return (
    <>
      {durable.map((steer, index) => <SteerRow key={`${index}:${steer.at}:${steer.status}`} steer={steer} />)}
      {showOptimistic && (
        <p className="quiet chat-ask-steer-receipt" role="status" data-testid="chat-ask-steer-receipt">
          {optimistic.result.receipt}
          {optimistic.result.status === "not_delivered" && (
            <><br /><code>{withServer(optimistic.result.resend)}</code> <CopyButton text={withServer(optimistic.result.resend)} label="Copy" /></>
          )}
        </p>
      )}
    </>
  );
}

/**
 * Steer on a row whose asked agent still works: opens a one-line message box (a chunk of its own) that posts to the
 * asked run. Durable steers from the server stay on the row across reloads and across browsers.
 */
export function AskSteerAction({ runId, agentName, waiting, steers }: {
  readonly runId: string | undefined; readonly agentName: string; readonly waiting: boolean;
  readonly steers?: readonly StudioRunSteer[] | undefined;
}): ReactElement | null {
  const [open, setOpen] = useState(false);
  if (runId === undefined) return null;
  const serverSteerCount = (steers ?? []).filter((item) => item.runId === runId).length;
  return (
    <>
      {waiting && !open && <button type="button" className="link-button chat-ask-steer" aria-label={`Steer ${agentName}`} title={`Send ${agentName} a message it reads at its next step`}
        data-testid="chat-ask-steer" onClick={() => setOpen(true)}>Steer</button>}
      {waiting && open && <AskSteerBox runId={runId} agentName={agentName} serverSteerCount={serverSteerCount} onClose={() => setOpen(false)} />}
      <SteerReceipt runId={runId} steers={steers} />
    </>
  );
}
