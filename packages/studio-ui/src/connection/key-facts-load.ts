// Loading the key card's facts: one concern. They load with the 401 that calls for them (connection.ts loads them, then
// reads the server's health through them), so a tab whose key opens the page does not download them, and the card is
// whole when its gate is set. A load that fails leaves the card's short words; the next key gate asks again.

export type KeyFactsModule = typeof import("./KeyFacts.js");

let loaded: KeyFactsModule | undefined;
let loading: Promise<KeyFactsModule | undefined> | undefined;

export function loadKeyFacts(): Promise<KeyFactsModule | undefined> {
  loading ??= import("./KeyFacts.js").then((module) => (loaded = module), () => { loading = undefined; return undefined; });
  return loading;
}

/** The facts module once it has loaded. */
export function keyFacts(): KeyFactsModule | undefined { return loaded; }
