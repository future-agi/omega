// Creating an assistant or its next version (LangGraph: create or edit an assistant; STUDIO-10X §6.11): each agent's
// model, instructions and tools (one agent: its own boxes; several: one group per agent, named as the map names its
// step, set under its node), the run context (only when the agent declares a context schema), a note and whether new
// turns use it. An empty box keeps the agent as written. An edit saves the whole configuration as the next version
// (declared node fields are kept); the server checks it against the agent and a refusal names the offending path.
// A LangGraph bridge entry also edits its flat configurable values as one JSON box, schema or not; there Save shows
// only while every box reads and, for the next version, once the configuration differs from the active one.

import { useRef, useState, type FormEvent, type ReactElement } from "react";
import { stableJson, type StudioGraphDocument, type StudioPreset, type StudioPresetConfig, type StudioPresetOptions } from "@omega/studio-protocol/client";
import { nodeName } from "../graph/node-words.js";
import { knownAgentName } from "../story/agent-name.js";
import { AgentFields } from "./AgentFields.js";
import { ConfigurableField } from "./ConfigurableField.js";
import { ContextFields } from "./ContextFields.js";
import { contextLabel, missingKeys } from "./required-context.js";
import {
  agentDraftsOf, configOf, configurableProblem, draftOf, takesConfigurable, withAgentDrafts, type AgentDraft, type PresetDraft
} from "./preset-form.js";
import { usePresets } from "./usePresets.js";

export interface PresetEditorProps {
  readonly entryId: string;
  /** The entry's name as the page shows it; the new form says it builds a configuration of it. */
  readonly entryName?: string | undefined;
  readonly options: StudioPresetOptions;
  /** The agent's map, for each agent's step name. */
  readonly graph?: StudioGraphDocument | undefined;
  /** The assistant whose next version this is; absent for a new one. */
  readonly preset?: StudioPreset;
  /** A saved configuration to start a new assistant from; nothing is written until Save. */
  readonly initial?: { readonly name: string; readonly config: StudioPresetConfig };
  /** Saved (with the assistant's id) or cancelled (undefined). */
  readonly done: (presetId: string | undefined) => void;
}

export function PresetEditor({ entryId, entryName, options, graph, preset, initial, done }: PresetEditorProps): ReactElement {
  const presets = usePresets(entryId);
  const base = preset === undefined && initial !== undefined
    ? (Object.hasOwn(initial, "config") ? initial.config : {})
    : preset?.versions.find((version) => version.version === preset.activeVersion)?.config ?? {};
  const agents = options.agents.filter((item) => !item.inline);
  const copying = preset === undefined && initial !== undefined;
  const baseNodes = Object.hasOwn(base, "nodes") ? base.nodes ?? {} : {};
  const nodeValues = (nodeId: string) => Object.hasOwn(baseNodes, nodeId) ? baseNodes[nodeId] ?? {} : {};
  const fields = ["model", "instructions", "tools"] as const;
  const oneAgent = new Set(agents.map((item) => item.agentId)).size === 1;
  const nodeSettings = copying && agents.some((agent) => fields.some((field) => Object.hasOwn(nodeValues(agent.nodeId), field)));
  const single = !nodeSettings && oneAgent ? agents[0] : undefined;
  // A copied field stays at its saved level; node overrides take precedence over top-level values.
  const topSetting = (nodeId: string, field: string) => copying && oneAgent
    && Object.hasOwn(base, field) && !Object.hasOwn(nodeValues(nodeId), field);
  const [draft, setDraft] = useState<PresetDraft>(() => draftOf(base));
  const [perAgent, setPerAgent] = useState<Record<string, AgentDraft>>(() => (single === undefined ? agentDraftsOf(base, agents.map((item) => item.nodeId)) : {}));
  const [name, setName] = useState(initial?.name ?? "");
  const [note, setNote] = useState("");
  const [makeDefault, setMakeDefault] = useState(false);
  const [saveProblem, setProblem] = useState<string | undefined>();
  const [contextProblem, setContextProblem] = useState<string | undefined>();
  // The required context values a save found empty: each field says so, and Save says which to fill in.
  const [missing, setMissing] = useState<readonly string[]>([]);
  const [saving, setSaving] = useState(false);
  // A required box's own problem is said under it, and the box takes focus (Name is the one a save can find missing).
  const [nameProblem, setNameProblem] = useState<string | undefined>();
  const nameBox = useRef<HTMLInputElement>(null);
  // What the untouched form saves: an edit is a change only when it would save something else.
  const [pristine] = useState(() => ({ draft, perAgent }));
  const set = (patch: Partial<PresetDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const setAgent = (nodeId: string, patch: Partial<AgentDraft>) => {
    set(Object.fromEntries(Object.entries(patch).filter(([field]) => topSetting(nodeId, field))));
    const nodePatch = Object.fromEntries(Object.entries(patch).filter(([field]) => !topSetting(nodeId, field)));
    setPerAgent((current) => ({ ...current, [nodeId]: { ...current[nodeId]!, ...nodePatch } }));
  };
  const shownAgent = (nodeId: string): AgentDraft => ({
    ...perAgent[nodeId]!,
    ...Object.fromEntries(fields.filter((field) => topSetting(nodeId, field)).map((field) => [field, draft[field]]))
  });
  const stepName = (nodeId: string) => {
    const node = graph?.nodes.find((item) => item.id === nodeId);
    return node === undefined ? nodeId : nodeName(node);
  };
  /** The configuration Save writes, or what stops it. */
  const build = (form = { draft, perAgent }): { readonly config: StudioPresetConfig } | { readonly problem: string } => {
    const { draft, perAgent } = form;
    if (form !== pristine && contextProblem !== undefined) return { problem: contextProblem };
    const read = configOf(draft, base);
    if ("problem" in read) return read;
    let config = single === undefined ? withAgentDrafts(read, perAgent) : read;
    if (copying) {
      if (Object.hasOwn(base, "instructions") && base.instructions === "" && draft.instructions === "") config = { ...config, instructions: "" };
      let nodes = { ...(Object.hasOwn(config, "nodes") ? config.nodes : {}) };
      for (const [nodeId, agent] of Object.entries(perAgent)) {
        const saved = nodeValues(nodeId);
        if (Object.hasOwn(saved, "instructions") && saved.instructions === "" && agent.instructions === "") {
          nodes = { ...nodes, [nodeId]: { ...(Object.hasOwn(nodes, nodeId) ? nodes[nodeId] : {}), instructions: "" } };
        }
        if (Object.hasOwn(baseNodes, nodeId) && Object.keys(saved).length === 0 && !Object.hasOwn(nodes, nodeId)) nodes = { ...nodes, [nodeId]: {} };
      }
      if (Object.keys(nodes).length > 0 || (Object.hasOwn(base, "nodes") && Object.keys(baseNodes).length === 0)) config = { ...config, nodes };
    }
    return { config };
  };
  const configurable = takesConfigurable(options);
  const sameName = name.trim().toLowerCase();
  const repeated = preset === undefined && sameName !== "" ? presets.catalog?.presets.find((item) => item.name.trim().toLowerCase() === sameName)?.name : undefined;
  const configurableIssue = configurable ? configurableProblem(draft.configurable) : undefined;
  const built = configurable ? build() : undefined;
  // On a configurable entry Save is absent (calm rule 5) while a box does not read, or while an edit changes nothing. A
  // note is a change, and so is saving the active version as the newest one after a rollback (active below latest).
  const blocked = built !== undefined && "problem" in built ? built.problem : undefined;
  const untouched = preset !== undefined && preset.activeVersion === preset.latestVersion && note.trim() === ""
    && built !== undefined && "config" in built ? build(pristine) : undefined;
  const unchanged = untouched !== undefined && "config" in untouched && built !== undefined && "config" in built
    && stableJson(built.config) === stableJson(untouched.config);
  const canSave = blocked === undefined && !unchanged;
  // What stops Save, said once beside it: a box's own problem is said beside that box instead (the configurable box, the
  // context form's fields).
  const problem = saveProblem ?? (blocked !== configurableIssue && blocked !== contextProblem ? blocked : undefined);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (saving || !canSave) return;
    if (preset === undefined && name.trim() === "") { setNameProblem("Name the agent."); nameBox.current?.focus(); return; }
    const read = build();
    if ("problem" in read) { setProblem(read.problem); return; }
    const { config } = read;
    // As on the server, only a context the draft sets is checked: a draft that sets none saves.
    const lacking = Object.hasOwn(config, "context") && config.context !== undefined ? missingKeys(options.contextSchema, config.context) : [];
    setMissing(lacking);
    if (lacking.length > 0) { setProblem(`Fill in ${lacking.map((key) => contextLabel(options.contextSchema, key)).join(", ")} to save.`); return; }
    setSaving(true);
    setProblem(undefined);
    const extra = note.trim() === "" ? {} : { note: note.trim() };
    const saved = preset === undefined
      ? presets.write((api) => api.createPreset(entryId, { name: name.trim(), config, ...extra, ...(makeDefault ? { default: true } : {}) }))
      : presets.write((api) => api.createPresetVersion(preset.id, { config, ...extra }));
    saved.then((result) => done(result.id), (error: unknown) => setProblem(error instanceof Error ? error.message : String(error)))
      .finally(() => setSaving(false));
  };
  return (
    <form className="preset-editor" onSubmit={submit} data-testid="preset-editor" aria-label={preset === undefined ? "New agent" : `Edit ${preset.name}`}>
      <h3 className="section-title">{preset === undefined ? "New agent" : `${preset.name}: v${preset.latestVersion + 1}`}</h3>
      {/* What New agent builds, in one line: a named configuration of this entry's agent, its code as written. */}
      {preset === undefined && (
        <p className="quiet preset-note" data-testid="preset-new-about">
          {`Creates a named agent configuration of ${entryName ?? knownAgentName(entryId) ?? entryId} with its own model and instructions.`}
        </p>
      )}
      {preset === undefined && (
        <label className="preset-field"><span>Name</span>
          <input className="filter" value={name} onChange={(event) => { setName(event.target.value); setNameProblem(undefined); }} data-testid="preset-name" maxLength={120}
            ref={nameBox} aria-invalid={nameProblem === undefined ? undefined : true}
            aria-describedby={[nameProblem === undefined ? "" : "preset-name-problem", repeated === undefined ? "" : "preset-name-repeat"].join(" ").trim() || undefined} />
        </label>
      )}
      {nameProblem !== undefined && <p id="preset-name-problem" className="problem preset-note" role="alert" data-testid="preset-name-problem">{nameProblem}</p>}
      {repeated !== undefined && (
        <p id="preset-name-repeat" className="quiet preset-note" role="status" data-testid="preset-name-repeat">
          {`This graph already has an agent named ${repeated}. Pick another name so the two can be told apart.`}
        </p>
      )}
      {single !== undefined && (
        <AgentFields agent={single} draft={{ model: draft.model, instructions: draft.instructions, tools: draft.tools }} allowed={single.tools ?? []}
          set={(patch) => set(patch)} />
      )}
      {single === undefined && agents.map((agent) => (
        <AgentFields key={agent.nodeId} agent={agent} name={stepName(agent.nodeId)} draft={shownAgent(agent.nodeId)} allowed={agent.tools ?? []}
          set={(patch) => setAgent(agent.nodeId, patch)} />
      ))}
      {options.contextSchema !== null && (
        <ContextFields schema={options.contextSchema} value={draft.context} missing={missing}
          onChange={(context, issue) => { set({ context }); setContextProblem(issue); setProblem(undefined); setMissing([]); }} />
      )}
      {configurable && (
        <ConfigurableField value={draft.configurable} problem={configurableIssue}
          onChange={(text) => { set({ configurable: text }); setProblem(undefined); }} />
      )}
      <label className="preset-field"><span>Note</span>
        <input className="filter" value={note} onChange={(event) => setNote(event.target.value)} placeholder="What changed" data-testid="preset-note" />
      </label>
      {preset === undefined && (
        <label className="preset-check">
          <input type="checkbox" checked={makeDefault} onChange={(event) => setMakeDefault(event.target.checked)} /> Make it the default
        </label>
      )}
      {/* Save stays in sight under a long form (presets.css), and what stops it is said beside it, where the click was. */}
      <div className="preset-editor-foot">
        {problem !== undefined && <p className="problem" role="alert" data-testid="preset-problem">{problem}</p>}
        {unchanged && preset !== undefined && <p className="quiet" data-testid="preset-unchanged">Change a value or add a note to save v{preset.latestVersion + 1}.</p>}
        <div className="sheet-actions">
          {canSave && (
            <button type="submit" className="button" data-variant="secondary" data-testid="preset-save" aria-busy={saving}>
              {preset === undefined ? "Save agent" : `Save as v${preset.latestVersion + 1}`}
            </button>
          )}
          <button type="button" className="link-button" onClick={() => done(undefined)}>Cancel</button>
        </div>
      </div>
    </form>
  );
}
