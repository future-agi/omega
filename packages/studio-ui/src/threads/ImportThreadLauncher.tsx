// The rail keeps the optional import form in its own bundle chunk (ImportThreadAction.tsx loads it).
import { useRef, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import type { StudioThread, StudioThreadImportRequest } from "@omega/studio-protocol/client";
import { chunkLine } from "../app/chunk-frame.js";
import { lazyChunk } from "../app/lazy-chunk.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedReason } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import type { Navigate } from "../router/useRoute.js";

export interface ImportThreadSheetProps {
  readonly close: () => void;
  readonly navigate: Navigate;
  readonly onServe: boolean;
  readonly serverOrigin: string;
  readonly importThread: (request: StudioThreadImportRequest) => Promise<StudioThread>;
}

/** The abilities an import needs: the server's importThread decides it as a new chat and as the runs it carries. */
export const IMPORT_THREAD_ABILITIES = ["threads:create", "runs:create"] as const;

/** The sheet as its own chunk, with the shell it shows while that chunk loads or after it failed to load. */
export function importThreadChunk(load: (retry: boolean) => Promise<ComponentType<ImportThreadSheetProps>>) {
  return lazyChunk(load, {
    label: "Open a deployment chat",
    Shell: ({ close, failed }) => <ImportThreadFrame close={close}>
      <p className="sheet-text" role="status">{chunkLine("Chat import", "Loading chat import…", failed)}</p>
      <button type="button" className="button" data-variant="secondary" onClick={close} data-testid="import-thread-cancel">Cancel</button>
    </ImportThreadFrame>
  });
}

/**
 * The rail's "Open a deployment chat…": available on a connected omega dev or omega serve page. For a caller whose list refuses
 * either ability of IMPORT_THREAD_ABILITIES it is off in the one refused-control pattern, with the first reason.
 */
export function ImportThreadLauncher({ navigate, Sheet }: {
  readonly navigate: Navigate;
  readonly Sheet: ComponentType<ImportThreadSheetProps>;
}): ReactElement | null {
  const { connection } = useConnection();
  const [open, setOpen] = useState(false);
  const info = connection.info;
  const refused = IMPORT_THREAD_ABILITIES.map((ability) => refusedReason(info, ability)).find((reason) => reason !== null) ?? null;
  // Connected (the info is the gate's ready answer) to omega dev or omega serve.
  const name = info?.server.name;
  if (name !== "omega dev" && name !== "omega serve") return null;
  return <>
    <p className="rail-note"><span className="refused-control">
      <button type="button" className="link-button" onClick={() => setOpen(true)} data-testid="thread-import-open" disabled={refused !== null}
        data-refused={refused !== null ? "true" : undefined} title={refused ?? undefined}>Open a deployment chat…</button>
      <RefusedNote reason={refused} className="refused-line" />
    </span></p>
    {open && refused === null && <Sheet close={() => setOpen(false)} navigate={navigate} onServe={name === "omega serve"}
      serverOrigin={new URL(connection.pageLink("/")).origin} importThread={(request) => connection.call((api) => api.importThread(request))} />}
  </>;
}

export function ImportThreadFrame({ close, children }: { readonly close: () => void; readonly children: ReactNode }): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close);
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet" role="dialog" aria-modal="true" aria-labelledby="import-thread-title"
      onClick={(event) => event.stopPropagation()} data-testid="import-thread">
      <h2 id="import-thread-title" className="sheet-title">Open a deployment chat</h2>
      {children}
    </div>
  </div>;
}
