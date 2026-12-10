// The Memory and Keyed store drawers' frames (app/chunk-frame.tsx) and loading lines, in the page's initial load: each
// chunk's loading shell (memory/memory-menu.ts) and the loaded drawer (MemoryDrawer.tsx, KeyedStoreSheet.tsx) both render
// them, so the drawer opens in the frame its shell shows.

import type { ChunkShellState } from "../app/lazy-chunk.js";
import type { ReactElement, ReactNode } from "react";
import { DrawerFrame, chunkLine, useDrawerEscape } from "../app/chunk-frame.js";

export const MEMORY_LOADING = "Reading memories…";
export const KEYED_STORE_LOADING = "Reading the keyed store…";

type FrameProps = { readonly close: () => void; readonly busy: boolean; readonly takeFocus?: boolean | undefined; readonly children?: ReactNode; readonly retry?: ChunkShellState["retry"] };

export const MemoryFrame = (props: FrameProps): ReactElement => <DrawerFrame title="Memory" closeLabel="Close memory" testId="memory-drawer" takeFocus {...props} />;
export const KeyedStoreFrame = (props: FrameProps): ReactElement => <DrawerFrame title="Keyed store" closeLabel="Close keyed store" testId="keyed-store-sheet" {...props} />;

/** Memory's first line: what it reads. */
export const MemoryAbout = (): ReactElement => <p className="receipt-who">Current memory, not a saved-point snapshot. Up to 200 records, newest first.</p>;
/** The drawers' loading line, and the shells' (which say so instead when the chunk did not load). */
export const DrawerLine = ({ text }: { readonly text: string }): ReactElement => <p role="status">{text}</p>;
/** What Memory says with no run to read. */
export const MemoryNoRun = (): ReactElement => <p>Select a run to read its memory.</p>;

/** What the Memory drawer shows while its chunk is held: its first frame, before the run's memory is read. */
export function MemoryShell({ close, runId, failed, retry }: { readonly close: () => void; readonly runId?: string | undefined } & ChunkShellState): ReactElement {
  useDrawerEscape(close);
  return <MemoryFrame close={close} busy={!failed} retry={retry}>
    <MemoryAbout />
    {runId === undefined && !failed ? <MemoryNoRun /> : <DrawerLine text={chunkLine("Memory", MEMORY_LOADING, failed, retry)} />}
  </MemoryFrame>;
}

/** What the Keyed store drawer shows while its chunk is held: its first frame, before the store is read. */
export function KeyedStoreShell({ close, failed, retry, takeFocus }: { readonly close: () => void } & ChunkShellState): ReactElement {
  useDrawerEscape(close);
  return <KeyedStoreFrame close={close} busy={!failed} retry={retry} takeFocus={takeFocus}>
    <DrawerLine text={chunkLine("Keyed store", KEYED_STORE_LOADING, failed, retry)} />
  </KeyedStoreFrame>;
}
