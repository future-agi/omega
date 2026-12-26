// The shortcuts list (`?`), in a small sheet that takes focus and gives it back when closed.

import { useRef, type ReactElement } from "react";
import { SheetClose } from "./chunk-frame.js";
import { shortcutsIn, type Workspace } from "./useEntryKeys.js";
import { useModalFocus } from "./useModalFocus.js";

export function ShortcutsSheet({ close, workspace = "graph" }: { readonly close: () => void; readonly workspace?: Workspace }): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  return (
    <div className="sheet-backdrop" onClick={close}>
      <div ref={root} className="sheet" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title" onClick={(event) => event.stopPropagation()}>
        <header className="sheet-head"><h2 id="shortcuts-title" className="panel-title">Keyboard shortcuts</h2>
          <SheetClose label="Close" close={close} /></header>
        <dl className="shortcuts">
          {shortcutsIn(workspace).map(([keys, action]) => (
            <div key={keys} className="shortcut"><dt><kbd>{keys}</kbd></dt><dd>{action}</dd></div>
          ))}
        </dl>
      </div>
    </div>
  );
}
