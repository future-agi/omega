// The subagents and asks of a conversation's succeeded turns in the conversation list: one trace-tree read. Where omega
// dev serves the trace (the `trace` capability), every listed conversation reads the trace tree of each of its
// succeeded turns and says how many children still run after their turn ("Done · 1 subagent running"), per turn and
// added up over every turn on the conversation's own status line, so an earlier turn's child still counts after a
// later turn ends. The same read tallies the turn's own ask calls (askTally, ask-words.ts; a call a child workflow made
// is left out) and the done look says how they settled ("Turn complete · 2 asks answered (1 collected later)",
// "Turn complete · 1 ask still open (1 answered)"). A turn is read once; only a turn with a child running within its
// follow window is read again every SUBAGENT_FOLLOW_MS, paused in a hidden tab and read again when the tab shows
// (subagent-running.ts). A turn read with an ask left open is read again, once, when another turn of the conversation
// ends (succeeded, failed or stopped) and when the chat sees a running turn collect it (askCollectedLater): that turn
// may have collected the ask, and the earlier turn's tree then reads it collected. While a child runs, a done look takes the running look (the dot, info tone); while a turn's
// tree is not read, its done look reads plain "Done" and gains its counts once read; a row mounted again (the list
// reopened, another conversation opened) paints the last read at once and reads again. Small on purpose: the page
// loads it with the list.

import { useEffect, useRef, useState } from "react";
import { getRunTraceTree, type StudioTraceTree } from "@omega/studio-protocol/client";
import { askSettledWords, askTally } from "../calls/ask-words.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { NODE_STATUS_LOOK, type StatusLook } from "../run/status.js";
import { SUBAGENT_FOLLOW_MS, subagentsRunningAt } from "../subagents/subagent-running.js";

type Connection = ReturnType<typeof useConnection>["connection"];

/** What one turn's tree read gave: its children running, its asks in words (undefined with no ask call), and whether an ask was left open. */
interface TurnRead {
  readonly running: number;
  readonly asks: string | undefined;
  readonly asksOpen: boolean;
}

const NONE: ReadonlyMap<string, TurnRead> = new Map();

/** The last read of each turn, shared by every row and kept across a row's unmount. */
const LAST_READ = new Map<string, TurnRead>();

/** The rows listening for askCollectedLater. */
const COLLECTED_LATER = new Set<(runIds: readonly string[]) => void>();

/**
 * The chat saw a running turn collect an ask of each of `runIds` (earlier turns): every listed row that read one of
 * them with an ask left open reads it again.
 */
export function askCollectedLater(runIds: readonly string[]): void {
  if (runIds.length === 0) return;
  for (const listener of COLLECTED_LATER) listener(runIds);
}

/** How the turn's own ask calls settled: tool nodes a child workflow made (`childRunId`) are not the turn's. */
function turnAsks(tree: StudioTraceTree): Pick<TurnRead, "asks" | "asksOpen"> {
  const calls = (tree.nodes ?? []).flatMap((node) => (node.kind === "tool" && node.childRunId === undefined ? [node.call] : []));
  const tally = askTally(calls);
  return { asks: askSettledWords(tally), asksOpen: tally.open > 0 };
}

/** The connection shared by a row's trace reads and caller controls; absent when a row is rendered on its own. */
export function useThreadRowConnection(): Connection | undefined {
  try { return useConnection().connection; } catch { return undefined; }
}

/**
 * How many children run after each turn (`of`, 0 for a turn not listed) and after all of them (`total`); undefined
 * while a listed turn's tree is not read yet.
 */
export interface TurnsSubagentsRunning {
  readonly of: (runId: string) => number | undefined;
  readonly total: number | undefined;
  /**
   * How a listed turn's own asks settled, in askSettledWords' words ("2 asks answered (1 collected later)");
   * undefined for a turn with no ask call, one whose tree is not read or could not be read, and a turn not listed.
   */
  readonly asksOf: (runId: string | null | undefined) => string | undefined;
}

/**
 * How many children of each turn in `runIds` run after it ended: none when the trace is not served. A turn whose tree
 * cannot be read counts 0 and is not read again. `ended` lists every turn of the conversation that ended (succeeded,
 * failed or stopped; `runIds` when absent): one listed since the last reads has each turn that left an ask open read again.
 */
export function useTurnsSubagentsRunning(connection: Connection | undefined, runIds: readonly string[], ended: readonly string[] = runIds): TurnsSubagentsRunning {
  const read = connection?.info?.capabilities?.includes("trace") === true;
  const key = runIds.join("\n");
  const endedKey = ended.join("\n");
  const [counts, setCounts] = useState(NONE);
  const [tick, setTick] = useState(0);
  // The earlier turns the chat saw a running turn collect from (askCollectedLater), each read again once.
  const [collected, setCollected] = useState<{ readonly runIds: readonly string[] }>();
  // The turns ended when the reads last ran: a turn ended since has an earlier turn's open ask read again.
  const listed = useRef(endedKey);
  const latest = useRef({ runIds, counts });
  latest.current = { runIds, counts };
  useEffect(() => {
    if (!read) return;
    const listener = (ids: readonly string[]) => {
      const { runIds: shown, counts: last } = latest.current;
      const again = ids.filter((id) => shown.includes(id) && (last.get(id) ?? LAST_READ.get(id))?.asksOpen === true);
      if (again.length > 0) setCollected({ runIds: again });
    };
    COLLECTED_LATER.add(listener);
    return () => { COLLECTED_LATER.delete(listener); };
  }, [read]);
  useEffect(() => {
    if (!read) { setCounts(NONE); return; }
    let open = true;
    const set = (id: string, turn: TurnRead) => { LAST_READ.set(id, turn); if (open) setCounts((current) => new Map(current).set(id, turn)); };
    const another = listed.current !== endedKey;
    listed.current = endedKey;
    // A turn read with no child running is not read again, unless it left an ask open and another turn ended since (or
    // the chat saw a running turn collect from it); the others (unread, or a child running) are.
    for (const id of runIds) {
      const last = counts.get(id);
      if (last?.running !== 0 || ((another || collected?.runIds.includes(id) === true) && last.asksOpen)) {
        connection!.call((api) => getRunTraceTree(api, id)).then(
          (tree) => set(id, { running: subagentsRunningAt(tree.subagents ?? [], new Date().getTime()), ...turnAsks(tree) }),
          () => set(id, { running: 0, asks: undefined, asksOpen: false }));
      }
    }
    return () => { open = false; };
    // runIds by their `key`; `counts` as this render has them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, key, endedKey, read, tick, collected]);
  const readOf = (runId: string) => (read && runIds.includes(runId) ? counts.get(runId) ?? LAST_READ.get(runId) : undefined);
  const of = (runId: string) => (read && runIds.includes(runId) ? readOf(runId)?.running : 0);
  const asksOf = (runId: string | null | undefined) => (runId == null ? undefined : readOf(runId)?.asks);
  let total: number | undefined = 0;
  let known = 0;
  for (const id of runIds) {
    const count = of(id);
    if (count === undefined) total = undefined;
    else { known += count; if (total !== undefined) total += count; }
  }
  const following = read && known > 0;
  useEffect(() => {
    if (!following) return;
    const again = () => { if (!document.hidden) setTick((count) => count + 1); };
    const timer = window.setTimeout(again, SUBAGENT_FOLLOW_MS);
    document.addEventListener("visibilitychange", again);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", again); };
  }, [following, tick]);
  return { of, total, asksOf };
}

export const TURN_COMPLETE = "Turn complete";

/** A done look whose word also says how the turn's asks settled ("Turn complete · 1 ask answered"); other looks are not changed. */
export function withAskWords(look: StatusLook, asks: string | undefined): StatusLook {
  return look.icon === "check" && asks !== undefined && asks !== "" ? { ...look, word: `${TURN_COMPLETE} · ${asks}` } : look;
}

/**
 * A status look whose word also says how many subagents run ("Done · 1 subagent running"); a done look takes the
 * running dot and info tone while one runs, so the row does not show the done check before its children end. While
 * the count is not read (`running` undefined) the look reads as it is ("Done").
 */
export function subagentsRunningLook(look: StatusLook, running: number | undefined): StatusLook {
  if (running === undefined) return look;
  return running > 0
    ? { ...(look.icon === "check" ? NODE_STATUS_LOOK.running : look), word: `${look.word} · ${running} ${running === 1 ? "subagent" : "subagents"} running` }
    : look;
}
