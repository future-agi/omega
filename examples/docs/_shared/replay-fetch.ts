/**
 * Wire replay for the docs snippet tests: run a snippet against a real vendor's provider code with no
 * key and no network.
 *
 * The replay moved to `@omega/core/testing` (`withReplay`, `installReplayFetch`, `createReplayFetch`).
 * This file re-exports it and keeps the two things only the docs need: fixtures named by their path
 * under `examples/docs/_fixtures/` (`withReplay("openai/tool-call", () => main())`), and the network
 * guard, installed when this file is imported.
 *
 * Build providers inside `main()`: a provider built at module load keeps the real `fetch`, which the
 * network guard then rejects.
 */

import {
  installNetworkGuard,
  installReplayFetch as installCoreReplayFetch,
  loadReplayFixture,
  withReplay as withCoreReplay,
  type RecordedRequest,
  type ReplayFixture,
  type ReplayHandle
} from "@omega/core/testing";

installNetworkGuard();

export {
  expectationProblems,
  viewRequest,
  type ModelRequestView,
  type RecordedRequest,
  type ReplayExchange,
  type ReplayExpectation,
  type ReplayFixture,
  type ReplayHandle,
  type ReplayResponse,
  type SseEvent
} from "@omega/core/testing";

const FIXTURES = new URL("../_fixtures/", import.meta.url);

/** Read `_fixtures/<name>.json`, for example `loadFixture("openai/tool-call")`. */
export function loadFixture(name: string): ReplayFixture {
  return loadReplayFixture(new URL(`${name}.json`, FIXTURES));
}

const fixtureOf = (fixture: ReplayFixture | string): ReplayFixture => (typeof fixture === "string" ? loadFixture(fixture) : fixture);

/** Replace `globalThis.fetch` with the replay of `fixtures` (objects, or names under `_fixtures/`), in order. Call `restore()` when done. */
export function installReplayFetch(...fixtures: readonly (ReplayFixture | string)[]): ReplayHandle {
  return installCoreReplayFetch(...fixtures.map(fixtureOf));
}

/**
 * Run `run` with `fetch` replaced by the replay of `fixtures` (objects, or names under `_fixtures/`),
 * then restore `fetch` and check that every exchange was used and every request matched.
 */
export function withReplay<T>(
  fixtures: ReplayFixture | string | readonly (ReplayFixture | string)[],
  run: () => Promise<T>
): Promise<{ readonly result: T; readonly requests: readonly RecordedRequest[] }> {
  const list = Array.isArray(fixtures) ? (fixtures as readonly (ReplayFixture | string)[]) : [fixtures as ReplayFixture | string];
  return withCoreReplay(list.map(fixtureOf), run);
}

/**
 * A fixture whose requests carry Anthropic's default server tools: an `anthropic:` model goes to Anthropic's own API,
 * which gets `web_search` and `web_fetch` after the agent's own tools unless `serverTools: {}` is set. The replies
 * stay as recorded; only the `tools` each request is expected to show gain the two names.
 */
export function withDefaultServerTools(fixture: ReplayFixture | string): ReplayFixture {
  const source = fixtureOf(fixture);
  return {
    ...source,
    exchanges: source.exchanges.map((exchange) => exchange.request.expect?.tools === undefined ? exchange : {
      ...exchange,
      request: { ...exchange.request, expect: { ...exchange.request.expect, tools: [...exchange.request.expect.tools, "web_search", "web_fetch"] } }
    })
  };
}
