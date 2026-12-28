// Copy as code's drawer registration (app/registry.ts). The sheet is a separate chunk (app/lazy-chunk.ts).

import { SheetFrame, chunkLine } from "../app/chunk-frame.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import type { DrawerProps, DrawerRegistration } from "../app/registry.js";

const label = "Copy as code";
export const SNIPPET_DESCRIPTION = "Set OMEGA_TOKEN in your environment before running. Review the input before sharing.";
const Drawer = lazyChunk<DrawerProps>((retry) => importChunk(retry, "snippetsheet", () => import("./SnippetSheet.js")).then(({ SnippetSheet }) => ({ run, close }) =>
  <SnippetSheet view={run?.view} origin={typeof window === "undefined" ? "http://localhost" : window.location.origin} close={close} />), {
  label, whenShown: true, Shell: ({ close, failed, retry }) => <SheetFrame title={label} titleId="snippet-title" description={SNIPPET_DESCRIPTION}
    className="snippet-code" contentClassName="run-options-actions" closeTestId="snippet-close" close={close} busy={!failed} retry={retry}>
    <p className="muted" role="status">{chunkLine(label, "Loading code…", failed, retry)}</p>
  </SheetFrame>
});

export const snippetDrawer: DrawerRegistration = { id: "copy-as-code", label, Drawer };
