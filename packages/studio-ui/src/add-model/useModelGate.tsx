// The check before a send, and the way back to a model after a refusal (STUDIO-10X §6.16): one concern. When omega dev
// says it can tell (`model-keys` in its capabilities), every send, from Home, the story's composer, its example chips
// or Chat, first asks whether the agent's model has a key here; if not, the Add a model sheet opens and the send waits
// for it. A failure card whose model refused the credentials found opens the same sheet (`addModel`), which then says
// the provider refused them rather than that none were found. A server without the capability is never asked, and the
// sheet never shows (calm rule 5). A workflow with no model never sees the sheet. App provides the gate once; every
// view reads it from context, so one sheet serves the whole page. Under omega serve (`model-key-status` without
// `model-keys`) a send still asks, and the sheet says what the deployment needs, but offers no key to give: the
// deployment takes credentials from its environment only. A failure card offers no sheet there.

import { createContext, Suspense, useCallback, useContext, useMemo, useRef, useState, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { ChunkRetry, SheetClose, chunkLine } from "../app/chunk-frame.js";
import { importChunk, lazyChunk, type ChunkShellState } from "../app/lazy-chunk.js";
import { ownsModalFocus } from "../app/modal-stack.js";
import { useModalFocus } from "../app/useModalFocus.js";
import type { GatedAddModelSheetProps } from "./AddModelSheet.js";
import "./add-model.css";

const LazyDeploymentNeedSheet = lazyPart("What this agent needs", () => import("./DeploymentNeedSheet.js").then((module) => module.DeploymentNeedSheet), true);

/** The Add a model sheet's frame while its chunk is held, or when it did not load: Close stops the send. */
function AddModelShell({ agent, done, failed, retry, beneath }: GatedAddModelSheetProps & ChunkShellState): ReactElement {
  const sheet = useRef<HTMLDivElement>(null);
  const close = () => done(false);
  useModalFocus(sheet, close, retry ? '[data-testid="chunk-retry"]' : "h2", true, beneath);
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={sheet} className="sheet preset-sheet add-model" role="dialog" aria-modal="true" aria-labelledby="add-model-title"
      aria-busy={!failed} onClick={(event) => event.stopPropagation()}>
      <header className="preset-sheet-head"><div><h2 tabIndex={-1} id="add-model-title" className="sheet-title">{agent} needs a model</h2>
        <p className="sheet-text" /></div>
        <SheetClose label="Close" testId="add-model-close" close={close} /></header>
      <div className="add-model-actions">
        <p className="sheet-text" role="status">{chunkLine("Add a model", "Loading…", failed, retry)}</p>
        <ChunkRetry retry={retry} />
      </div>
    </div>
  </div>;
}

/** The Add a model sheet (AddModelSheet.tsx), loaded when it is first opened. Its styles stay in the first stylesheet. */
const AddModelSheet = lazyChunk<GatedAddModelSheetProps>((retry) => importChunk(retry, "addmodelsheet", () => import("./AddModelSheet.js"))
  .then((module) => module.AddModelSheet), { label: "Add a model", whenShown: true, Shell: AddModelShell });
import { readModelNeed, readsKeyStatus, takesKeys, type StudioModelNeed } from "./model-access.js";

/** The agent a send or a retry is for: its id and the name the page shows. */
export interface ModelGateEntry { readonly id: string; readonly label: string }

export interface ModelGate {
  /** Resolves true to go on with the send (a key is there, or the sheet got one), false when it was stopped. */
  readonly beforeSend: ((entry: ModelGateEntry) => Promise<boolean>) | undefined;
  /** Opens the sheet from a failure card (missing or refused credentials); true once it has a key or another model. */
  readonly addModel: ((entry: ModelGateEntry) => Promise<boolean>) | undefined;
}

interface Open {
  readonly agent: string;
  readonly need: StudioModelNeed;
  readonly refused: boolean;
  readonly resolve: (go: boolean) => void;
  readonly opener: Element | null;
  readonly beneath: boolean;
}

const NONE: ModelGate = { beforeSend: undefined, addModel: undefined };
export const ModelGateContext = createContext<ModelGate>(NONE);

/** The gate the page's views use: both entry points undefined when omega dev cannot say (or no App provides it). */
export function useModelGateContext(): ModelGate {
  return useContext(ModelGateContext);
}

export function useModelGate(): { readonly gate: ModelGate; readonly sheet: ReactElement | null } {
  const { connection } = useConnection();
  const [open, setOpen] = useState<Open | undefined>();
  const able = readsKeyStatus(connection.info?.capabilities);
  const canGiveKeys = takesKeys(connection.info?.capabilities);
  // `always`: opened from a failure card, so the sheet shows even when Studio finds a credential; one it finds that the
  // model failed with was refused, and the sheet says so (never that none were found).
  const ask = useCallback(async (entry: ModelGateEntry, always: boolean): Promise<boolean> => {
    const opener = document.activeElement;
    const origin = opener?.closest('[aria-modal="true"]');
    const need = await connection.call((api) => readModelNeed(api, entry.id));
    if (need.model === null) return !always;
    if (need.ready && !always) return true;
    // A check started on the page should not interrupt a sheet. A check from a sheet (such as Run several inputs)
    // opens over its own opener if that sheet still owns focus.
    const beneath = !ownsModalFocus(origin);
    return new Promise<boolean>((resolve) => setOpen({ agent: entry.label, need, refused: always && need.ready, resolve, opener, beneath }));
  }, [connection]);
  const beforeSend = useCallback((entry: ModelGateEntry) => ask(entry, false), [ask]);
  const addModel = useCallback((entry: ModelGateEntry) => ask(entry, true), [ask]);
  const finish = (go: boolean) => {
    setOpen(undefined);
    open?.resolve(go);
    const opener = open?.opener;
    if (go || !(opener instanceof HTMLElement)) return;
    // Home re-enables its example after the gate resolves. Wait for that commit without moving focus from another control.
    const restore = () => { if (opener.isConnected && document.activeElement === document.body) opener.focus(); };
    requestAnimationFrame(() => { if (opener.matches(":disabled")) requestAnimationFrame(restore); else restore(); });
  };
  const sheet = open === undefined ? null : canGiveKeys
    ? <AddModelSheet agent={open.agent} need={open.need} refused={open.refused} done={finish} beneath={open.beneath} />
    : <Suspense fallback={null}><LazyDeploymentNeedSheet agent={open.agent} need={open.need} done={finish} /></Suspense>;
  const gate = useMemo<ModelGate>(() => (!able ? NONE : canGiveKeys ? { beforeSend, addModel } : { beforeSend, addModel: undefined }),
    [able, canGiveKeys, beforeSend, addModel]);
  return { gate, sheet };
}
