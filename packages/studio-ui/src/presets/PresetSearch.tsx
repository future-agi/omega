// "Find in every agent" in the assistants sheet (LangGraph's assistants search and count, local): saved assistants of any
// agent of the project by name or text tag, sorted and paged, with how many match of all kept. Nothing is read until
// the person asks; a search whose answer arrives after a newer one started is dropped. This agent's match is chosen
// here; another agent's match opens that agent.

import { useRef, useState, type ReactElement } from "react";
import type { StudioPresetFilter, StudioPresetSearchRequest } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { routeHash } from "../router/routes.js";
import { own } from "./preset-reduced.js";

const PAGE = 20;
type Sort = StudioPresetSearchRequest["sortBy"];
const SORTS: readonly { readonly value: Sort; readonly label: string }[] = [
  { value: "updatedAt", label: "Last updated" }, { value: "createdAt", label: "Newest" }, { value: "name", label: "Name" }
];

interface Row { readonly id: string; readonly entryId: string; readonly name: string; readonly updatedAt: string; readonly activeVersion: number; readonly isDefault: boolean; readonly hidden: boolean }
interface Found { readonly rows: readonly Row[]; readonly total: number; readonly count: number; readonly offset: number; readonly filtered: boolean }

const text = (value: unknown): string => typeof value === "string" ? value : "";
const whole = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : 0;

function toRow(value: unknown): Row {
  return {
    id: text(own(value, "id")), entryId: text(own(value, "entryId")), name: text(own(value, "name")), updatedAt: text(own(value, "updatedAt")),
    activeVersion: whole(own(value, "activeVersion")), isDefault: own(value, "default") === true,
    // A caller without assistants:read receives { id, entryId, name }: no version, no dates, nothing to use.
    hidden: typeof own(value, "activeVersion") !== "number"
  };
}

export function PresetSearch({ entryId, onChoose, close }: {
  readonly entryId: string; readonly onChoose: (presetId: string) => void; readonly close: () => void;
}): ReactElement {
  const { connection } = useConnection();
  const [name, setName] = useState("");
  const [tag, setTag] = useState("");
  const [value, setValue] = useState("");
  const [sort, setSort] = useState<Sort>("updatedAt");
  const [found, setFound] = useState<Found | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const labels = useRef<ReadonlyMap<string, string> | undefined>(undefined);
  const started = useRef(0);
  const kept = useRef(0);
  const submitted = useRef<{ readonly filter: StudioPresetFilter; readonly sort: Sort } | undefined>(undefined);

  const search = async (filter: StudioPresetFilter, by: Sort, offset: number): Promise<void> => {
    const number = ++started.current;
    setLoading(true);
    try {
      const [result, counted, entries] = await Promise.all([
        connection.call((api) => api.searchPresets({ ...filter, sortBy: by, sortOrder: by === "name" ? "asc" : "desc", limit: PAGE, offset })),
        connection.call((api) => api.countPresets({})),
        labels.current === undefined ? connection.call((api) => api.entries()) : Promise.resolve(undefined)
      ]);
      if (number < started.current || number <= kept.current) return;
      kept.current = number;
      if (entries !== undefined) {
        const list = own(entries, "entries");
        const map = new Map<string, string>();
        for (const entry of Array.isArray(list) ? list as unknown[] : []) map.set(text(own(entry, "id")), text(own(entry, "label")));
        labels.current = map;
      }
      const presets = own(result, "presets");
      setFound({
        rows: (Array.isArray(presets) ? presets as unknown[] : []).map(toRow), total: whole(own(result, "total")),
        count: whole(own(counted, "count")), offset, filtered: Object.keys(filter).length > 0
      });
      setProblem(undefined);
      setLoading(false);
    } catch (error) {
      if (number < started.current) return;
      kept.current = number;
      setFound(undefined);
      setProblem(error instanceof Error ? error.message : String(error));
      setLoading(false);
    }
  };

  const filterNow = (): StudioPresetFilter => {
    const trimmed = name.trim();
    return { ...(trimmed === "" ? {} : { name: trimmed }), ...(tag === "" ? {} : { metadata: { [tag]: value } }) };
  };
  const submit = (): void => {
    const filter = filterNow();
    submitted.current = { filter, sort };
    void search(filter, sort, 0);
  };
  const page = (offset: number): void => {
    const last = submitted.current;
    if (last !== undefined) void search(last.filter, last.sort, offset);
  };
  const choose = (next: Sort): void => {
    setSort(next);
    if (submitted.current === undefined) return;
    const filter = filterNow();
    submitted.current = { filter, sort: next };
    void search(filter, next, 0);
  };
  const label = (id: string): string => {
    const known = labels.current?.get(id);
    return known === undefined || known === "" ? id : known;
  };

  return (
    <section className="preset-search" aria-label="Find in every agent">
      <form data-testid="preset-search" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <h3 className="preset-search-title">Find in every agent</h3>
        <p className="quiet">Search kept agents by name or tag across this project.</p>
        <label className="field">
          <span className="field-label">Name contains</span>
          <input type="text" maxLength={120} value={name} data-testid="preset-search-name" onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Tag</span>
          <input type="text" value={tag} data-testid="preset-search-tag" onChange={(event) => setTag(event.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Value</span>
          <input type="text" value={value} data-testid="preset-search-value" onChange={(event) => setValue(event.target.value)} />
          <span className="field-about quiet">Matches text tags.</span>
        </label>
        <label className="field">
          <span className="field-label">Sort by</span>
          <select value={sort} data-testid="preset-search-sort" onChange={(event) => choose(event.target.value as Sort)}>
            {SORTS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <button type="submit" className="button">Search</button>
      </form>
      {loading && <p className="quiet" role="status">Searching…</p>}
      {problem !== undefined && <p className="form-problem" role="alert" data-testid="preset-search-problem">{problem}</p>}
      {found !== undefined && (
        <div className="preset-search-results">
          <p className="quiet" role="status" data-testid="preset-search-count">
            {found.filtered ? `${found.total} of ${found.count} agents match.` : `${found.count} kept agents in this project.`}
          </p>
          {found.rows.length === 0
            ? <p className="quiet">No agents match. Try another name or tag.</p>
            : (
              <ul aria-label="Matching agents">
                {found.rows.map((row) => (
                  <li key={`${row.entryId}/${row.id}`} className="preset-search-row" data-testid="preset-search-row" data-preset-id={row.id}>
                    <span className="preset-row-name">{row.name}</span>
                    <span className="quiet preset-row-detail">{row.hidden ? `${label(row.entryId)} · name only` : `${label(row.entryId)} · v${row.activeVersion}${row.isDefault ? " · default" : ""}`}</span>
                    {!row.hidden && <time className="quiet preset-row-detail" dateTime={row.updatedAt}>{row.updatedAt}</time>}
                    {row.entryId === entryId
                      ? row.hidden ? null : <button type="button" className="button" data-testid="preset-search-use" onClick={() => onChoose(row.id)}>Use</button>
                      : (
                        <a data-testid="preset-search-open" onClick={close}
                          href={routeHash({ kind: "entry", entryId: row.entryId, runId: undefined, xray: 0 })}>{`Open ${label(row.entryId)}`}</a>
                      )}
                  </li>
                ))}
              </ul>
            )}
          <div className="preset-search-pages">
            {found.offset > 0 && <button type="button" className="button" data-testid="preset-search-prev" onClick={() => page(Math.max(0, found.offset - PAGE))}>Previous</button>}
            {found.offset + found.rows.length < found.total && <button type="button" className="button" data-testid="preset-search-next" onClick={() => page(found.offset + PAGE)}>Next</button>}
          </div>
        </div>
      )}
    </section>
  );
}
