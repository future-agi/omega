// ⋯ > Schemas…: the entry's declared input, output, state, config and context schemas, read-only. It shows the read the
// page already made (the entry's `entrySchemas` load, handed in): this sheet never fetches. A schema the entry does not
// declare is one calm line, never an empty box.

import { useRef, useState, type ReactElement } from "react";
import type { StudioDeclaredSchema, StudioEntrySchemas } from "@omega/studio-protocol/client";
import type { Loaded } from "../app/hooks.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { Icon } from "../icons/icons.js";
import { SchemaTree } from "./SchemaTree.js";
import "../receipts/receipts.css";
import "./schemas.css";

const KINDS = [["input", "Input"], ["output", "Output"], ["state", "State"], ["config", "Config"], ["context", "Context"]] as const;
type Kind = typeof KINDS[number][0];

const declaredOf = (schemas: StudioEntrySchemas, kind: Kind): StudioDeclaredSchema | null => {
  if (!Object.hasOwn(schemas, kind)) return null;
  return schemas[kind] ?? null;
};
const article = (kind: Kind) => (kind === "input" || kind === "output" ? "an" : "a");

export function SchemasSheet({ schemas, close }: { readonly schemas: Loaded<StudioEntrySchemas>; readonly close: () => void }): ReactElement {
  const root = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState<string | undefined>();
  useModalFocus(root, close);
  const copy = async (kind: Kind, schema: StudioDeclaredSchema) => {
    try { await navigator.clipboard.writeText(JSON.stringify(schema.schema, null, 2)); setCopied(kind); } catch { setCopied(`${kind}:refused`); }
  };
  return (
    <aside ref={root} className="drawer schemas-sheet" role="dialog" aria-modal="true" aria-label="Schemas" data-testid="schemas-sheet">
      <header className="drawer-head">
        <h2 className="panel-title">Schemas</h2>
        <button type="button" className="icon-button" aria-label="Close schemas" onClick={close}><Icon name="cross" /></button>
      </header>
      <div className="drawer-body">
        {schemas.state === "loading" && <p className="muted" data-testid="schemas-loading">Reading the schemas…</p>}
        {schemas.state === "failed" && <p className="muted" role="status" data-testid="schemas-failed">The schemas could not be read ({schemas.message}).</p>}
        {schemas.state === "ready" && KINDS.map(([kind, label]) => {
          const declared = declaredOf(schemas.value, kind);
          return (
            <section key={kind} className="schema-section" aria-labelledby={`schema-${kind}`} data-testid={`schema-${kind}`}>
              <div className="schema-head">
                <h3 id={`schema-${kind}`} className="section-title">{label}</h3>
                {declared !== null && (
                  <button type="button" className="text-button" data-testid="schema-copy" aria-label={`Copy the ${kind} schema as JSON`}
                    onClick={() => void copy(kind, declared)}>
                    {copied === kind ? "Copied" : copied === `${kind}:refused` ? "Not allowed here" : "Copy JSON"}
                  </button>
                )}
              </div>
              {declared === null
                ? <p className="quiet" data-testid="schema-absent">This agent does not declare {article(kind)} {kind} schema.</p>
                : <SchemaTree schema={declared.schema} />}
            </section>
          );
        })}
      </div>
    </aside>
  );
}
