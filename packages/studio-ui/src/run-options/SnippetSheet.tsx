import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { SheetClose } from "../app/chunk-frame.js";
import type { DrawerProps } from "../app/registry.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { ownsModalFocus } from "../app/modal-stack.js";
import { CopyButton } from "../connection/CopyButton.js";
import { SNIPPET_DESCRIPTION } from "./snippet-menu.js";
import { buildRunSnippets, STUDIO_CLIENT_PUBLISHED_MODULE, type SnippetLanguage } from "./snippet-code.js";
import "./run-options.css";

const tabs: readonly SnippetLanguage[] = ["curl", "typescript", "python"];
/** What the code imports that a project may not have yet. */
const needs = { curl: undefined, typescript: `npm install ${STUDIO_CLIENT_PUBLISHED_MODULE.replace(/\/client$/, "")}`, python: "pip install httpx" };
const labels = { curl: "curl", typescript: "TypeScript", python: "Python" };
export function SnippetSheet({ view, origin, close }: {
  readonly view: StudioRunView | undefined; readonly origin: string; readonly close: () => void;
}): ReactElement {
  const [language, setLanguage] = useState<SnippetLanguage>("curl");
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  useModalFocus(root, close);
  useEffect(() => {
    const sheet = root.current;
    if (ownsModalFocus(sheet)) (sheet.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? sheet.querySelector("button"))?.focus();
  }, [language]);
  const snippets = view === undefined ? undefined : buildRunSnippets(view, origin);
  return (
    <div className="sheet-backdrop" onClick={close}>
      <div className="sheet snippet-code" ref={root} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} onClick={(event) => event.stopPropagation()}>
        <header className="sheet-head"><h2 className="panel-title" id={`${id}-title`}>Copy as code</h2>
          <SheetClose label="Close" testId="snippet-close" close={close} /></header>
        <p className="quiet">{SNIPPET_DESCRIPTION}</p>
        {snippets === undefined ? <p className="quiet">Stored input is not available for this run.</p> : <>
          <div className="snippet-tabs" role="tablist" aria-label="Code language" onKeyDown={(event) => {
            const at = tabs.indexOf(language);
            const next = event.key === "ArrowRight" ? (at + 1) % 3 : event.key === "ArrowLeft" ? (at + 2) % 3 : event.key === "Home" ? 0 : event.key === "End" ? 2 : undefined;
            if (next !== undefined) { event.preventDefault(); event.stopPropagation(); setLanguage(tabs[next]!); }
          }}>
            {tabs.map((tab) => <button type="button" className="button" data-variant="secondary" role="tab" key={tab} id={`${id}-${tab}-tab`}
              aria-controls={`${id}-${tab}-panel`} aria-selected={language === tab} tabIndex={language === tab ? 0 : -1} onClick={() => setLanguage(tab)}>{labels[tab]}</button>)}
          </div>
          {tabs.map((tab) => <section key={tab} role="tabpanel" id={`${id}-${tab}-panel`} aria-labelledby={`${id}-${tab}-tab`} hidden={language !== tab}>
            {needs[tab] !== undefined && <p className="quiet">Install what it needs first: <code>{needs[tab]}</code></p>}
            <pre tabIndex={0}><code>{snippets[tab]}</code></pre>
            <CopyButton text={snippets[tab]} label="Copy" testId={`copy-code-${tab}`} />
          </section>)}
        </>}
      </div>
    </div>
  );
}

/** The sheet as a drawer: the run's stored input as code, against this page's origin. */
export function SnippetDrawer({ run, close }: DrawerProps): ReactElement {
  return <SnippetSheet view={run?.view} origin={typeof window === "undefined" ? "http://localhost" : window.location.origin} close={close} />;
}

export { snippetDrawer } from "./snippet-menu.js";
