import { isGraphRoute, parseRoute, routeHash, type CheckpointPair } from "../router/routes.js";

/** Puts the comparison in the address (or takes it out), so a link reopens it. The entry page opens the compare drawer from it. */
export function writeLink(compare: CheckpointPair | undefined): void {
  if (typeof window === "undefined") return;
  const route = parseRoute(window.location.hash);
  if (!isGraphRoute(route)) return;
  const { compare: _previous, ...rest } = route;
  const hash = routeHash(compare === undefined ? rest : { ...rest, compare });
  if (hash === window.location.hash) return;
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hash}`);
  window.dispatchEvent?.(new Event("popstate"));
}
