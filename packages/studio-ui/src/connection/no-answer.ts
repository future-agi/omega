// A request that got no answer, in words of our own: the browser's ("Failed to fetch", "Load failed") name neither the server nor
// what to do. It stays a TypeError, by which the page knows that nothing answered (gate.ts gateForFailure).

import type { ServerKind } from "./gate.js";

const NAMES: Readonly<Record<ServerKind, string>> = { dev: "omega dev", serve: "omega serve" };

/** What a failed fetch says; any other failure (a cancelled request) stays as it is. A write may have arrived although its answer did not. */
export function noAnswer(
  error: unknown,
  server: ServerKind | undefined,
  method: string | undefined,
): unknown {
  if (!(error instanceof TypeError)) return error;
  const read = method === undefined || method.toUpperCase() === "GET";
  return new TypeError(
    `${server === undefined ? "The server" : NAMES[server]} did not answer${read ? ". Try again once this page is connected." : ", so this may or may not have been done. Once this page is connected, look whether it was done before you try again."}`,
    { cause: error },
  );
}
