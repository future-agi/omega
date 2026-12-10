// The ways out of an empty conversation list: Clear search for a search, Clear filters for filters, and Clear all when both are in use.

import type { ReactElement } from "react";
import { filtersActive, NO_FILTERS, type ThreadFilters } from "./thread-words.js";

export function EmptyClears({ filters, change }: { readonly filters: ThreadFilters; readonly change: (filters: ThreadFilters) => void }): ReactElement {
  const searching = filters.search.trim() !== "";
  const filtering = filtersActive({ ...filters, search: "" });
  const clears: Array<{ readonly id: string; readonly label: string; readonly next: ThreadFilters }> = [];
  if (searching) clears.push({ id: "search", label: "Clear search", next: { ...filters, search: "" } });
  if (filtering) clears.push({ id: "filters", label: "Clear filters", next: { ...NO_FILTERS, search: filters.search, shownField: filters.shownField } });
  if (searching && filtering) clears.push({ id: "all", label: "Clear all", next: { ...NO_FILTERS, shownField: filters.shownField } });
  return (
    <div className="rail-empty-clears">
      {clears.map((clear, index) => (
        <button key={clear.id} type="button" className="link-button" data-testid={index === 0 ? "rail-empty-clear" : `rail-empty-clear-${clear.id}`}
          onClick={() => change(clear.next)}>{clear.label}</button>
      ))}
    </div>
  );
}
