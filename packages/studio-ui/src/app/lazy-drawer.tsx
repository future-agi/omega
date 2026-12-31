// A drawer registered by name whose code loads the first time it opens: one concern. While it loads, the drawer's frame
// (its title and the SheetClose cross every sheet uses) is already there, so opening it does not wait on the page.
// The chunk is a lazyChunk (app/lazy-chunk.ts): the shell is one sheet in the open modal stack with the loaded drawer,
// so a modal over it (Schedules) keeps focus and keys while the chunk loads and when it swaps in.

import { Suspense, type ComponentType, type ReactElement } from "react"; import { lazyPart } from "./lazy-part.js";
import { DrawerFrame, SheetClose, chunkLine, useDrawerEscape } from "./chunk-frame.js";
import { importChunk, lazyChunk, type ChunkShellState } from "./lazy-chunk.js";
import type { DrawerProps, DrawerRegistration } from "./registry.js";

export function lazyDrawer(input: {
  readonly id: string; readonly label: string; readonly className: string; readonly closeTestId: string; readonly loading: string;
  readonly load: () => Promise<ComponentType<DrawerProps>>;
  /** Whether the loaded drawer is modal (aria-modal), as Compare saved points is; Events and Timing sit beside the workspace. */
  readonly modal?: boolean;
  /** Its code is no part of the agent page's first view: asked for once that page is quiet, or when it opens (app/lazy-chunk.ts). */
  readonly whenShown?: true;
}): DrawerRegistration {
  const modal = input.modal ?? input.id === "compare-checkpoints";
  // A nonmodal drawer's shell: its frame beside the workspace, Escape closing it while no modal is over it.
  function NonmodalShell({ close, failed, retry }: Pick<DrawerProps, "close"> & ChunkShellState): ReactElement {
    useDrawerEscape(close);
    return <DrawerFrame title={input.label} closeLabel="Close" className={`drawer ${input.className}`} close={close} busy={!failed} retry={retry} takeFocus>
      <p className="muted" role="status">{chunkLine(input.label, input.loading, failed, retry)}</p>
    </DrawerFrame>;
  }
  // A modal drawer (Compare saved points) keeps its Suspense frame: its loaded view takes its own first focus
  // (useModalFocus in CompareDrawer.tsx), so it is not a lazyChunk sheet that defers to a modal over its shell.
  if (modal) {
    const Loaded = lazyPart(input.label, input.load, true);
    const ModalFrame = ({ close }: Pick<DrawerProps, "close">): ReactElement =>
      <aside className={`drawer ${input.className}`} role="dialog" aria-modal="true" aria-label={input.label}>
        <header className="drawer-head"><h2 className="panel-title">{input.label}</h2>
          <SheetClose label="Close" testId={input.closeTestId} close={close} /></header>
        <div className="drawer-body"><p role="status">{input.loading}</p></div>
      </aside>;
    const Drawer = (props: DrawerProps): ReactElement => <Suspense fallback={<ModalFrame close={props.close} />}><Loaded {...props} /></Suspense>;
    return { id: input.id, label: input.label, Drawer };
  }
  // `load` gives the view, not its module, so the retry lookup is keyed by the drawer id (no chunk entry has that name):
  // every attempt runs `load` again.
  const Drawer = lazyChunk<DrawerProps>((retry) => importChunk(retry, input.id, input.load),
    { label: input.label, ...(input.whenShown === undefined ? {} : { whenShown: input.whenShown }), Shell: NonmodalShell });
  return { id: input.id, label: input.label, Drawer };
}
