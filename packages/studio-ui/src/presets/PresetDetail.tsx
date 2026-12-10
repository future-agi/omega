// One saved assistant in the sheet: its versions (the active one marked; "Use vN" activates another, which is how a
// rollback works; "Changes" shows what a version changed from the one before), and its actions: Edit (the
// next version), Make default, Copy as JSON (Studio never writes source: this text is the hand-off) and
// Delete. The graph's own assistant instead shows what the source gives each agent, one block per agent, named as the map names
// its step.
//
// Each action is a write the caller's list (info.caller.may) decides: Edit, Make default and Use vN update the assistant
// (assistants:edit), Delete deletes it (assistants:delete) and Duplicate makes a new one (assistants:create). An action the list
// refuses is off up front in the one refused-control look, with "Your role can't …" on its own line under it (Make default keeps
// its reason under its label, as in the menus). A 403 that still comes back is said in the same voice (preset-words.ts
// roleRefusalWords) and the action stays off with that line; only where the server named no list is the old sentence said.

import { useRef, useState, type ReactElement } from "react";
import { studioPresetJson, type StudioCallerAbility, type StudioGraphDocument, type StudioPreset, type StudioPresetCatalog, type StudioPresetChange, type StudioPresetConfig, type StudioPresetOptions } from "@omega/studio-protocol/client";
import { nodeName } from "../graph/node-words.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { ModelCreditsNote } from "../add-model/ModelCreditsNote.js";
import { usePresets } from "./usePresets.js";
import { knownAgentName } from "../story/agent-name.js";
import { defaultDone, defaultProblem, deleteProblem, implicitLabel, ownLabel } from "./assistant-words.js";
import { PresetEditor } from "./PresetEditor.js";
import { takesConfigurable } from "./preset-form.js";
import { ValueView } from "../state/ValueView.js";
import { forbiddenReason, isForbidden } from "../connection/refusal.js";
import { refusalWords, roleRefusalWords } from "./preset-words.js";
import { refusedReason } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";

export interface PresetDetailProps {
  readonly entryId: string;
  /** The entry's display name as the sheet's opener shows it. */
  readonly entryName?: string | undefined;
  /** The assistant shown (null: the graph's own); showing it does not pick it for the next run ("Use for next run" does). */
  readonly preset: StudioPreset | null;
  readonly options: StudioPresetOptions;
  readonly graph?: StudioGraphDocument | undefined;
  readonly onEdit: () => void;
  /** Picks the next run's assistant (the sheet's, which also shows the pick); usePresets' choose when absent. */
  readonly choose?: ((presetId: string | null) => void) | undefined;
  /** A delete went through: the sheet says so (the detail itself goes with the assistant). */
  readonly onDeleted?: ((name: string) => void) | undefined;
}

const OWN_DELETE = "It is the graph's own code, so it can't be deleted.";
/** The write each remembered action is (usePresets.refused's keys), as the caller's list names it. */
const ABILITY_OF: Readonly<Record<string, StudioCallerAbility>> = { default: "assistants:edit", versions: "assistants:edit", delete: "assistants:delete" };

/** The refused-control props of a control the list (or an earlier 403) turns off: disabled, marked, and its reason as its title. */
function off(reason: string | undefined): { disabled: boolean; "data-refused"?: true; title?: string } {
  return reason === undefined ? { disabled: false } : { disabled: true, "data-refused": true, title: reason };
}

export function PresetDetail(props: PresetDetailProps): ReactElement {
  return <PresetDetailView key={`${props.entryId}:${props.preset?.id ?? ""}`} {...props} />;
}

function PresetDetailView({ entryId, entryName, preset, options, graph, onEdit, onDeleted, choose: pick }: PresetDetailProps): ReactElement {
  const presets = usePresets(entryId);
  const choose = pick ?? presets.choose;
  const { gate, connection } = useConnection();
  const canDuplicate = gate?.kind === "ready" && gate.info.capabilities.includes("presets");
  const [duplicate, setDuplicate] = useState<StudioPresetConfig | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [copied, setCopied] = useState<string | undefined>();
  const [confirming, setConfirming] = useState(false);
  // A 403 is remembered for the action (usePresets.refused): its control stays disabled, with the server's reason as its description.
  // The caller's list decides up front; a 403 remembered for the action (above) keeps it off after the attempt.
  const listed = (ability: StudioCallerAbility) => refusedReason(connection.info, ability) ?? undefined;
  const refused: Readonly<Record<string, string | undefined>> = {
    ...presets.refused,
    ...Object.fromEntries(Object.entries(ABILITY_OF).flatMap(([action, ability]) => { const reason = listed(ability); return reason === undefined ? [] : [[action, reason]]; }))
  };
  const editRefused = listed("assistants:edit") ?? refused["edit"];
  const createRefused = listed("assistants:create");
  const [done, setDone] = useState<string | undefined>();
  // "Use for next run" goes once it has picked, so focus moves to the heading naming the shown assistant (not the page body).
  const heading = useRef<HTMLHeadingElement>(null);
  const act = (call: () => Promise<unknown>, doing = "That change", action?: string, saying?: string, words?: (error: unknown) => string) => {
    setProblem(undefined);
    setDone(undefined);
    call().then(() => { if (saying !== undefined) setDone(saying); }, (error: unknown) => {
      const forbidden = isForbidden(error);
      // Where the server named this caller's list, a 403 is the role's line (undefined for any other failure, and with no list).
      const role = roleRefusalWords(error, action === undefined ? undefined : ABILITY_OF[action], connection.info);
      if (action !== undefined && forbidden) presets.refuse?.(action, role ?? (forbiddenReason(error) || `${doing} needs a permission this server has not given you.`));
      setProblem(role ?? (!forbidden && words !== undefined ? words(error) : refusalWords(error, doing)));
    });
  };
  // Shown but not the next run's pick: one explicit action picks it.
  const useForNext = presets.catalog !== undefined && (presets.chosen?.id ?? null) !== (preset?.id ?? null)
    ? <button type="button" className="button" data-variant="secondary" data-testid="preset-use" onClick={() => { choose(preset?.id ?? null); heading.current?.focus(); }}>Use for next run</button>
    : null;
  if (preset === null) {
    const agents = options.agents.filter((item) => !item.inline);
    const several = new Set(agents.map((item) => item.agentId)).size > 1;
    const stepName = (nodeId: string) => {
      const node = graph?.nodes.find((item) => item.id === nodeId);
      return node === undefined ? nodeId : nodeName(node);
    };
    return (
      <section className="preset-detail" data-testid="preset-as-written">
        <h3 className="section-title" tabIndex={-1} ref={heading}>{implicitLabel(entryId, presets.catalog?.defaultPresetId == null || !presets.catalog.presets.some((item) => item.id === presets.catalog?.defaultPresetId), entryName)}</h3>
        <p className="muted" data-testid="preset-implicit-note">{implicitNote(presets.catalog)}</p>
        {agents.length === 0 && <p className="muted">Studio can't change this graph's model or instructions: its steps carry their own.</p>}
        {takesConfigurable(options) && <p className="muted" data-testid="preset-configurable-note">An agent can set the graph's configurable values (Configurable, in New agent or Edit).</p>}
        {(several ? agents : agents.slice(0, 1)).map((agent) => (
          <div key={agent.nodeId} className="preset-agent-written" data-testid="preset-agent-written" data-node-id={agent.nodeId}>
            {several && <p className="preset-agent-name">{stepName(agent.nodeId)}</p>}
            <dl className="facts">
              <div className="fact"><dt>Model</dt><dd>{agent.model}<ModelCreditsNote entryId={entryId} model={agent.model} /></dd></div>
              <div className="fact"><dt>Tools</dt><dd>{agent.tools === null ? "Every registered tool" : agent.tools.join(", ") || "None"}</dd></div>
              <div className="fact"><dt>Instructions</dt><dd className="preset-text">{agent.instructions}</dd></div>
            </dl>
          </div>
        ))}
        <div className="sheet-actions">
          {useForNext}
          {presets.catalog?.defaultPresetId != null && presets.catalog.presets.some((item) => item.id === presets.catalog?.defaultPresetId) && (
            <button type="button" className={refused["default"] === undefined ? "link-button" : "link-button menu-refused"} data-testid="preset-default" disabled={refused["default"] !== undefined}
              aria-disabled={refused["default"] === undefined ? undefined : true} title={refused["default"]}
              onClick={() => act(() => presets.write((api) => api.setDefaultPreset(entryId, null)), "Choosing the agent for every new turn", "default", defaultDone(entryId, null, entryName ?? knownAgentName(entryId)), defaultProblem)}>
              Make default{refused["default"] !== undefined && <span className="quiet refused-note">{refused["default"]}</span>}</button>
          )}
          <button type="button" className="link-button" data-testid="preset-delete-own" disabled title={OWN_DELETE} aria-description={OWN_DELETE}>Delete</button>
        </div>
        <p className="quiet preset-note">{OWN_DELETE}</p>
        {problem !== undefined && <p className="problem" role="alert" data-testid="preset-problem">{problem}</p>}
        {done !== undefined && <p className="preset-done" role="status" data-testid="preset-default-done">{done}</p>}
      </section>
    );
  }
  if (duplicate !== undefined) {
    return <>
      {!canDuplicate && <p className="muted">Reconnect to finish this agent.</p>}
      <div hidden={!canDuplicate}>
        <PresetEditor entryId={entryId} options={options} graph={graph} initial={{ name: `${preset.name} copy`, config: duplicate }}
          done={(id) => { setDuplicate(undefined); if (id !== undefined) choose(id); }} />
      </div>
    </>;
  }
  const active = preset.versions.find((version) => version.version === preset.activeVersion)!;
  const isDefault = preset.default ? `${preset.name} is the default. To run the graph as written, make its own agent the default.` : undefined;
  const copy = () => {
    const text = studioPresetJson(preset, active);
    setCopied(text);
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  };
  return (
    <section className="preset-detail" data-testid="preset-detail" data-preset-id={preset.id} data-active-version={preset.activeVersion}>
      <h3 className="section-title" tabIndex={-1} ref={heading}>{preset.name}{preset.default ? <span className="quiet"> · default</span> : null}</h3>
      {preset.description !== null && <p className="sheet-text">{preset.description}</p>}
      <div className="sheet-actions">
        {useForNext}
        {/* A refused action and its reason stack in one .refused-control column; an allowed one is the sheet's own row item. */}
        <Refusable reason={editRefused}>
          <button type="button" className="button" data-variant="secondary" onClick={onEdit} data-testid="preset-edit" {...off(editRefused)}>Edit</button>
        </Refusable>
        {/* A role refusal reads as everywhere else (theme/studio.css menu-refused): greyed, the reason in words under the label. */}
        <button type="button" className={refused["default"] === undefined ? "link-button" : "link-button menu-refused"} data-testid="preset-default" disabled={refused["default"] !== undefined || preset.default}
          aria-disabled={refused["default"] === undefined ? undefined : true} title={refused["default"] ?? isDefault} aria-description={refused["default"] === undefined ? isDefault : undefined}
          onClick={() => act(() => presets.write((api) => api.setDefaultPreset(entryId, preset.id)), "Choosing the agent for every new turn", "default",
            defaultDone(entryId, preset.name, knownAgentName(entryId)), defaultProblem)}>
          Make default{refused["default"] !== undefined && <span className="quiet refused-note">{refused["default"]}</span>}</button>
        <button type="button" className="link-button" onClick={copy} data-testid="preset-copy">Copy as JSON</button>
        {!confirming && (
          <Refusable reason={refused["delete"]}>
            <button type="button" className="link-button" onClick={() => setConfirming(true)} data-testid="preset-delete" {...off(refused["delete"])}>Delete</button>
          </Refusable>
        )}
      </div>
      {confirming && (
        <div className="preset-confirm" role="alert">
          <p className="preset-note">Delete {preset.name} and its {preset.versions.length} {preset.versions.length === 1 ? "version" : "versions"}? Runs keep what they recorded.{preset.default ? ` New runs will use ${ownLabel(entryId, entryName ?? knownAgentName(entryId))}.` : ""}</p>
          <div className="preset-confirm-actions">
            <button type="button" className="button" data-variant="danger" data-testid="preset-delete-confirm"
              onClick={() => act(async () => { await presets.write((api) => api.deletePreset(preset.id)); onDeleted?.(preset.name); if (presets.chosen?.id === preset.id) choose(null); }, "Deleting an agent", "delete", undefined, deleteProblem)}>Delete</button>
            <button type="button" className="button" data-variant="secondary" data-testid="preset-delete-keep" onClick={() => setConfirming(false)}>Keep</button>
          </div>
        </div>
      )}
      {copied !== undefined && (
        <label className="preset-field">
          <span className="quiet">v{active.version} as JSON (copied; Studio does not write it into your code)</span>
          <textarea className="chat-field preset-json" readOnly rows={8} value={copied} data-testid="preset-json" onFocus={(event) => event.target.select()} />
        </label>
      )}
      {problem !== undefined && <p className="problem" role="alert" data-testid="preset-problem">{problem}</p>}
      {done !== undefined && <p className="preset-done" role="status" data-testid="preset-default-done">{done}</p>}
      <PresetVersions entryId={entryId} preset={preset} act={act} duplicate={canDuplicate ? setDuplicate : undefined} activateRefused={refused["versions"]} duplicateRefused={createRefused} />
    </section>
  );
}

function PresetVersions({ entryId, preset, act, duplicate, activateRefused, duplicateRefused }: {
  readonly entryId: string; readonly preset: StudioPreset; readonly act: (call: () => Promise<unknown>, doing?: string, action?: string) => void;
  readonly duplicate: ((config: StudioPresetConfig) => void) | undefined;
  /** Why Use vN is off (the list refuses assistants:edit, or the server refused it), and why Duplicate is (assistants:create). */
  readonly activateRefused: string | undefined; readonly duplicateRefused: string | undefined;
}): ReactElement {
  const presets = usePresets(entryId);
  const { connection } = useConnection();
  const [open, setOpen] = useState<{ readonly version: number; readonly changes: readonly StudioPresetChange[] } | undefined>();
  const changes = (version: number) => act(async () => {
    if (open?.version === version) { setOpen(undefined); return; }
    const diff = await connection.call((api) => api.presetDiff(preset.id, version - 1, version));
    setOpen({ version, changes: diff.changes });
  }, "Showing what a version changed");
  return (
    <ol className="preset-versions" aria-label="Versions" data-testid="preset-versions">
      {[...preset.versions].reverse().map((version) => (
        <li key={version.version} className="preset-version" data-testid="preset-version" data-version={version.version}>
          <div className="preset-version-line">
            <span className="preset-version-name">v{version.version}</span>
            <span className="quiet">{version.note ?? new Date(version.createdAt).toLocaleString()}</span>
            {presets.chosen?.id === preset.id && presets.version === version.version && <span className="preset-active" data-testid="preset-version-next">Next run</span>}
            {version.version === preset.activeVersion
              ? <span className="preset-active" data-testid="preset-active">Active</span>
              : (
                <span className="refused-control">
                  <button type="button" className="link-button" data-testid="preset-activate" {...off(activateRefused)}
                    onClick={() => act(() => presets.write((api) => api.activatePresetVersion(preset.id, version.version)), "Switching versions", "versions")}>Use v{version.version}</button>
                  <RefusedNote reason={activateRefused ?? null} className="refused-line" />
                </span>
              )}
            {duplicate !== undefined && (
              <span className="refused-control">
                <button type="button" className="link-button" data-testid="preset-duplicate" {...off(duplicateRefused)}
                  onClick={() => duplicate(Object.hasOwn(version, "config") ? version.config : {})}>Duplicate</button>
                <RefusedNote reason={duplicateRefused ?? null} className="refused-line" />
              </span>
            )}
            {version.version > 1 && (
              <button type="button" className="link-button" aria-expanded={open?.version === version.version} data-testid="preset-changes"
                onClick={() => changes(version.version)}>Changes</button>
            )}
          </div>
          <SavedConfiguration key={preset.id} config={Object.hasOwn(version, "config") ? version.config : undefined} />
          {open?.version === version.version && (
            <ul className="preset-diff" data-testid="preset-diff">
              {open.changes.map((change) => (
                <li key={change.path} className="preset-change" data-testid="preset-change" data-path={change.path} data-kind={change.kind}>
                  <code>{change.path}</code> <span className="quiet">{change.kind}</span>
                  <span className="preset-change-values">{show(change.before)} → {show(change.after)}</span>
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ol>
  );
}

function SavedConfiguration({ config }: { readonly config: unknown }): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" className="link-button" aria-expanded={open} data-testid="preset-config-toggle"
        onClick={() => setOpen((current) => !current)}>Saved configuration</button>
      {open && <ValueView value={config} mode="json" testId="preset-config" />}
    </div>
  );
}

function show(value: unknown): string {
  if (value === null) return "(as written)";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

/** What the graph's own assistant row says about the default (which assistant new runs use is said once, at the sheet's top: newRunsWords). */
function implicitNote(catalog: StudioPresetCatalog | undefined): string {
  const other = catalog?.presets.find((item) => item.id === catalog.defaultPresetId);
  if (other !== undefined) return `The default is ${other.name}. Make this the default so everyone's new runs use the graph as written.`;
  return catalog !== undefined && catalog.presets.length > 0
    ? "This is the graph as written; make another agent the default instead."
    : "This is the graph as written; create a new agent to run it another way.";
}

/** A sheet action: on its own while allowed; refused, it and its reason (the line under it) stack in one .refused-control column. */
function Refusable({ reason, children }: { readonly reason: string | undefined; readonly children: ReactElement }): ReactElement {
  if (reason === undefined) return children;
  return <div className="refused-control">{children}<RefusedNote reason={reason} className="refused-line" /></div>;
}
