// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run: each line fails the typecheck
// when the run and stream callbacks drift from LangGraph's names and shapes.
import type { RemoteRunOptions, RemoteRunStreamOptions, RemoteStreamOptions } from "../src/index.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Created = Parameters<NonNullable<RemoteRunOptions["onRunCreated"]>>[0];
type Connected = Parameters<NonNullable<RemoteStreamOptions["onConnected"]>>[0];
type Reconnect = Parameters<NonNullable<RemoteStreamOptions["onReconnect"]>>[0];

export const created: Same<Created, { run_id: string; thread_id?: string }> = true;
export const connectedKind: Same<Connected["kind"], "initial" | "reconnected"> = true;
export const connectedAttempt: Same<Connected["attempt"], number> = true;
export const reconnectFields: Same<keyof Reconnect, "attempt" | "cause" | "delayMs" | "lastEventId"> = true;
export const namespaces: RemoteRunStreamOptions = { streamNamespaces: ["", "research|deep"] };
export const asyncConnected: RemoteStreamOptions = { onConnected: async () => { /* awaited before the connection is read */ } };
