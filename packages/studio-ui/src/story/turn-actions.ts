// What a turn's ⋯ menu offers beyond copying and reading levels (STUDIO-10X §6.4 item 7; ruling 2026-10-21 on P14):
// one concern, pure. The workspace's own controls that do not belong on the page at rest (calm rule 14) live here, on
// every answer: the run record, an export of the turn, the run settings for the next turn, the agent's settings, its
// tests, and the conversations list. Each is offered only where it works (rule 5); the menu groups them after the
// turn's own items.

import type { StudioCheckpoint } from "@omega/studio-protocol/client";

/** One menu item the workspace gives every turn: `select` gets the turn's run. */
export interface TurnAction {
  readonly id: string;
  readonly label: string;
  /** What it does beyond what its label says, read under the label. */
  readonly note?: string;
  /** The key that does the same, shown beside the label. */
  readonly key?: string;
  /** "turn": about this turn (beside Copy); "agent": about the agent and the next turn (after a divider). */
  readonly group: "turn" | "agent";
  /** What it does; words it resolves to are said beside the menu (a failure, in words). */
  readonly select: (runId: string) => void | Promise<string | void>;
  /** An action about the shown run need not apply to every turn in the conversation. */
  readonly available?: (runId: string) => boolean;
  /** Read-only actions may opt in while the turn executes; mutating actions stay hidden. */
  readonly whileRunning?: true;
  /** Nothing of it is there yet: the ⋯ offers it, the page at rest does not. */
  readonly menuOnly?: true;
  /** What the turn's own run must be for the action to apply (its status and record), checked on that turn's ⋯. */
  readonly availableFor?: (record: TurnRunRecord | undefined) => boolean;
  /** Words that say why the action cannot be used on this turn now (undefined: it can); the item then shows, disabled, with them. */
  readonly blocked?: (record: TurnRunRecord | undefined) => string | undefined;
  /** `blocked`'s answer for the turn this copy of the action is for. */
  readonly reason?: string;
}

/** What a turn's own run record offers an action's `availableFor` (useConversation's ConversationRunRecord fits). */
export interface TurnRunRecord {
  readonly runId: string;
  readonly status: string;
  readonly view: { readonly checkpoints: readonly StudioCheckpoint[] } | undefined;
}

/** A turn's actions with each `availableFor` applied to that turn's own run record. */
export function turnActionsFor(actions: readonly TurnAction[], record: TurnRunRecord | undefined): TurnAction[] {
  return actions.map(withReason(record)).map((action) => {
    const own = Object.hasOwn(action, "availableFor") ? action.availableFor : undefined;
    if (own === undefined) return action;
    const before = Object.hasOwn(action, "available") ? action.available : undefined;
    return { ...action, available: (runId: string) => (before === undefined || before(runId)) && own(record) };
  });
}

/** An action with `blocked` asked of this turn's record: its words ride on the copy as `reason`. */
function withReason(record: TurnRunRecord | undefined): (action: TurnAction) => TurnAction {
  return (action) => {
    const ask = Object.hasOwn(action, "blocked") ? action.blocked : undefined;
    const reason = ask?.(record);
    return reason === undefined ? action : { ...action, reason };
  };
}

/** The running menu has only explicit opt-ins applicable to this turn (no copy/export/settings defaults). */
export function runningTurnActions(actions: readonly TurnAction[] | undefined, runId: string, record?: TurnRunRecord): TurnAction[] {
  return (actions ?? []).filter((action) => Object.hasOwn(action, "whileRunning") && action.whileRunning === true
    && (!Object.hasOwn(action, "available") || action.available?.(runId) !== false)).map(withReason(record));
}

/** A file name for a turn's export: `support-turn-2.json` (agent words, never an id). */
export function exportName(agent: string, turn: number): string {
  const slug = agent.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "turn";
  return `${slug}-turn-${turn}.json`;
}

/** The export's text: the turn's record as the server keeps it, pretty-printed (the run record's raw form). */
export function exportText(view: unknown): string {
  return `${JSON.stringify(view, null, 2)}\n`;
}

/** Offers the export to the browser as a download; false when there is nothing to export. */
export function downloadTurn(name: string, view: unknown): boolean {
  if (view === undefined) return false;
  downloadText(name, exportText(view));
  return true;
}

/** Hands `text`, which is JSON, to the browser as a file named `name`. */
export function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
