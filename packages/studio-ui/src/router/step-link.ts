import { routeHash, type GraphRoute } from "./routes.js";

/** Share a selection, never a local access key: rebuild from the origin, path and allowlisted route fields. */
export function routeLink(location: string, route: GraphRoute): string {
  const base = new URL(location);
  return `${base.origin}${base.pathname}${routeHash(route)}`;
}

/** A step reopens the graph; a thread link keeps its usual conversation view. */
export function stepLink(location: string, route: GraphRoute): string {
  return routeLink(location, { ...route, view: "graph" });
}
