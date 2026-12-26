// The Raw reading level (STUDIO-10X §6.4): a turn's ids (the only place ids are shown, calm rule 9; the stream's options hold the one
// button that copies them all), then its event stream in the modes chosen, Pretty or JSON (EventStream.tsx). A turn still running keeps
// adding its events as they come.

import { Suspense, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import { CopyIds, IdList, type ShownId } from "./CopyText.js";

// The stream view loads when Raw is first opened: the page's first load leaves it out (build/budgets.mjs).
const EventStream = lazyPart("The list of events", () => import("./EventStream.js").then((found) => found.EventStream));

export function RawEvents({ runId, threadId, traceId }: { readonly runId: string; readonly threadId: string | null; readonly traceId: string | undefined }): ReactElement {
  const ids: ShownId[] = [
    { label: "Run", value: runId },
    ...(threadId === null ? [] : [{ label: "Chat", value: threadId }]),
    ...(traceId === undefined ? [] : [{ label: "Trace", value: traceId }])
  ];
  return (
    <section className="raw-events" data-testid="raw-events">
      <div className="raw-head"><span className="raw-title">Raw events</span></div>
      <IdList ids={ids} />
      <Suspense fallback={null}><EventStream runId={runId} more={<CopyIds ids={ids} />} /></Suspense>
    </section>
  );
}
