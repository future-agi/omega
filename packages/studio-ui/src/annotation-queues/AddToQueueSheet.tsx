// The Add to review queue sheet for one run.
import { useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioRunListItem } from "@omega/studio-protocol/client";
import type { DrawerProps } from "../app/registry.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { runFallbackTitle, useRunRowTitles } from "../runs/run-title.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { AddToQueue } from "./AddToQueue.js";
import { unfinishedWords } from "./queue-words.js";
import "../presets/presets.css";
import "./add-to-queue.css";
import { ownsModalFocus } from "../app/modal-stack.js";

export function AddToQueueSheet(props: Pick<DrawerProps, "close"> & { readonly runId?: string | undefined; readonly threadId?: string | null | undefined }): ReactElement {
  const { close } = props;
  const runId = Object.hasOwn(props, "runId") ? props.runId : undefined;
  const threadId = Object.hasOwn(props, "threadId") ? props.threadId ?? null : null;
  // The run's title by the one rule the Runs list, the project page and the reviewer use.
  const titles = useRunRowTitles(runId === undefined ? [] : [{ id: runId, threadId } as StudioRunListItem]);
  // Whether the run has ended is read as the sheet opens; one that cannot be read is left to the server.
  const { connection } = useConnection();
  const [unfinished, setUnfinished] = useState<ReadonlySet<string>>();
  useEffect(() => {
    if (runId === undefined) return;
    let live = true;
    connection.call((api) => api.getRun(runId)).then((view) => unfinishedWords(view.status) !== undefined, () => false)
      .then((goes) => { if (live) setUnfinished(new Set(goes ? [runId] : [])); });
    return () => { live = false; };
  }, [connection, runId]);
  const root = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null);
  useModalFocus(root, close);
  useEffect(() => { if (ownsModalFocus(root.current)) heading.current?.focus(); }, []);
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet preset-sheet" role="dialog" aria-modal="true" aria-labelledby="aq-title" onClick={(event) => event.stopPropagation()}>
      <header className="preset-sheet-head"><div><h2 ref={heading} tabIndex={-1} id="aq-title" className="sheet-title">Add to review queue</h2>
        <p className="sheet-text">{runId === undefined ? "No run is open." : titles.get(runId) ?? runFallbackTitle(runId)}</p></div>
        <button className="button" type="button" data-testid="aq-close" onClick={close}>Close</button></header>
      <div className="aq-sheet-body">{runId !== undefined && (unfinished === undefined ? <p className="muted" role="status">Loading…</p> : <AddToQueue runIds={[runId]} unfinished={unfinished} onDone={() => undefined} />)}</div>
    </div>
  </div>;
}
