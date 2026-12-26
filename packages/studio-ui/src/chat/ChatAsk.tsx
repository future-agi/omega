// A tool call that waits for a person, decided in Chat (UX audit chat-1): one concern. While an ordinary agent's reply
// waits on a tool approval, the run reads as running and the composer offers only Stop, so Chat shows that reply's ask
// as the decision card the story uses (interrupts/DecisionCard.tsx), above the composer. The reply is the URL's run
// (the one a waiting-list row links to, or the one this page sent), else the reply the transcript ends at (the chat
// view's leaf; the thread's active run may be another branch's); another run's ask is never offered in its place. One
// ask at a time, oldest first; one decided here is not offered again while the change stream still lists it (as
// DecisionPanel does). A spawn's ask (subagents/subagent-chip.tsx SubagentSpawnAsk) reads the run's trace while it
// waits: once the trace records that ask's own wait as rejected or withdrawn, the card folds to that state instead of
// staying pending until the change stream catches up. Once a person rejects a spawn's ask and it is decided,
// the reply keeps a decided card, "You rejected <tool>" (`decidedSpawnAsk`, `ChatSpawnDecided`), instead of the card
// vanishing.

import type { ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { DecisionCard } from "../interrupts/DecisionCard.js";
import { isDecline } from "../interrupts/decline.js";
import { askedNow } from "../interrupts/kept-drafts.js";
import { SubagentSpawnAsk, SubagentSpawnDecided } from "../subagents/subagent-chip-loader.js";
import { SUBAGENT_SPAWN_TOOLS } from "../subagents/spawn-tools.js";

/**
 * The decision that waits for a person on the run shown of this thread (`runId`, the URL's, else `leaf`, the reply the
 * chat view ends at), or undefined: the one the address names (`wanted`, a row of the waiting list), else the first.
 */
export function pendingAsk(decisions: readonly StudioInterrupt[], known: Readonly<Record<string, StudioInterrupt>>,
  threadId: string | undefined, runId: string | undefined, leaf: string | null | undefined, wanted?: string | undefined): StudioInterrupt | undefined {
  const run = runId ?? leaf ?? undefined;
  if (threadId === undefined || run === undefined) return undefined;
  const open = decisions.filter((item) => item.threadId === threadId && item.runId === run && known[item.id]?.status !== "resolved");
  const now = askedNow(wanted, open);
  return open.find((item) => item.id === now) ?? open[0];
}

export function ChatAsk({ ask, agent }: { readonly ask: StudioInterrupt; readonly agent: string }): ReactElement {
  const tool = ask.kind === "tool" && ask.tool != null ? ask.tool : undefined;
  const card = (
    <div className="chat-decision">
      <DecisionCard key={ask.id} interrupt={ask} asker={agent} view={undefined} title={() => agent}
        onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false} />
    </div>
  );
  return tool !== undefined && SUBAGENT_SPAWN_TOOLS.has(tool.toolName)
    ? <SubagentSpawnAsk runId={ask.runId} interruptId={ask.id} toolName={tool.toolName} callId={tool.callId} card={card} />
    : card;
}


/**
 * The latest spawn ask of the run shown of this thread, once it is decided (the change stream's resolved interrupt),
 * when a person rejected it; undefined when the latest was approved (a later approval replaces the card) or none is decided.
 */
export function decidedSpawnAsk(known: Readonly<Record<string, StudioInterrupt>>, threadId: string | undefined, runId: string | null | undefined):
  StudioInterrupt | undefined {
  if (threadId === undefined || runId == null) return undefined;
  const at = (item: StudioInterrupt) => item.resolution?.resolvedAt ?? item.updatedAt;
  let latest: StudioInterrupt | undefined;
  for (const item of Object.values(known)) {
    if (item.threadId !== threadId || item.runId !== runId || item.status !== "resolved" || item.resolution == null) continue;
    if (item.kind !== "tool" || item.tool == null || !SUBAGENT_SPAWN_TOOLS.has(item.tool.toolName)) continue;
    if (latest === undefined || at(item) > at(latest)) latest = item;
  }
  return isDecline(latest?.resolution?.decision) ? latest : undefined;
}

/** A rejected spawn's decided card: "You rejected <tool>", over "<tool> not started: <reason>". */
export function ChatSpawnDecided({ ask }: { readonly ask: StudioInterrupt }): ReactElement {
  return <SubagentSpawnDecided toolName={ask.tool?.toolName ?? ask.label ?? "the spawn tool"} rejected reason={ask.resolution?.reason ?? ask.resolution?.response ?? null} />;
}
