import { useRef, useState, type ComponentType, type ReactElement } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { HeaderSheetShell } from "./chunk-frame.js";
import { serveOwnStop } from "./header-actions.js";
import type { DeployPanelProps } from "./DeployPanel.js";
import { importChunk, lazyChunk, type ChunkShellState } from "./lazy-chunk.js";

/** The Deploy sheet's loading frame (DeployPanel.tsx): the title the sheet opens with (Deploy and the project), then the sheet replaces it. */
export function DeployShell({ close, failed, retry }: { readonly close: () => void } & ChunkShellState): ReactElement {
  const info = useOptionalConnection()?.connection.info;
  const name = info === undefined ? null : info?.project.name ?? "this project";
  const title = name === null ? "Deploy" : `Deploy ${name}`;
  return <HeaderSheetShell close={close} failed={failed} retry={retry} titleId="deploy-title" title={title}
    label="Deploy panel" loading="Loading deployment status…" />;
}

/** The Stop or resume sheet's loading frame (StopSheet.tsx). */
export function StopShell({ close, failed, retry }: { readonly close: () => void } & ChunkShellState): ReactElement {
  const info = useOptionalConnection()?.connection.info;
  // Under omega serve for a project, the sheet's title names this server (StopSheet.tsx).
  const serveOwn = serveOwnStop(info);
  return <HeaderSheetShell close={close} failed={failed} retry={retry} titleId="stop-title"
    title={serveOwn ? "Stop or resume this server" : `Stop or resume ${info?.project.name ?? "the deployment"}`}
    label="Stop or resume sheet" loading={`Loading whether ${serveOwn ? "this server" : "the deployment"} accepts new runs…`} />;
}

const LazyDeployPanel = /* @__PURE__ */ lazyChunk<DeployPanelProps>(
  (retry) => importChunk(retry, "deploypanel", () => import("./DeployPanel.js")).then((module) => module.DeployPanel),
  { label: "Deploy", Shell: DeployShell });

/**
 * A Deploy button over the lazy panel (its own "deploypanel" chunk, which starts loading with this module); callers with the panel in
 * hand share the same trigger. The page's header uses DeployAction.tsx: the same sheet and loading frame, with the caller's refusals
 * and Stop or resume.
 */
export function DeployTrigger({ Panel = LazyDeployPanel }: { readonly Panel?: ComponentType<DeployPanelProps> }): ReactElement {
  const [open, setOpen] = useState(false);
  const writes = useRef(new Set<object>());
  const opener = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={opener} type="button" className="button header-deploy" data-variant="secondary"
      onClick={() => { opener.current?.focus(); setOpen(true); }}>Deploy</button>
    {open && <Panel close={() => setOpen(false)} writes={writes.current} />}
  </>;
}
