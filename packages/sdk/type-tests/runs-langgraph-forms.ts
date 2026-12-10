// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run: the LangGraph-form run calls take
// onRunCreated on every start and a signal on cancel, and refuse a cancel reason in the types.
import type { RemoteLangGraphRunPayload, RemoteRuns } from "../src/index.js";

declare const runs: RemoteRuns;

export const payload: RemoteLangGraphRunPayload = { input: 1, onRunCreated: (run) => { const thread: string | null = run.thread_id; void thread; } };
export const asyncPayload: RemoteLangGraphRunPayload = { onRunCreated: async () => { /* awaited */ } };
export const created = runs.create("t1", "assistant", payload);
export const cancelled = runs.cancel("t1", "r1", true, "interrupt", { signal: AbortSignal.abort() });
// @ts-expect-error `reason` is refused by name: this server records no cancel reason
export const reason = runs.cancel("t1", "r1", true, "interrupt", { reason: "stop" });

// The LangGraph-form overload is the one a call with a thread id picks, for every run call that has two forms; the Omega form
// keeps its own answer. Each assignment below fails to compile if an overload resolves to the other form.
import type { RemoteEventStream, RemoteLangGraphRunItem, RemoteLazyRunStream, RemoteRun, RemoteRunDeleted, RemoteRunErrorValue } from "../src/index.js";
import type { JsonObject } from "@omega/core";

declare const typed: RemoteRuns<JsonObject>;

export const lgStream: RemoteLazyRunStream<JsonObject> = typed.stream("t1", "assistant", { input: 1 });
export const lgStreamNoThread: RemoteLazyRunStream<JsonObject> = typed.stream(null, "assistant");
export const lgJoin: Promise<JsonObject | RemoteRunErrorValue> = typed.join("t1", "r1");
export const omegaJoin: Promise<RemoteRun> = typed.join("r1");
export const lgDelete: Promise<RemoteRunDeleted> = typed.delete("t1", "r1");
export const omegaDelete: Promise<RemoteRunDeleted> = typed.delete("r1", { idempotencyKey: "k" });
export const lgCancel = typed.cancel("t1", "r1", true, "rollback");
export const lgList: Promise<RemoteLangGraphRunItem[]> = typed.list("t1", { limit: 5 });
export const lgJoinStream: RemoteLazyRunStream<JsonObject> = typed.joinStream("t1", "r1", AbortSignal.abort());
export const omegaJoinStream: RemoteEventStream<JsonObject> = typed.joinStream("r1");
// @ts-expect-error a run id alone does not pick the LangGraph form of join, which needs the thread id first
export const wrongJoin: Promise<JsonObject | RemoteRunErrorValue> = typed.join("r1");
