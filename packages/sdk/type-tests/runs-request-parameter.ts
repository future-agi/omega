// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run. `Parameters` of an overloaded member
// reads its LAST overload, so each run call declares the request-first signature last, as it was before the LangGraph forms
// were added, and `Parameters<RemoteRuns[member]>` stays what it was.
import type { RemoteRunCommandRequest, RemoteRunOptions, RemoteRunRequest, RemoteRuns } from "../src/index.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const createRequest: Same<Parameters<RemoteRuns["create"]>[0], RemoteRunRequest | RemoteRunCommandRequest> = true;
export const createOptions: Same<Parameters<RemoteRuns["create"]>[1], RemoteRunOptions | undefined> = true;
export const waitRequest: Same<Parameters<RemoteRuns["wait"]>[0], RemoteRunRequest | RemoteRunCommandRequest> = true;
export const getRunId: Same<Parameters<RemoteRuns["get"]>[0], string> = true;
export const getOptions: Same<Parameters<RemoteRuns["get"]>[1], { readonly signal?: AbortSignal } | undefined> = true;
