import type { ReactElement } from "react";
import { routeHash, type GraphRoute } from "../router/routes.js";
import type { GraphCrumb } from "./subgraph-view.js";

/**
 * Ordinary hash links preserve run/step/node context and give Back/Forward their usual graph locations. On the whole graph,
 * with nothing to go back to, there is no line at all: a lone "Whole graph" would only take room from the map.
 */
export function GraphBreadcrumbs({ crumbs, route }: { readonly crumbs: readonly GraphCrumb[]; readonly route: GraphRoute }): ReactElement | null {
  const only = crumbs.length === 1 ? crumbs[0] : undefined;
  if (only !== undefined && only.id === route.focusId && only.xray === route.xray) return null;
  return (
    <nav aria-label="Graph location" style={{ padding: "8px 16px", borderBottom: "1px solid var(--border)" }}>
      <ol style={{ display: "flex", flexWrap: "wrap", gap: 8, listStyle: "none", margin: 0, padding: 0 }}>
        {crumbs.map((crumb, index) => (
          <li key={index} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            {index > 0 && <span aria-hidden="true">→ </span>}
            {/* The current location is text, not another control; Whole graph still escapes a missing child or resets xray. */}
            {crumb.id === route.focusId && crumb.xray === route.xray ? (
              <span aria-current="page">{crumb.label}</span>
            ) : (
              <a href={routeHash({ ...route, focusId: crumb.id, xray: crumb.xray })}>{crumb.label}</a>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}
