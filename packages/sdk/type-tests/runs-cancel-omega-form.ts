// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run: runs.cancel has two forms, and the
// runtime answers the Omega form (a run id, then an action) before LangGraph's (a thread id, then a run id). The overloads
// resolve the same way. RemoteLangGraphRun extends RemoteRun, so the answers are compared exactly, not by assignment.
import type { RemoteLangGraphRun, RemoteRun, RemoteRuns } from "../src/index.js";

declare const runs: RemoteRuns;
type Exactly<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

export const omega: Exactly<ReturnType<typeof omegaCall>, Promise<RemoteRun>> = true;
export const omegaRollback: Exactly<ReturnType<typeof omegaRollbackCall>, Promise<RemoteRun>> = true;
export const omegaDefault: Exactly<ReturnType<typeof omegaDefaultCall>, Promise<RemoteRun>> = true;
export const langGraph: Exactly<ReturnType<typeof langGraphCall>, Promise<RemoteLangGraphRun>> = true;
export const langGraphOptions: Exactly<ReturnType<typeof langGraphOptionsCall>, Promise<RemoteLangGraphRun>> = true;
export const langGraphBare: Exactly<ReturnType<typeof langGraphBareCall>, Promise<RemoteLangGraphRun>> = true;

const omegaCall = () => runs.cancel("r1", "interrupt");
const omegaRollbackCall = () => runs.cancel("r1", "rollback", { wait: true });
const omegaDefaultCall = () => runs.cancel("r1");
const langGraphCall = () => runs.cancel("t1", "r1", true, "interrupt");
const langGraphOptionsCall = () => runs.cancel("t1", "r1", { wait: true });
const langGraphBareCall = () => runs.cancel("t1", "r1");
