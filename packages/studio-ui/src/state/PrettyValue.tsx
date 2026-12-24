// A value as a collapsible tree (UX spec §4.7, LG-089): objects and arrays fold, the first two levels open,
// and every leaf is shown as its JSON literal, so a string keeps its quotes and a markup payload stays
// characters. Everything is a React text node; nothing is ever parsed as markup. Each row carries its JSON
// Pointer (`data-path`), the same path the Diff names.

import type { ReactElement } from "react";
import { pointerToken, type Json } from "./json-patch.js";

/** Levels shown when the tree first opens: the top-level fields and, inside each, its own fields. */
export const PRETTY_OPEN_LEVELS = 2;
/** Children shown per object or array; switching to JSON shows everything. */
export const PRETTY_CHILD_LIMIT = 500;

type Branch = { readonly [key: string]: Json } | readonly Json[];

const isBranch = (value: Json): value is Branch => typeof value === "object" && value !== null;

export function PrettyValue({ value, testId }: { readonly value: Json; readonly testId?: string }): ReactElement {
  if (!isBranch(value)) {
    return <div className="pretty" data-testid={testId}><Leaf value={value} /></div>;
  }
  return (
    <div className="pretty" data-testid={testId}>
      <Children value={value} path="" depth={0} />
    </div>
  );
}

function Children({ value, path, depth }: { readonly value: Branch; readonly path: string; readonly depth: number }): ReactElement {
  const entries: Array<readonly [string, Json]> = Array.isArray(value)
    ? value.map((item, index) => [String(index), item] as const)
    : Object.entries(value);
  if (entries.length === 0) return <p className="pretty-empty muted">{Array.isArray(value) ? "No items" : "No fields"}</p>;
  const shown = entries.slice(0, PRETTY_CHILD_LIMIT);
  return (
    <ul className="pretty-list">
      {shown.map(([key, child]) => <Row key={key} name={key} value={child} path={`${path}/${pointerToken(key)}`} depth={depth} />)}
      {entries.length > shown.length && (
        <li className="pretty-more muted">{entries.length - shown.length} more not shown · switch to JSON to see all</li>
      )}
    </ul>
  );
}

function Row({ name, value, path, depth }: { readonly name: string; readonly value: Json; readonly path: string; readonly depth: number }): ReactElement {
  if (!isBranch(value)) {
    return (
      <li className="pretty-row" data-path={path}>
        <span className="pretty-key">{name}</span>
        <Leaf value={value} />
      </li>
    );
  }
  const count = Array.isArray(value) ? value.length : Object.keys(value).length;
  const size = `${count} ${Array.isArray(value) ? (count === 1 ? "item" : "items") : (count === 1 ? "field" : "fields")}`;
  // An empty list or object holds nothing to open: its row says so, with no fold.
  if (count === 0) {
    return (
      <li className="pretty-row" data-path={path}>
        <span className="pretty-key">{name}</span>
        <span className="pretty-size">{size}</span>
      </li>
    );
  }
  return (
    <li className="pretty-row pretty-branch" data-path={path}>
      <details open={depth < PRETTY_OPEN_LEVELS - 1}>
        <summary><span className="pretty-key">{name}</span> <span className="pretty-size">{size}</span></summary>
        <Children value={value} path={path} depth={depth + 1} />
      </details>
    </li>
  );
}

function Leaf({ value }: { readonly value: Json }): ReactElement {
  const kind = value === null ? "null" : typeof value;
  return <span className={`pretty-value pretty-${kind}`}>{JSON.stringify(value)}</span>;
}
