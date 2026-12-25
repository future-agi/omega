/**
 * Catalog providers that no longer answer at the address in the snapshot, by catalog id, with the reason a route is
 * refused: the vendor closed the service, or moved it to the address given. Checked against each vendor's own site,
 * documentation and API on 2026-12-23. An entry leaves when a snapshot refresh drops the provider or corrects its
 * address. Not exported from the package: `MODELS_DEV_REFUSED_PROVIDERS` holds the same reasons.
 */
const CLOSED = "the service has closed";

export const MODELS_DEV_GONE_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({
  clarifai: CLOSED,
  crof: CLOSED,
  iflowcn: CLOSED,
  inference: "its API moved to https://api.inference.net/v1",
  lilac: CLOSED,
  llmtech: CLOSED,
});

/** What to do about a catalog provider with no route: a closed service has no address to pass a provider for. */
export function noRouteNextStep(reason: string): string {
  return reason === CLOSED ? "Name a model of another vendor." : "Pass an explicit provider.";
}
