// The Diff tab of a step (UX spec §4.8): what changed in the state against the previous step (the default)
// or any other step of the run picked from a list, as added, removed and changed paths with + − ~ glyphs and
// words (never colour alone). "Patch" shows the same changes as the RFC 6902 document itself.

import { useMemo, useState, type ReactElement } from "react";
import type { StudioCheckpoint } from "@omega/studio-protocol/client";
import { SafeText } from "../render/SafeText.js";
import { diffJson, readablePath, toJsonPatch, type Json, type StateChange } from "./json-patch.js";
import { TwoWaySwitch, type SwitchOption } from "./ValueView.js";

export type DiffMode = "changes" | "patch";
const MODE_OPTIONS: readonly [SwitchOption<DiffMode>, SwitchOption<DiffMode>] = [
  { value: "changes", label: "Changes" }, { value: "patch", label: "Patch" }
];
/** The compare choice that means "nothing": every field of the step counts as added. */
const NOTHING = "nothing";

const LOOK: Readonly<Record<StateChange["op"], { readonly glyph: string; readonly word: string }>> = {
  add: { glyph: "+", word: "added" }, remove: { glyph: "−", word: "removed" }, replace: { glyph: "~", word: "changed" }
};

export interface DiffViewProps {
  readonly steps: readonly StudioCheckpoint[];
  readonly index: number;
  readonly mode: DiffMode;
  readonly setMode: (mode: DiffMode) => void;
}

export function DiffView({ steps, index, mode, setMode }: DiffViewProps): ReactElement {
  const [picked, setPicked] = useState<string | undefined>();
  const step = steps[index]!;
  const previous = index > 0 ? steps[index - 1]!.id : NOTHING;
  const against = picked !== undefined && (picked === NOTHING || steps.some((item) => item.id === picked)) ? picked : previous;
  const base = steps.find((item) => item.id === against);
  const changes = useMemo(() => diffJson((base?.state ?? {}) as Json, step.state as Json), [base, step]);
  return (
    <div className="inspect" data-testid="diff-view" data-against={base?.id ?? NOTHING}>
      <div className="inspect-tools">
        <label className="compare">
          <span className="compare-label">Compared with</span>
          <select className="select" value={against} onChange={(event) => setPicked(event.target.value)} data-testid="diff-against">
            {steps.map((item, at) => at === index ? null : (
              <option key={item.id} value={item.id}>{`Step ${at + 1}${at === index - 1 ? " (previous)" : ""}`}</option>
            ))}
            <option value={NOTHING}>{index === 0 ? "Nothing (previous)" : "Nothing (before the run)"}</option>
          </select>
        </label>
        <TwoWaySwitch label="Diff view" options={MODE_OPTIONS} value={mode} onChange={setMode} testId="diff-mode" />
      </div>
      {changes.length === 0 && <p className="muted" data-testid="diff-empty">No changes between these steps.</p>}
      {changes.length > 0 && mode === "changes" && (
        <ul className="diff-list" data-testid="diff-list">
          {changes.map((change) => <DiffRow key={`${change.op}:${change.path}`} change={change} />)}
        </ul>
      )}
      {changes.length > 0 && mode === "patch" && (
        <SafeText value={JSON.stringify(toJsonPatch(changes), null, 2)} testId="diff-patch" />
      )}
    </div>
  );
}

function DiffRow({ change }: { readonly change: StateChange }): ReactElement {
  const look = LOOK[change.op];
  return (
    <li className={`diff-row diff-${change.op}`} data-testid="diff-row" data-op={change.op} data-path={change.path}>
      <span className="diff-head">
        <span className="diff-glyph" aria-hidden="true">{look.glyph}</span>
        <span className="diff-word">{look.word}</span>
        <code className="diff-path" title={change.path}>{readablePath(change.path)}</code>
      </span>
      {change.op !== "add" && <DiffValue label="was" value={change.before} />}
      {change.op !== "remove" && <DiffValue label="now" value={change.after} />}
    </li>
  );
}

function DiffValue({ label, value }: { readonly label: string; readonly value: Json }): ReactElement {
  return (
    <div className="diff-value">
      <span className="diff-value-label">{label}</span>
      <SafeText value={JSON.stringify(value, null, 2)} />
    </div>
  );
}
