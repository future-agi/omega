import { useState, type ReactElement } from "react";
import type { StudioEvaluatorVersion } from "@omega/studio-protocol/client";
import { useLoad } from "../app/hooks.js";
import { useDatasetsVersion } from "../datasets/useDatasets.js";

/** A selection owns its version and resolved judge ID, independently of later registry reads. */
export interface SavedCheck { readonly ref: string; readonly id: string; readonly label: string }

function choice(entry: StudioEvaluatorVersion): SavedCheck | undefined {
  const name = Object.hasOwn(entry, "name") ? entry.name : undefined;
  const version = Object.hasOwn(entry, "version") ? entry.version : undefined;
  const judge = Object.hasOwn(entry, "judge") ? entry.judge : undefined;
  if (name === undefined || version === undefined || judge === undefined) return undefined;
  const id = (Object.hasOwn(judge, "id") ? judge.id : undefined) ?? name;
  return { ref: `${name}@${version}`, id, label: `${name} v${version}` };
}

export function SavedEvaluatorPicker({ selected, onChange, readsOnOpen = false }: {
  readonly selected: readonly SavedCheck[];
  readonly onChange: (checks: readonly SavedCheck[]) => void;
  /** The place it is in is opened and closed (a run's record) and reads the checks each time: with none saved it offers no Refresh. */
  readonly readsOnOpen?: boolean;
}): ReactElement {
  const at = useDatasetsVersion();
  const [limit, setLimit] = useState(20);
  const [refresh, setRefresh] = useState(0);
  // Expanding a prefix keeps earlier names reachable, without accumulating stale pages on refresh.
  const loaded = useLoad(`saved-checks:${at}:${limit}:${refresh}`, (api) => api.evaluators.list({ limit, offset: 0 }));
  const page = loaded.state === "ready" ? loaded.value : undefined;
  const entries = page !== undefined && Object.hasOwn(page, "evaluators") ? page.evaluators : [];
  const total = page !== undefined && Object.hasOwn(page, "total") ? page.total : 0;
  const choices = new Map(selected.map((item) => [item.ref, item]));
  for (const entry of entries) {
    const item = choice(entry);
    if (item !== undefined && !choices.has(item.ref)) choices.set(item.ref, item);
  }
  return (
    <fieldset className="preset-tools experiment-judges" data-testid="saved-checks">
      <legend>Saved checks (optional)</legend>
      <p className="quiet">Chosen versions stay pinned. Choose at most 20 checks in total.</p>
      {loaded.state === "loading" && <p role="status">Loading saved checks…</p>}
      {loaded.state === "failed" && <p role="status">Could not load saved checks. Your choices are kept; try refreshing.</p>}
      {loaded.state === "ready" && total === 0 && <p className="quiet">No saved checks yet.</p>}
      {[...choices.values()].map((item) => (
        <label key={item.ref} className="preset-check">
          <input type="checkbox" aria-label={`Saved check ${item.label}`} data-testid="saved-check" data-ref={item.ref}
            checked={selected.some((check) => check.ref === item.ref)}
            onChange={(event) => onChange(event.target.checked ? [...selected.filter((check) => check.ref !== item.ref), item] : selected.filter((check) => check.ref !== item.ref))} />
          {item.label}
        </label>
      ))}
      {entries.length < total && <button type="button" className="button" data-testid="saved-checks-more" onClick={() => setLimit(limit + 20)}>Load more</button>}
      {!(readsOnOpen && loaded.state === "ready" && choices.size === 0) && <button type="button" className="button" data-testid="saved-checks-refresh" onClick={() => setRefresh(refresh + 1)}>Refresh saved checks</button>}
    </fieldset>
  );
}
