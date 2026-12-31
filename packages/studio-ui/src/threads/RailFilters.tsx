// The conversations list's search and filters (LG-058): a search field always (`/` focuses it, which its title says:
// the placeholder holds only words that fit the 240 px list, never a cut-off hint), and behind "Filter"
// the status, which agents, how recent, metadata and state key = value pairs, feedback, and a state field to show in the list (STUDIO-10X §4 words: conversation, agent). A filter in use says so, with one way to clear them all.

import type { ReactElement, RefObject } from "react";
import type { StudioThreadStatus } from "@omega/studio-protocol/client";
import { filterChips, filtersActive, NO_FILTERS, RECENCY_FILTERS, STATUS_FILTERS, validShownField, type EntryScope, type Recency, type ThreadFilters } from "./thread-words.js";

export interface RailFiltersProps {
  readonly filters: ThreadFilters;
  readonly change: (filters: ThreadFilters) => void;
  readonly open: boolean;
  readonly toggle: () => void;
  readonly searchRef: RefObject<HTMLInputElement>;
}

export function RailFilters({ filters, change, open, toggle, searchRef }: RailFiltersProps): ReactElement {
  const active = filtersActive({ ...filters, search: "" });
  const chips = filterChips(filters);
  return (
    <div className="rail-filters">
      <div className="rail-search">
        <label className="sr-only" htmlFor="thread-search">Search chats</label>
        <div className="rail-search-box">
          <input id="thread-search" ref={searchRef} className="filter rail-field" type="search" placeholder="Search chats"
            title="Search ( / )" aria-keyshortcuts="/" value={filters.search} aria-describedby="thread-search-hint"
            onChange={(event) => change({ ...filters, search: event.target.value })} data-testid="thread-search" />
          {filters.search !== "" && (
            <button type="button" className="icon-button rail-search-clear" aria-label="Clear search" title="Clear search"
              onClick={() => { change({ ...filters, search: "" }); searchRef.current?.focus(); }} data-testid="thread-search-clear">×</button>
          )}
        </div>
        <button type="button" className="link-button rail-filter-toggle" aria-expanded={open} aria-controls="thread-filters"
          onClick={toggle} data-testid="thread-filter-toggle">{active ? "Filtered" : "Filter"}</button>
      </div>
      <p id="thread-search-hint" className="quiet rail-hint">Searches titles only, not what was said.</p>
      {chips.length > 0 && (
        <ul className="rail-chips" aria-label="Filters in use" data-testid="thread-filter-chips">
          {chips.map((chip) => (
            <li key={chip.id} className="rail-chip" data-chip={chip.id}>
              <span>{chip.label}</span>
              <button type="button" className="rail-chip-remove" aria-label={`Remove filter ${chip.label}`} title="Remove this filter"
                onClick={() => change(chip.remove(filters))} data-testid={`thread-chip-remove-${chip.id}`}>×</button>
            </li>
          ))}
        </ul>
      )}
      {open && (
        <div id="thread-filters" className="rail-filter-fields">
          <label className="rail-filter">
            <span>Status</span>
            <select className="select" value={filters.status} data-testid="thread-status-filter"
              onChange={(event) => change({ ...filters, status: event.target.value as StudioThreadStatus | "" })}>
              {STATUS_FILTERS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          <label className="rail-filter">
            <span>Agents</span>
            <select className="select" value={filters.scope} data-testid="thread-entry-filter"
              onChange={(event) => change({ ...filters, scope: event.target.value as EntryScope })}>
              <option value="entry">This agent</option>
              <option value="all">All agents</option>
            </select>
          </label>
          <label className="rail-filter">
            <span>Changed</span>
            <select className="select" value={filters.recency} data-testid="thread-recency-filter"
              onChange={(event) => change({ ...filters, recency: event.target.value as Recency })}>
              {RECENCY_FILTERS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          <div className="rail-filter">
            <span>Metadata</span>
            <div className="rail-metadata-filter">
              <input className="filter rail-field" type="text" aria-label="Metadata key" placeholder="Key" value={filters.metadataKey}
                onChange={(event) => change({ ...filters, metadataKey: event.target.value })} data-testid="thread-metadata-key" />
              <input className="filter rail-field" type="text" aria-label="Metadata value" placeholder="Value" value={filters.metadataValue}
                title="A number, true, false or null matches as that; other text matches as text"
                onChange={(event) => change({ ...filters, metadataValue: event.target.value })} data-testid="thread-metadata-value" />
            </div>
            <p className="quiet">To match the text "3" rather than the number, type "3" with quotes.</p>
          </div>
          <div className="rail-filter">
            <span>State</span>
            <div className="rail-metadata-filter">
              <input className="filter rail-field" type="text" aria-label="State key" placeholder="Key, like topic or state.topic" value={filters.stateKey}
                onChange={(event) => change({ ...filters, stateKey: event.target.value })} data-testid="thread-state-key" />
              <input className="filter rail-field" type="text" aria-label="State value" placeholder="Value" value={filters.stateValue}
                title="A number, true, false or null matches as that; other text matches as text"
                onChange={(event) => change({ ...filters, stateValue: event.target.value })} data-testid="thread-state-value" />
            </div>
            <p className="quiet">Matches the chat's current state from its State tab. A dot reaches a value inside another: in an Omega workflow the state is under state and the input under input, so write state.topic or input.question. A chat with no turns has no state.</p>
          </div>
          <div className="rail-filter">
            <span>Show in list</span>
            <input className="filter rail-field" type="text" aria-label="State field to show" placeholder="Field, like topic or items.0"
              value={filters.shownField} onChange={(event) => change({ ...filters, shownField: event.target.value })} data-testid="thread-shown-field" />
            {filters.shownField.trim() !== "" && !validShownField(filters.shownField) && (
              <p className="quiet" data-testid="thread-shown-field-hint">Use a dot path like topic or items.0, with no empty parts.</p>
            )}
          </div>
          <div className="rail-filter">
            <span>Has feedback</span>
            <div className="rail-metadata-filter">
              <input className="filter rail-field" type="text" aria-label="Feedback key" placeholder="Key" value={filters.feedbackKey}
                title="Lists the turns with this feedback key, such as thumbs"
                onChange={(event) => change({ ...filters, feedbackKey: event.target.value })} data-testid="thread-feedback-key" />
              <input className="filter rail-field" type="text" aria-label="Feedback value" placeholder="Value" value={filters.feedbackValue}
                title="Matches the value as text, such as true for a thumbs up; empty matches any value"
                onChange={(event) => change({ ...filters, feedbackValue: event.target.value })} data-testid="thread-feedback-value" />
            </div>
          </div>
          {active && (
            <button type="button" className="link-button" onClick={() => change({ ...NO_FILTERS, search: filters.search, shownField: filters.shownField })} data-testid="thread-filter-clear">
              Clear filters
            </button>
          )}
        </div>
      )}
    </div>
  );
}
