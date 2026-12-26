// The helpers (subagent sessions) of a run that go on after its turn: one concern. Core keeps the ones that run in its process
// (core subagents.ts), and the project's code runs in the worker process, with a core of its own. Here they get the id of
// the Studio run they were started in, and are ended when that run's chat or the run itself is deleted, and when the deployment is
// stopped together with its running work. Of several servers on one store only the one that runs a helper can end it, so each
// server also looks now and then whether the runs of its helpers are still there.
import { AsyncLocalStorage } from "node:async_hooks";
import type { StudioServerState } from "../routes/route.js";
import { runRow } from "../runs/run-row.js";

/** The run helpers are started in, its id filled in when it gets one, and the server that runs it when that is in this process. */
export interface StudioHelperOwner {
  runId?: string | undefined;
  readonly server?: string | undefined;
}

/** The runs whose helpers to end, or all of them. */
export type StudioHelperChoice = readonly string[] | "all";

/** Core holds the same shape (packages/core/src/subagents.ts): change both, and the key. */
interface RunningSessions {
  readonly owner: AsyncLocalStorage<StudioHelperOwner>;
  readonly sessions: Map<
    string,
    {
      readonly owner: StudioHelperOwner | undefined;
      readonly end: (reason: string) => Promise<void>;
    }
  >;
}

const RUNNING = Symbol.for("omega.runningSubagentSessions.v1");

function running(): RunningSessions {
  const holder = globalThis as unknown as Record<symbol, RunningSessions | undefined>;
  return (holder[RUNNING] ??= { owner: new AsyncLocalStorage(), sessions: new Map() });
}

/** Runs an attempt; the helpers it starts belong to `owner`'s run. */
export function withHelperOwner<T>(owner: StudioHelperOwner, attempt: () => T): T {
  return running().owner.run(owner, attempt);
}

/** The run of the attempt that is being handed to the worker, when it had an id before. */
export function currentHelperRun(): string | undefined {
  return running().owner.getStore()?.runId;
}

/** The longest a delete or a stop waits until the helpers it ends are gone. */
const END_WITHIN_MS = 5_000;
const WHY = "Its chat was deleted, or the deployment was stopped.";

/**
 * Ends the chosen helpers that run in this process, and answers the runs that still have one. Those of no Studio run are left alone,
 * and with `servers` those of any other server.
 */
export async function helpersHere(
  end: StudioHelperChoice = [],
  servers?: ReadonlySet<string>,
): Promise<string[]> {
  const { sessions } = running();
  const ours = () =>
    [...sessions.values()].filter(
      ({ owner }) =>
        owner !== undefined && (servers === undefined || servers.has(owner.server ?? "")),
    );
  const chosen = ours().filter(
    ({ owner }) => end === "all" || (owner!.runId !== undefined && end.includes(owner!.runId)),
  );
  if (chosen.length > 0)
    await atMost(Promise.allSettled(chosen.map((one) => one.end(WHY))), END_WITHIN_MS);
  return [
    ...new Set(ours().flatMap(({ owner }) => (owner!.runId === undefined ? [] : [owner!.runId]))),
  ];
}

type HelperCall = (end: StudioHelperChoice) => Promise<readonly string[]>;
/** How to ask each worker host for the helpers its worker runs. */
const workers = new WeakMap<object, HelperCall>();
export function noteHelperWorker(host: object, call: HelperCall): void {
  workers.set(host, call);
}

/** `helpersHere` for this server: in its process, which can run another one's too, and in its worker. */
async function helpersOf(
  state: StudioServerState,
  end: StudioHelperChoice = [],
): Promise<string[]> {
  const worker = state.dev === undefined ? undefined : workers.get(state.dev);
  const there =
    worker === undefined
      ? undefined
      : atMost(
          worker(end).catch(() => []),
          END_WITHIN_MS + 1_000,
        );
  const servers = new Set([...state.executions.values()].map(({ server }) => server));
  return [...new Set([...(await helpersHere(end, servers)), ...((await there) ?? [])])];
}

/** Ends the helpers of these runs, which are deleted. */
export async function endHelpersOfRuns(
  state: StudioServerState,
  runIds: readonly string[],
): Promise<void> {
  if (runIds.length > 0) await helpersOf(state, runIds);
}

/** Ends every helper, for a stop that cancels running work; answers how many runs still have one. */
export async function endAllHelpers(state: StudioServerState): Promise<number> {
  return (await helpersOf(state, "all")).length;
}

/** How often a server looks whether the runs of its helpers are still there. */
export const HELPER_LOOK_MS = 5_000;

/** Ends the helpers whose run another server on the same store deleted, and all of them while another one stopped the deployment. */
export async function endHelpersOfGoneRuns(state: StudioServerState): Promise<void> {
  const runIds = await helpersOf(state);
  if (runIds.length === 0) return;
  if ((await state.controls.deploymentStop.readState()).stopped?.cancelInFlight === true) {
    await endAllHelpers(state);
    return;
  }
  const { runStore, runStoreExternal, threads } = state.devStore,
    chats = chatsOf.get(state) ?? new Map<string, string>(),
    gone: string[] = [];
  chatsOf.set(state, chats);
  for (const id of chats.keys()) if (!runIds.includes(id)) chats.delete(id);
  for (const id of runIds) {
    // Runs in a store of the project's own stay when their chat is deleted: there the run has lost its chat.
    const chat = runStoreExternal ? undefined : threads.linkOf(id)?.threadId;
    if (typeof chat === "string") chats.set(id, chat);
    const lost =
      typeof chat !== "string" && chats.has(id) && threads.get(chats.get(id)!) === undefined;
    if (
      !state.reads.registry.active.has(id) &&
      (lost || (await runRow(runStore.index, id)) === undefined)
    )
      gone.push(id);
  }
  await endHelpersOfRuns(state, gone);
}

/** The chat of each run with a helper, as a look found it. */
const chatsOf = new WeakMap<StudioServerState, Map<string, string>>();

/** What `work` resolves with, or undefined when it takes longer. */
async function atMost<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
