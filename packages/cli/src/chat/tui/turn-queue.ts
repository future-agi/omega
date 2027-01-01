/**
 * W1-03 — ONE turn queue for the TUI. Inputs submitted while a turn is in flight (typed tasks,
 * corrections, scheduled prompts) wait here, in the SAME snapshot shape as the line-mode
 * active-turn queue (src/chat/active-turn-command-queue.ts) — so the backend /queue command
 * (queue-surface.ts) lists, removes, edits, and clears the REAL items the TUI will run, with
 * real ids. Never a second queue shape.
 *
 * Pure state + subscribers (no Ink, no io):
 *  - the App renders `snapshot().items` and drains ONE item per turn completion via `shiftNext()`
 *    (arrival order preserved; a failed turn still settles busy:false, so later items stay
 *    isolated from an earlier error);
 *  - `popLast()` releases the NEWEST item for alt+↑ pop-to-edit;
 *  - the live controller wires `snapshot`/`remove`/`edit`/`clear` into the slash composition so
 *    /queue reads and mutates this same instance.
 */

import { withShortKeys } from "../typed-keys.js";
import { beginsWithFile } from "../begins-with-file.js"; import { cells } from "./step-words.js";
import {
  emptyChatActiveTurnQueueSnapshot,
  type ChatActiveTurnQueueItem,
  type ChatActiveTurnQueueMutationReceipt,
  type ChatActiveTurnQueueSnapshot
} from "../active-turn-command-queue.js";

/** What `shiftNext` drains: the text that RUNS plus the short line the transcript echoes (W1-13). */
export interface TuiTurnQueueDrainedItem {
  /** The full text submitted to the model (expanded paste payloads included). */
  readonly payload: string;
  /** The short line the drain echoes into the transcript (the collapsed `[N pasted lines]` form). */
  readonly display: string;
  /** False when the user input was already echoed when it first arrived (for example, a late steer). */
  readonly echoOnDrain?: false;
  /** Correlates an immediately echoed user row in the transcript. */
  readonly echoId?: string;
  /** Set for a command that waited for the session to start; absent for a message to the model. */
  readonly run?: TuiTurnQueueCommand;
}

/** What a queued command is: a `/command` line, or a `!command` for the shell. */
export type TuiTurnQueueCommand = "slash" | "shell";

export interface TuiTurnQueueAddOptions {
  readonly echoOnDrain?: boolean;
  /** The scheduled task whose fire this item is, so cancelling the task can take it back out. */
  readonly scheduledTaskId?: string;
  readonly echoId?: string;
  /** Queue a command, not a message. The text keeps its leading `/` or `!`. */
  readonly run?: TuiTurnQueueCommand;
  /**
   * Run before everything that waits, after other items added this way: a command that restricts or
   * stops. The queue limits do not refuse it.
   */
  readonly first?: boolean;
  /**
   * A permission command sent while the session starts. It covers what comes after it, so `takeWaiting`
   * with `keepFirst` and `clearWaiting` leave it in place. The queue limits do not refuse it.
   */
  readonly choice?: boolean;
}

export const TUI_TURN_QUEUE_MAX_ITEMS = 100;
export const TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

export type TuiTurnQueueLimitReason = "item-limit" | "byte-limit";

export interface TuiTurnQueueAddAccepted {
  readonly accepted: true;
  readonly item: ChatActiveTurnQueueItem;
}

export interface TuiTurnQueueAddRejected {
  readonly accepted: false;
  readonly reason: TuiTurnQueueLimitReason;
  readonly payloadBytes: number;
}

export type TuiTurnQueueAddResult = TuiTurnQueueAddAccepted | TuiTurnQueueAddRejected;

export const TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL = "omega-tui-turn-queue/v1" as const;

export interface TuiTurnQueuePersistedItem {
  readonly id: number;
  readonly input: string;
  readonly display?: string;
  readonly echoOnDrain?: false;
  readonly echoId?: string;
}

export interface TuiTurnQueuePersistedState {
  readonly protocol: typeof TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL;
  readonly items: readonly TuiTurnQueuePersistedItem[];
}

/** A message that waits, as it is shown: in one line, a pasted text as one word. */
export interface WaitingLine {
  readonly line: string;
  /** From an earlier time: it goes out only when the person sends it. */
  readonly isHeld: boolean;
}

export interface TuiTurnQueue {
  /** Everything that waits, the oldest first. */
  readonly lines: () => readonly WaitingLine[];
  /**
   * Queue a line submitted while a turn is in flight. `display` is the short transcript-echo form
   * (paste tokens kept collapsed) — it defaults to the payload itself, so callers without a collapsed
   * form pass just the text. The result is explicit so callers cannot silently drop a rejected turn.
   */
  readonly add: (text: string, display?: string, options?: TuiTurnQueueAddOptions) => TuiTurnQueueAddResult;
  /**
   * Dequeue the OLDEST item that is not held for the next turn (drain order preserved). Items
   * restored from an earlier session are held until /queue edit or /queue move releases them.
   */
  readonly shiftNext: () => TuiTurnQueueDrainedItem | undefined;
  /**
   * Remove + return the NEWEST item's text (alt+↑ pop-to-edit). Undefined when empty. With
   * `messagesOnly`, queued commands are passed over: a command cannot steer a running turn.
   */
  readonly popLast: (options?: { readonly messagesOnly?: boolean }) => string | undefined;
  /** Remove + return the NEWEST item with its queue id, display, and `echoId` (for Ctrl+S promote / pop-to-edit). */
  readonly popLastRecord?: (options?: { readonly messagesOnly?: boolean }) => { readonly id: number; readonly input: string; readonly display: string; readonly echoId?: string } | undefined;
  /** Correlated transcript echo id for a queued item, if it was echoed immediately on submit. */
  readonly echoIdOf?: (id: number) => string | undefined;
  /** True when `id` left the queue via `shiftNext()` (drained to run) rather than remove/pop/clear. */
  readonly isDrained?: (id: number) => boolean;
  /** True when `id` was discarded via `remove()` or `clear()` (not popped back into the composer). */
  readonly isRemoved?: (id: number) => boolean;
  /**
   * Remove + return everything that waits to run, oldest first. Items held from an earlier session
   * stay: they were not sent in this one. `keepFirst` leaves the items added with `first` or `choice`
   * in place; `commandsOnly` leaves the messages; `before` leaves that item and all after it.
   */
  readonly takeWaiting: (options?: { readonly keepFirst?: boolean; readonly commandsOnly?: boolean; readonly before?: number }) => readonly TuiTurnQueueWaitingItem[];
  /**
   * `/queue clear` while the session starts: remove + return all items except those added with `first`
   * or `choice`.
   * A saved queue that was not opened yet is dropped too, when its session opens.
   */
  readonly clearWaiting: () => readonly TuiTurnQueueWaitingItem[];
  /** The items that run in their turn: neither held from an earlier session nor added with `first`. */
  readonly waiting: () => readonly ChatActiveTurnQueueItem[];
  /** True for an item added with `choice`. */
  readonly isChoice: (id: number) => boolean;
  /** True once for a command line that `shiftNext` just gave out: it was sent earlier, not now. */
  readonly claimDrained: (line: string) => boolean;
  /** What kind of command an item is; undefined for a message. */
  readonly commandOf: (id: number) => TuiTurnQueueCommand | undefined;
  readonly size: () => number;
  /** The line-mode active-turn queue snapshot shape — exactly what /queue renders. */
  readonly snapshot: () => ChatActiveTurnQueueSnapshot;
  readonly remove: (id: number) => ChatActiveTurnQueueMutationReceipt;
  readonly edit: (id: number, text: string) => ChatActiveTurnQueueMutationReceipt;
  /** Move an item to a one-based queue position without changing its id or payload. */
  readonly move: (id: number, position: number) => ChatActiveTurnQueueMutationReceipt;
  readonly clear: () => ChatActiveTurnQueueMutationReceipt;
  /**
   * Coalesce a fire of scheduled task `taskId` into a queued item with the same prompt. A scheduled
   * item records the task, so cancelling one of several tasks sharing it keeps the item for the rest.
   * Returns false when no item has this prompt (the caller queues it with `add`).
   */
  readonly mergeScheduled: (prompt: string, taskId: string) => boolean;
  /**
   * Detach scheduled task `taskId` from the queue; an item no other live task still holds is removed.
   * Returns the removed items.
   */
  readonly removeScheduled: (taskId: string) => readonly ChatActiveTurnQueueItem[];
  /**
   * Return only the durable queue state; payloads are local prompts, never model output. Commands are
   * left out: one can carry a key, and one from an earlier start is not wanted later. With `heldOnly`,
   * only the items held from an earlier session.
   */
  readonly persistedState: (options?: { readonly heldOnly?: boolean }) => TuiTurnQueuePersistedState;
  /**
   * Replace the queue from a validated session record. Invalid or oversized state is ignored.
   * Restored items are held: they never drain on their own until /queue edit or /queue move.
   * With `keepWaiting`, what was sent in THIS session and still waits stays, after the restored
   * items: a session that opens late must not throw away what was sent while it opened.
   */
  readonly restore: (value: unknown, options?: { readonly keepWaiting?: boolean }) => number;
  /** Mirror the App's busy flag so snapshot.activeTurn/status stay honest for /queue. */
  readonly noteTurnActive: (active: boolean) => void;
  /** Subscribe to item changes (add/drain/pop/remove/edit/clear); returns unsubscribe. */
  readonly onChanged: (listener: (snapshot: ChatActiveTurnQueueSnapshot) => void) => () => void;
}

/** Text taken out of the queue before it ran. */
export interface TuiTurnQueueWaitingItem {
  readonly input: string;
  readonly echoId?: string;
  readonly run?: TuiTurnQueueCommand;
}

export function createTuiTurnQueue(): TuiTurnQueue {
  const items: ChatActiveTurnQueueItem[] = [];
  // W1-13 — the short transcript-echo form per item id (paste tokens kept collapsed). Kept beside
  // the items so the /queue snapshot shape stays byte-identical to the line-mode contract.
  const displays = new Map<number, string>();
  const suppressDrainEcho = new Set<number>();
  // Every scheduled task whose fire an item stands for (several when fires of one prompt coalesced).
  const scheduledTasksOf = new Map<number, Set<string>>();
  const echoIds = new Map<number, string>();
  const drainedIds = new Set<number>();
  const removedIds = new Set<number>();
  const rememberExit = (set: Set<number>, id: number): void => {
    set.add(id);
    if (set.size > 128) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  };
  // Restored prompts from an earlier session wait for the operator instead of draining on the
  // next settle; an explicit /queue edit or /queue move releases one.
  const held = new Set<number>();
  const commands = new Map<number, TuiTurnQueueCommand>();
  const firsts = new Set<number>();
  const choices = new Set<number>();
  let drained: string | undefined;
  let opened = false;
  let dropSaved = false;
  const listeners = new Set<(snapshot: ChatActiveTurnQueueSnapshot) => void>();
  let queuedPayloadBytes = 0;
  let nextId = 1;
  let turnActive = false;

  /** Drop everything kept beside an item that left the queue. */
  const forget = (id: number): void => {
    displays.delete(id);
    suppressDrainEcho.delete(id);
    echoIds.delete(id);
    held.delete(id);
    commands.delete(id);
    firsts.delete(id);
    choices.delete(id);
    scheduledTasksOf.delete(id);
  };

  const take = (wanted: (item: ChatActiveTurnQueueItem) => boolean): readonly TuiTurnQueueWaitingItem[] => {
    const taken = items.filter(wanted);
    if (taken.length === 0) {
      return [];
    }
    const out = taken.map((item): TuiTurnQueueWaitingItem => {
      const run = commands.get(item.id);
      const echoId = echoIds.get(item.id);
      return { input: item.input, ...(echoId === undefined ? {} : { echoId }), ...(run === undefined ? {} : { run }) };
    });
    items.splice(0, items.length, ...items.filter((item) => !taken.includes(item)));
    for (const item of taken) {
      queuedPayloadBytes -= utf8ByteLength(item.input);
      forget(item.id);
    }
    notify();
    return out;
  };

  const snapshot = (): ChatActiveTurnQueueSnapshot => ({
    // Reuse the line-mode base (protocol, policy, inspect, safety) so the two surfaces can never drift.
    ...emptyChatActiveTurnQueueSnapshot(),
    status: turnActive ? "active" : "idle",
    activeTurn: turnActive,
    totals: {
      queued: items.length,
      afterTurnCommands: 0, // TUI slash commands dispatch immediately — only next-turn inputs queue here
      nextTurnInputs: items.length,
      loopCommands: 0
    },
    items: [...items]
  });

  const notify = (): void => {
    const snap = snapshot();
    for (const listener of [...listeners]) {
      listener(snap);
    }
  };

  const receipt = (input: {
    readonly action: ChatActiveTurnQueueMutationReceipt["action"];
    readonly status: ChatActiveTurnQueueMutationReceipt["status"];
    readonly requestedId?: number;
    readonly removed: readonly ChatActiveTurnQueueItem[];
    readonly edited?: readonly ChatActiveTurnQueueItem[];
    readonly before: ChatActiveTurnQueueSnapshot["totals"];
  }): ChatActiveTurnQueueMutationReceipt => {
    const after = snapshot();
    return {
      protocol: "omega-chat-active-turn-queue-mutation/v0",
      action: input.action,
      status: input.status,
      ...(input.requestedId !== undefined ? { requestedId: input.requestedId } : {}),
      removed: input.removed,
      ...(input.edited !== undefined ? { edited: input.edited } : {}),
      blocked: [], // TUI items live in this store (no readline buffer) — mutations are never blocked
      totals: { before: input.before, after: after.totals },
      inspect: after.inspect,
      safety: after.safety
    };
  };

  return {
    lines() {
      return items.map((item) => ({
        line: withShortKeys((displays.get(item.id) ?? item.input).slice(0, 4_096)),
        isHeld: held.has(item.id),
      }));
    },
    add(text, display, options) {
      const item = buildTuiQueueItem(nextId, text);
      const payloadBytes = utf8ByteLength(item.input);
      const reason = options?.first === true || options?.choice === true ? undefined : queueLimitReason(items.length + 1, queuedPayloadBytes + payloadBytes);
      if (reason !== undefined) {
        return { accepted: false, reason, payloadBytes };
      }
      nextId += 1;
      if (options?.first === true) {
        const next = items.findIndex((waiting) => !held.has(waiting.id) && !firsts.has(waiting.id));
        items.splice(next < 0 ? items.length : next, 0, item);
        firsts.add(item.id);
      } else {
        items.push(item);
      }
      queuedPayloadBytes += payloadBytes;
      const displayLine = display?.trim();
      if (displayLine !== undefined && displayLine.length > 0 && displayLine !== item.input) {
        displays.set(item.id, displayLine);
      }
      if (options?.echoOnDrain === false) {
        suppressDrainEcho.add(item.id);
      }
      if (options?.scheduledTaskId !== undefined) {
        scheduledTasksOf.set(item.id, new Set([options.scheduledTaskId]));
      }
      if (options?.echoId !== undefined && options.echoId.length > 0) {
        echoIds.set(item.id, options.echoId);
      }
      if (options?.run !== undefined) {
        commands.set(item.id, options.run);
      }
      if (options?.choice === true) {
        choices.add(item.id);
      }
      notify();
      return { accepted: true, item };
    },
    shiftNext() {
      const index = items.findIndex((candidate) => !held.has(candidate.id));
      if (index < 0) {
        return undefined;
      }
      const [item] = items.splice(index, 1) as [ChatActiveTurnQueueItem];
      queuedPayloadBytes -= utf8ByteLength(item.input);
      const display = displays.get(item.id) ?? item.input;
      const echoed = suppressDrainEcho.has(item.id);
      const echoId = echoIds.get(item.id);
      const run = commands.get(item.id);
      drained = run === "slash" ? item.input : undefined;
      rememberExit(drainedIds, item.id);
      forget(item.id);
      notify();
      return {
        payload: item.input,
        display,
        ...(echoed ? { echoOnDrain: false as const } : {}),
        ...(echoId === undefined ? {} : { echoId }),
        ...(run === undefined ? {} : { run })
      };
    },
    popLast(options) {
      const newest = options?.messagesOnly === true ? items.filter((item) => !commands.has(item.id)).at(-1) : items.at(-1);
      if (newest === undefined) {
        return undefined;
      }
      const [item] = items.splice(items.indexOf(newest), 1) as [ChatActiveTurnQueueItem];
      queuedPayloadBytes -= utf8ByteLength(item.input);
      forget(item.id);
      notify();
      return item.input;
    },
    popLastRecord(options) {
      const newest = options?.messagesOnly === true ? items.filter((item) => !commands.has(item.id)).at(-1) : items.at(-1);
      if (newest === undefined) {
        return undefined;
      }
      const [item] = items.splice(items.indexOf(newest), 1) as [ChatActiveTurnQueueItem];
      const display = displays.get(item.id) ?? item.input;
      const echoId = echoIds.get(item.id);
      queuedPayloadBytes -= utf8ByteLength(item.input);
      forget(item.id);
      notify();
      return { id: item.id, input: item.input, display, ...(echoId === undefined ? {} : { echoId }) };
    },
    echoIdOf(id) {
      return echoIds.get(id);
    },
    isDrained(id) {
      return drainedIds.has(id);
    },
    isRemoved(id) {
      return removedIds.has(id);
    },
    takeWaiting(options) {
      const end = items.findIndex((item) => item.id === options?.before);
      const inReach = end < 0 ? items : items.slice(0, end);
      return take((item) =>
        inReach.includes(item) &&
        !held.has(item.id) &&
        !(options?.keepFirst === true && (firsts.has(item.id) || choices.has(item.id))) &&
        !(options?.commandsOnly === true && !commands.has(item.id)));
    },
    clearWaiting() {
      dropSaved = !opened;
      return take((item) => !firsts.has(item.id) && !choices.has(item.id));
    },
    waiting() {
      return items.filter((item) => !held.has(item.id) && !firsts.has(item.id));
    },
    isChoice(id) {
      return choices.has(id);
    },
    claimDrained(line) {
      const claimed = drained === line;
      drained = undefined;
      return claimed;
    },
    commandOf(id) {
      return commands.get(id);
    },
    size() {
      return items.length;
    },
    snapshot,
    remove(id) {
      const before = snapshot().totals;
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) {
        return receipt({ action: "remove", status: "not-found", requestedId: id, removed: [], before });
      }
      const removed = items.splice(index, 1);
      queuedPayloadBytes -= utf8ByteLength(removed[0]?.input ?? "");
      rememberExit(removedIds, id);
      forget(id);
      const out = receipt({ action: "remove", status: "removed", requestedId: id, removed, before });
      notify();
      return out;
    },
    edit(id, text) {
      const before = snapshot().totals;
      const nextText = text.trim();
      if (nextText.length === 0) {
        return receipt({ action: "edit", status: "empty", requestedId: id, removed: [], before });
      }
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) {
        return receipt({ action: "edit", status: "not-found", requestedId: id, removed: [], before });
      }
      const current = items[index] as ChatActiveTurnQueueItem;
      const currentBytes = utf8ByteLength(current.input);
      const nextBytes = utf8ByteLength(nextText);
      const reason = queueLimitReason(items.length, queuedPayloadBytes - currentBytes + nextBytes);
      if (reason !== undefined) {
        return receipt({ action: "edit", status: "limit", requestedId: id, removed: [], before });
      }
      // Mirror the line-mode edit: input + preview are rewritten in place; id/kind stay stable.
      // An explicit edit replaces the whole text, so any collapsed-paste echo form is stale — drop it.
      const edited: ChatActiveTurnQueueItem = { ...current, input: nextText, preview: previewQueueInput(nextText) };
      items[index] = edited;
      queuedPayloadBytes += nextBytes - currentBytes;
      // A command stays a command only while it still reads as one.
      const command = nextText.startsWith(commands.get(id) === "shell" ? "!" : "/") ? commands.get(id) : undefined;
      const preservedEchoId = echoIds.get(id);
      const preservedNoEcho = suppressDrainEcho.has(id);
      forget(id);
      if (preservedEchoId !== undefined) {
        echoIds.set(id, preservedEchoId);
      }
      if (preservedNoEcho) {
        suppressDrainEcho.add(id);
      }
      if (command !== undefined) {
        commands.set(id, command);
      }
      const out = receipt({ action: "edit", status: "edited", requestedId: id, removed: [], edited: [edited], before });
      notify();
      return out;
    },
    move(id, position) {
      const before = snapshot().totals;
      const from = items.findIndex((item) => item.id === id);
      if (from < 0) {
        return receipt({ action: "move", status: "not-found", requestedId: id, removed: [], before });
      }
      if (!Number.isInteger(position) || position < 1 || position > items.length) {
        return receipt({ action: "move", status: "invalid-position", requestedId: id, removed: [], before });
      }
      const to = position - 1;
      if (from !== to) {
        const [item] = items.splice(from, 1);
        items.splice(to, 0, item!);
      }
      const moved = items[to] as ChatActiveTurnQueueItem;
      const released = held.delete(id);
      const out = receipt({ action: "move", status: "moved", requestedId: id, removed: [], edited: [moved], before });
      if (from !== to || released) {
        notify();
      }
      return out;
    },
    clear() {
      const before = snapshot().totals;
      const removed = items.splice(0, items.length);
      for (const item of removed) rememberExit(removedIds, item.id);
      queuedPayloadBytes = 0;
      displays.clear();
      suppressDrainEcho.clear();
      scheduledTasksOf.clear();
      echoIds.clear();
      held.clear();
      commands.clear();
      firsts.clear();
      choices.clear();
      const out = receipt({ action: "clear", status: removed.length > 0 ? "cleared" : "empty", removed, before });
      if (removed.length > 0) {
        notify();
      }
      return out;
    },
    mergeScheduled(prompt, taskId) {
      const input = prompt.trim();
      const same = items.filter((item) => item.input === input);
      if (same.length === 0) {
        return false;
      }
      // Prefer a scheduled copy; an operator's own line with this text stays untagged, so a cancel never takes it.
      const scheduled = same.find((item) => scheduledTasksOf.has(item.id));
      if (scheduled !== undefined) {
        scheduledTasksOf.get(scheduled.id)?.add(taskId);
      }
      return true;
    },
    removeScheduled(taskId) {
      const removed: ChatActiveTurnQueueItem[] = [];
      for (const item of items) {
        const tasks = scheduledTasksOf.get(item.id);
        if (tasks === undefined || !tasks.delete(taskId)) continue;
        if (tasks.size === 0) removed.push(item);
      }
      if (removed.length === 0) {
        return [];
      }
      for (const item of removed) {
        items.splice(items.indexOf(item), 1);
        queuedPayloadBytes -= utf8ByteLength(item.input);
        rememberExit(removedIds, item.id);
        forget(item.id);
      }
      notify();
      return removed;
    },
    persistedState(options) {
      // One restore can put saved items and new ones together over the limits, and a record over the
      // limits is refused whole: save what fits, oldest first.
      const saved: TuiTurnQueuePersistedItem[] = [];
      let savedBytes = 0;
      for (const item of items) {
        if (item.input.length === 0 || commands.has(item.id) || (options?.heldOnly === true && !held.has(item.id))) {
          continue;
        }
        savedBytes += utf8ByteLength(item.input);
        if (queueLimitReason(saved.length + 1, savedBytes) !== undefined) {
          break;
        }
        const display = displays.get(item.id);
        saved.push({
          id: item.id,
          input: item.input,
          ...(display === undefined ? {} : { display }),
          ...(suppressDrainEcho.has(item.id) ? { echoOnDrain: false as const } : {})
        });
      }
      return { protocol: TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL, items: saved };
    },
    restore(value, options) {
      const parsed = dropSaved && !opened ? { protocol: TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL, items: [] } : parsePersistedState(value);
      opened = true;
      const waiting = options?.keepWaiting === true ? items.filter((item) => !held.has(item.id)) : [];
      if (parsed === undefined && items.length === waiting.length) {
        return 0;
      }
      const usedIds = new Set(waiting.map((item) => item.id));
      for (const item of items) {
        if (!usedIds.has(item.id)) {
          forget(item.id);
        }
      }
      const saved = parsed?.items ?? [];
      const highestId = Math.max(0, ...usedIds, ...saved.map((item) => item.id));
      if (parsed !== undefined) {
        nextId = highestId < Number.MAX_SAFE_INTEGER ? highestId + 1 : 1;
      }
      const restored = saved.map((persisted) => {
        // An item on screen keeps its number, so a restored item with the same number gets a new one.
        const id = usedIds.has(persisted.id) ? nextId++ : persisted.id;
        const item = buildTuiQueueItem(id, persisted.input);
        if (persisted.display !== undefined && persisted.display !== item.input) {
          displays.set(id, persisted.display);
        }
        if (persisted.echoOnDrain === false) {
          suppressDrainEcho.add(id);
        }
        held.add(id);
        return item;
      });
      items.splice(0, items.length, ...restored, ...waiting);
      queuedPayloadBytes = items.reduce((total, item) => total + utf8ByteLength(item.input), 0);
      notify();
      return restored.length;
    },
    noteTurnActive(active) {
      turnActive = active;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

/** How the next queued item runs. */
export interface TuiTurnQueueRunner {
  /** True once something runs: the item after it waits for that work to settle. */
  readonly isBusy: () => boolean;
  readonly echo: (display: string) => void;
  /** Called right as a queued item is shifted to run (for transitioning an immediate `waiting` echo to `delivered`). */
  readonly onDrain?: (item: TuiTurnQueueDrainedItem) => void;
  readonly submit: (text: string) => void;
  readonly slash: (line: string) => void;
  readonly shell: (command: string) => void;
}

/**
 * Run the next queued item as what it is: a message, a slash command or a shell command. One
 * message per call. A command that finished at once leaves no settle behind to run the item after
 * it, so that item runs here too.
 */
export function runNextTuiQueueItem(queue: TuiTurnQueue, runner: TuiTurnQueueRunner): void {
  for (let next = queue.shiftNext(); next !== undefined; next = queue.shiftNext()) {
    runner.onDrain?.(next);
    if (next.echoOnDrain !== false) {
      runner.echo(next.display);
    }
    if (next.run === undefined) {
      runner.submit(next.payload);
      return;
    }
    if (next.run === "slash") {
      runner.slash(next.payload);
    } else {
      runner.shell(next.payload.replace(/^!/u, "").trim());
    }
    if (runner.isBusy()) {
      return;
    }
  }
}

/** Where the queue is saved. `Store` is the session store; the queue only hands it back. */
export interface TuiTurnQueuePersistenceTarget<Store> {
  /** The record of the live session: `/new`, `/fork` and `/resume` change it. Undefined before one is live. */
  readonly liveRecordId: (store: Store) => string | undefined;
  readonly save: (store: Store, recordId: string, state: TuiTurnQueuePersistedState) => Promise<void>;
}

export interface TuiTurnQueuePersistence<Store> {
  /** Open the first session: take over its saved queue, keep what was sent while it opened. */
  readonly begin: (store: Store, recordId: string, saved: unknown) => number;
  /** The live session changed to one with its own saved queue. Returns the held items. */
  readonly switchTo: (saved: unknown) => number;
  /** The same session again, and the window that had its queue is closed: what waited there waits here now. */
  readonly takeOver: (saved: unknown) => number;
  readonly saveNow: () => void;
  /**
   * `/cd` moves the chat to a session of another folder: give what waits to `save`, and let go of it here only when that
   * worked, so the same text is never offered twice and never lost. Commands stay: they are not saved. Returns the count.
   */
  readonly handOver: (save: (state: TuiTurnQueuePersistedState) => Promise<void>) => Promise<number>;
  /** Settles when the newest save landed. */
  readonly written: () => Promise<void>;
}

/**
 * Save the queue with the LIVE session. What still waits moves along with a session switch and
 * leaves the old record, so the same text is never offered by two sessions. `switchTo` leaves the
 * held prompts with the old session; a new session or a fork keeps the queue that is on screen.
 */
export function createTuiTurnQueuePersistence<Store>(
  queue: TuiTurnQueue,
  target: TuiTurnQueuePersistenceTarget<Store>
): TuiTurnQueuePersistence<Store> {
  let bound: { readonly store: Store; recordId: string; saved: boolean } | undefined;
  let written: Promise<void> = Promise.resolve();
  const save = (recordId: string, state: TuiTurnQueuePersistedState): void => {
    if (bound !== undefined) {
      written = Promise.all([written, target.save(bound.store, recordId, state)]).then(() => undefined);
    }
  };
  /** Follow the live session; `staysBehind` is what the old record keeps. */
  const follow = (staysBehind: TuiTurnQueuePersistedState["items"]): boolean => {
    const live = bound === undefined ? undefined : target.liveRecordId(bound.store);
    if (bound === undefined || live === undefined || live === bound.recordId) {
      return false;
    }
    if (bound.saved) {
      save(bound.recordId, { protocol: TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL, items: staysBehind });
    }
    bound.recordId = live;
    return true;
  };
  const saveNow = (): void => {
    if (bound === undefined) {
      return;
    }
    follow([]);
    const state = queue.persistedState();
    if (bound.saved || state.items.length > 0) {
      bound.saved = true;
      save(bound.recordId, state);
    }
  };
  const adopt = (saved: unknown): number => {
    const restored = queue.restore(saved, { keepWaiting: true });
    if (bound !== undefined && saved !== undefined) {
      bound.saved = true;
    }
    saveNow();
    return restored;
  };
  queue.onChanged(saveNow);
  return {
    begin(store, recordId, saved) {
      bound = { store, recordId, saved: false };
      return adopt(saved);
    },
    switchTo(saved) {
      const heldItems = queue.persistedState({ heldOnly: true }).items;
      // The same session again: the queue on screen is newer than any saved copy of it.
      if (!follow(heldItems)) return heldItems.length;
      if (bound !== undefined) bound.saved = false; // nothing of this window stands in that record yet
      return adopt(saved);
    },
    takeOver: (saved) => {
      follow(queue.persistedState({ heldOnly: true }).items);
      return adopt(saved);
    },
    saveNow,
    async handOver(saveThere) {
      const state = queue.persistedState();
      if (state.items.length === 0) {
        return 0;
      }
      await saveThere(state);
      for (const item of state.items) {
        queue.remove(item.id);
      }
      return state.items.length;
    },
    written: () => written
  };
}

/**
 * Narrow a controller's exposed turn queue back out (the live controller attaches its instance as
 * `turnQueue`). Returns undefined for controllers without one (mock/demo) — the App then creates a
 * local instance of the SAME implementation, so there is still only one queue shape.
 */
export function tuiTurnQueueOf(controller: unknown): TuiTurnQueue | undefined {
  if (typeof controller !== "object" || controller === null) {
    return undefined;
  }
  const candidate = (controller as { turnQueue?: unknown }).turnQueue;
  if (typeof candidate !== "object" || candidate === null) {
    return undefined;
  }
  const queue = candidate as Partial<TuiTurnQueue>;
  return typeof queue.add === "function" &&
    typeof queue.shiftNext === "function" &&
    typeof queue.popLast === "function" &&
    typeof queue.snapshot === "function" &&
    typeof queue.onChanged === "function"
    ? (candidate as TuiTurnQueue)
    : undefined;
}

/** Below the messages that wait: what the person can do with them. A row is broken only between two parts. */
export function formatQueuePreviewFooter(
  input: {
    readonly total: number;
    /** How many of them stand on the screen. */
    readonly shown: number;
    /** The last one is from before, in a chat that was opened again: it does not go out by itself. */
    readonly isLastHeld: boolean;
    /** The answer that is written takes words in between. A command or a shell line takes none. */
    readonly takesWordsNow: boolean;
  },
  width: number,
): readonly string[] {
  const last = input.total === 1 ? "it" : "the last one";
  const parts = [
    ...(input.total > input.shown ? [`and ${input.total - input.shown} more`] : []),
    input.isLastHeld ? `Up takes ${last} into the box` : `Up changes ${last}`,
    ...(!input.isLastHeld && input.takesWordsNow ? ["Ctrl+S sends it now"] : []),
    ...(input.total > 1 ? ["/queue for all"] : []),
  ];
  const rows: string[] = [];
  for (const part of parts) {
    const longer = rows.length === 0 ? part : `${rows.at(-1)} · ${part}`;
    if (rows.length === 0 || cells(longer) > width) rows.push(part);
    else rows[rows.length - 1] = longer;
  }
  return rows;
}

export function formatTuiTurnQueueAddRefusal(result: TuiTurnQueueAddRejected): string {
  return result.reason === "item-limit"
    ? `turn not queued — the TUI queue is full (${TUI_TURN_QUEUE_MAX_ITEMS} items maximum)`
    : `turn not queued — the TUI queue payload limit was reached (${TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES / (1024 * 1024)} MiB maximum)`;
}

/** Project a live {@link TuiTurnQueue} directly into items for `<QueuedMessages queued={...} />`. */
export function queuePreviewItemsOf(
  queue: Pick<TuiTurnQueue, "lines" | "snapshot">,
): readonly { readonly id: number; readonly text: string; readonly isHeld: boolean }[] {
  const snap = queue.snapshot().items;
  const displayLines = queue.lines();
  return displayLines.map((entry, index) => ({
    id: snap[index]?.id ?? index + 1,
    text: entry.line,
    isHeld: entry.isHeld,
  }));
}

/** Compact one-line summary combining pending steers and queued follow-ups for status chrome. */
export function formatPendingInputSummary(input: {
  readonly steers: number;
  readonly queued: number;
  readonly held?: number;
}): string | undefined {
  const parts: string[] = [];
  if (input.steers > 0) {
    parts.push(`${input.steers} steer${input.steers === 1 ? "" : "s"}`);
  }
  if (input.queued > 0) {
    const heldNote = input.held !== undefined && input.held > 0 ? ` (${input.held} held)` : "";
    parts.push(`${input.queued} queued${heldNote}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function parsePersistedState(value: unknown): TuiTurnQueuePersistedState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.protocol !== TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL || !Array.isArray(record.items)) return undefined;
  const items: TuiTurnQueuePersistedItem[] = [];
  const seen = new Set<number>();
  let bytes = 0;
  for (const raw of record.items) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const item = raw as Record<string, unknown>;
    if (
      typeof item.id !== "number" || !Number.isSafeInteger(item.id) || item.id < 1 || seen.has(item.id) ||
      typeof item.input !== "string" || item.input.trim().length === 0 ||
      (item.display !== undefined && typeof item.display !== "string") ||
      (item.echoOnDrain !== undefined && item.echoOnDrain !== false)
    ) return undefined;
    const input = item.input.trim();
    bytes += utf8ByteLength(input);
    if (items.length >= TUI_TURN_QUEUE_MAX_ITEMS || bytes > TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES) return undefined;
    seen.add(item.id);
    items.push({
      id: item.id,
      input,
      ...(typeof item.display === "string" && item.display.trim().length > 0 ? { display: item.display.trim() } : {}),
      ...(item.echoOnDrain === false ? { echoOnDrain: false as const } : {})
    });
  }
  return { protocol: TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL, items };
}

function queueLimitReason(itemCount: number, payloadBytes: number): TuiTurnQueueLimitReason | undefined {
  if (itemCount > TUI_TURN_QUEUE_MAX_ITEMS) {
    return "item-limit";
  }
  if (payloadBytes > TUI_TURN_QUEUE_MAX_PAYLOAD_BYTES) {
    return "byte-limit";
  }
  return undefined;
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function buildTuiQueueItem(id: number, text: string): ChatActiveTurnQueueItem {
  const input = text.trim();
  const slash = input.startsWith("/") && !beginsWithFile(input);
  const token = slash ? input.split(/\s+/, 1)[0]?.toLowerCase() : undefined;
  return {
    id,
    input,
    preview: previewQueueInput(input),
    // The App only queues model-turn inputs (slash commands dispatch immediately, even while busy) —
    // so every item drains on the next model turn; a slash line (e.g. rewritten via /queue edit)
    // is labelled as such.
    kind: slash ? "model-turn-slash" : "next-turn-prompt",
    disposition: "queue",
    drain: "next-model-turn",
    ...(token !== undefined ? { token } : {})
  };
}

/** Same cap as the line-mode queue's preview, so /queue rows read identically for both surfaces. */
function previewQueueInput(input: string, max = 80): string {
  const value = withShortKeys(input.length <= max ? input : input.slice(0, 4_096));
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 3))}...`;
}
