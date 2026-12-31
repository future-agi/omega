import { isGraphRoute, parseRoute, routeHash, type CheckpointPair, type GraphRoute } from "../router/routes.js";

/** Puts the comparison of two saved points in the address (or takes it out), so a link reopens it. The entry page opens Compare saved points from it. */
export function writeLink(compare: CheckpointPair | undefined): void {
  rewrite(({ compare: _previous, ...rest }) => (compare === undefined ? rest : { ...rest, compare: { left: compare.left, right: compare.right, points: true } }));
}

/** Puts the run whose comparison with the run it came from is open in the address, or takes it out. */
export function writeOrigin(runId: string | undefined): void {
  rewrite(({ origin: _previous, ...rest }) => (runId === undefined ? rest : { ...rest, origin: runId }));
}

/** The run that the address opens the comparison with its origin for. */
export function linkedOrigin(): string | undefined {
  const route = typeof window === "undefined" ? undefined : parseRoute(window.location?.hash ?? "");
  return route !== undefined && isGraphRoute(route) ? route.origin : undefined;
}

function rewrite(change: (route: GraphRoute) => GraphRoute): void {
  if (typeof window === "undefined" || window.location === undefined) return;
  const route = parseRoute(window.location.hash);
  if (!isGraphRoute(route)) return;
  const hash = routeHash(change(route));
  if (hash === window.location.hash) return;
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hash}`);
  window.dispatchEvent?.(new Event("popstate"));
}
