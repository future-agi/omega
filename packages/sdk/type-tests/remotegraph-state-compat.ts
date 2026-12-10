// Compiled by `pnpm --filter @omega/sdk typecheck`, not run. A caller that builds a RemoteGraphState (a getState test double, a fake RemoteGraph) names the
// fields RemoteGraphState had at 6d53a98f; `parentConfig` and `createdAt` are read from the state a graph answers, so a value built without `parentConfig` compiles.
import type { RemoteGraphConfig, RemoteGraphState } from "../src/index.js";

export const withoutParent: RemoteGraphState = { values: null, next: [], config: {}, metadata: {}, tasks: [], createdAt: null };
export const withParent: RemoteGraphState = { values: null, next: [], config: {}, metadata: {}, tasks: [], createdAt: null, parentConfig: null };
export const withParentConfig: RemoteGraphState = {
  values: { a: 1 }, next: ["n"], config: {}, metadata: {}, tasks: [], createdAt: "2026-01-01T00:00:00Z", parentConfig: { configurable: { thread_id: "t", checkpoint_id: "c" } }
};
export const read = (state: RemoteGraphState): RemoteGraphConfig | null | undefined => state.parentConfig;
