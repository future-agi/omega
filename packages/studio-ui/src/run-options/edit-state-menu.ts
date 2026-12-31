// The state editor drawer's registration (app/registry.ts) and the frame its editor shows. The drawer's code
// (EditStateDrawer.tsx) is a separate chunk (app/lazy-chunk.ts), loaded after the page's initial load, so the initial load
// stays in budget. While it is held, or when it does not load, it shows its frame, title, a line and a Close
// (app/chunk-frame.tsx).

import { createElement, useEffect, useRef, type ReactElement, type ReactNode } from "react";
import type { DrawerProps, DrawerRegistration } from "../app/registry.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import { ModalDrawerShell, SheetClose } from "../app/chunk-frame.js";
import { ownsModalFocus } from "../app/modal-stack.js";
import { useModalFocus } from "../app/useModalFocus.js";

const TITLE = "Edit state";
export const EDIT_STATE_LOADING = "Loading edit state…";

export function EditStateFrame({ title = TITLE, close, busy, children }: {
  readonly title?: string;
  readonly close: () => void;
  readonly busy: boolean;
  readonly children: ReactNode;
}): ReactElement {
  const root = useRef<HTMLElement>(null);
  useModalFocus(root, close);
  useEffect(() => {
    // Close takes focus in the empty drawer, without overriding an editor that focused its first field.
    const frame = root.current;
    if (ownsModalFocus(frame) && !frame.contains(document.activeElement)) frame.querySelector<HTMLButtonElement>(".drawer-head button")?.focus();
  }, []);
  return createElement("aside", { className: "drawer", ref: root, role: "dialog", "aria-modal": true,
    "aria-label": TITLE, "aria-busy": busy, "data-testid": "edit-state-drawer" },
  createElement("header", { className: "drawer-head" },
    createElement("h2", { className: "panel-title" }, title),
    createElement(SheetClose, { label: "Close", close })),
  createElement("div", { className: "drawer-body" }, children));
}

export function EditStateLine({ text = EDIT_STATE_LOADING }: { readonly text?: string }): ReactElement {
  return createElement("p", { className: "muted", role: "status" }, text);
}

const EditStateDrawer = lazyChunk<DrawerProps>((retry) => importChunk(retry, "editstatedrawer", () => import("./EditStateDrawer.js")).then((module) => module.EditStateDrawer),
  { label: TITLE, whenShown: true, Shell: ({ close, failed, retry }) => createElement(ModalDrawerShell, { title: TITLE, close, failed, retry, loading: EDIT_STATE_LOADING }) });

export const editStateDrawer: DrawerRegistration = { id: "edit-state", label: TITLE, Drawer: EditStateDrawer };
