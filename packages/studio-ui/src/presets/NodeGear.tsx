// A node's gear (LangGraph's node configuration, local): the fields the entry's manifest declares
// configurable for this node, with the chosen preset's values. Saving changes only these fields: the chosen
// preset gets its next version (everything else in it is kept as it was); with "As written" chosen it
// becomes a new preset. A node that declares no fields has no gear.
//
// Save is a write of an assistant: a new one (assistants:create) with "As written" chosen, else the chosen one's next version
// (assistants:edit). A caller whose list (info.caller.may) refuses that write sees the values, every field off, and Save off in
// the one refused-control look with "Your role can't …" on its own line under it. A 403 that still comes back is said in the
// same voice (refusedOnAttempt); any other failure keeps its own words.

import { useLayoutEffect, useMemo, useState, type FormEvent, type ReactElement } from "react";
import { fieldText, fieldValue, nodeFields, withNodeFields, type NodeField } from "./preset-form.js";
import { usePresets } from "./usePresets.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt, useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import "./presets.css";

/** Whether a node has a gear: the manifest declares fields Studio can set for it (the step view's ⋯ offers it then). */
export function useHasNodeGear(entryId: string, nodeId: string): boolean {
  const presets = usePresets(entryId);
  const declared = presets.catalog?.options.nodes.find((node) => node.nodeId === nodeId);
  return declared !== undefined && nodeFields(declared.schema as Record<string, unknown>).length > 0;
}

export function NodeGear({ entryId, nodeId }: { readonly entryId: string; readonly nodeId: string }): ReactElement | null {
  const presets = usePresets(entryId);
  const declared = presets.catalog?.options.nodes.find((node) => node.nodeId === nodeId);
  // Keyed by the schema's text: a catalog read that changes nothing here must not reset what is typed.
  const schemaText = declared === undefined ? "" : JSON.stringify(declared.schema);
  const fields = useMemo(() => (schemaText === "" ? [] : nodeFields(JSON.parse(schemaText) as Record<string, unknown>)), [schemaText]);
  const chosen = presets.chosen;
  const active = chosen?.versions.find((version) => version.version === chosen.activeVersion)?.config ?? {};
  const values = active.nodes?.[nodeId] ?? {};
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | undefined>();
  const [saved, setSaved] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  // The write Save makes, and whether the caller's list refuses it (then the fields are off too).
  const ability = chosen === null ? "assistants:create" : "assistants:edit";
  const refused = useCallerRefusal(ability);
  const info = useOptionalConnection()?.connection.info;
  const key = `${chosen?.id ?? ""}:${chosen?.activeVersion ?? 0}:${nodeId}`;
  // Reset when another preset, version or node is shown, before the page paints, so nothing typed after it is lost.
  useLayoutEffect(() => {
    setTexts(Object.fromEntries(fields.map((field) => [field.name, fieldText(field, values[field.name])])));
    setProblem(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, fields]);
  if (declared === undefined || fields.length === 0) return null;
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (saving || refused !== null) return;
    const next: Record<string, unknown> = {};
    for (const field of fields) {
      const read = fieldValue(field, texts[field.name] ?? "");
      if (read.problem !== undefined) { setProblem(read.problem); return; }
      if (read.value !== undefined) next[field.name] = read.value;
    }
    setProblem(undefined);
    setSaving(true);
    const config = withNodeFields(active, nodeId, next);
    const write = chosen === null
      ? presets.write((api) => api.createPreset(entryId, { name: `${nodeId} settings`, config, note: `gear: ${nodeId}` }))
      : presets.write((api) => api.createPresetVersion(chosen.id, { config, note: `gear: ${nodeId}` }));
    write.then((preset) => { presets.choose(preset.id); setSaved(`Saved as ${preset.name} v${preset.activeVersion}`); },
      (error: unknown) => setProblem(refusedOnAttempt(error, ability, info) ?? (error instanceof Error ? error.message : String(error)))).finally(() => setSaving(false));
  };
  return (
    <form className="about-section node-gear" onSubmit={save} data-testid="node-gear" data-node-id={nodeId}>
      <h3 className="section-title">
        <GearMark /> Configure <span className="quiet">· {chosen === null ? "as written" : `${chosen.name} v${chosen.activeVersion}`}</span>
      </h3>
      {fields.map((field) => (
        <FieldInput key={field.name} field={field} text={texts[field.name] ?? ""} off={refused !== null} onChange={(text) => setTexts({ ...texts, [field.name]: text })} />
      ))}
      {problem !== undefined && <p className="problem" role="alert" data-testid="gear-problem">{problem}</p>}
      {saved !== undefined && problem === undefined && <p className="quiet" role="status" data-testid="gear-saved">{saved}</p>}
      <div className="sheet-actions">
        <div className="refused-control">
          <button type="submit" className="button" data-variant="secondary" data-testid="gear-save" aria-busy={saving} disabled={refused !== null}
            data-refused={refused === null ? undefined : true} title={refused ?? undefined}>
            {chosen === null ? "Save as a new agent" : `Save as v${chosen.latestVersion + 1}`}
          </button>
          <RefusedNote reason={refused} className="refused-line" />
        </div>
      </div>
    </form>
  );
}

/** `off`: the caller's list refuses the write, so the value is shown and cannot be changed (a choice disabled, a text read-only). */
function FieldInput({ field, text, off, onChange }: { readonly field: NodeField; readonly text: string; readonly off: boolean; readonly onChange: (text: string) => void }): ReactElement {
  const id = `gear-${field.name}`;
  const common = { id, "data-testid": "gear-field", "data-field": field.name };
  return (
    <label className="preset-field" htmlFor={id}>
      <span>{field.title}{field.description === undefined ? null : <span className="quiet"> · {field.description}</span>}</span>
      {field.kind === "boolean" || field.kind === "choice"
        ? (
          <select {...common} className="preset-select" value={text} disabled={off} onChange={(event) => onChange(event.target.value)}>
            <option value="">As written</option>
            {(field.kind === "boolean" ? ["true", "false"] : field.choices ?? []).map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        )
        : <input {...common} className="filter" inputMode={field.kind === "string" || field.kind === "json" ? undefined : "decimal"} value={text}
          placeholder="As written" readOnly={off} onChange={(event) => onChange(event.target.value)} />}
    </label>
  );
}

/** The gear a node's Configure shows (and its card's action, NodeActions.tsx). */
export function GearMark(): ReactElement {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M3.6 12.4L5 11M11 5l1.4-1.4" />
    </svg>
  );
}
