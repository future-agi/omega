import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { canonicalJson, withFileLockSync, writeFileAtomicSync } from "@omega/core";
import { directoryTrustStorePath, resolveDirectoryKey } from "./directory-trust.js";
import type { ScheduledTask, ScheduledTaskNotRun } from "./scheduler.js";
import type { ChatTaskTreeReceiptRecord } from "./task-tree-receipts/types.js";
import { parseTaskTreeBackgroundContinuationPrompt } from "./task-tree-continuation-hint.js";

/** What Omega's continuation prompt may work on at one moment: the latest task tree, and what the session may touch. */
export interface ScheduledContinuationScope {
  /**
   * The receipt of the latest tree. It is written once, with every step in it, and a drive never adds a step to it. How
   * far the steps have come is not in it, so a tree that went on is still the same tree.
   */
  readonly tree: Pick<ChatTaskTreeReceiptRecord, "id" | "receipt"> | undefined;
  /** The permission settings, as one comparable text. */
  readonly permissions: string;
  /** True while no task tree is asked about at all: full access, or a card that was answered "this session". */
  readonly unasked: boolean;
}

/** The parts of a task that a yes is for. */
type AllowedTask = Pick<ScheduledTask, "id" | "prompt" | "trigger">;

/** The yes to one schedule, as digests of what it was given for. */
interface Allowed {
  readonly prompt: string;
  readonly trigger: string;
  readonly tree: string;
  readonly permissions: string;
}

const MAX_SAVED = 200;
const digest = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const continues = (prompt: string): boolean =>
  parseTaskTreeBackgroundContinuationPrompt(prompt) !== undefined;

/** The prompt and when it runs, without the next time of a repeating one: that moves on with each run. */
function taskDigests({ prompt, trigger }: AllowedTask): Pick<Allowed, "prompt" | "trigger"> {
  const when =
    trigger.kind === "every" ? { kind: trigger.kind, intervalMs: trigger.intervalMs } : trigger;
  return { prompt: digest(prompt.trim()), trigger: digest(when) };
}

function scopeDigests({
  tree,
  permissions,
}: ScheduledContinuationScope): Pick<Allowed, "tree" | "permissions"> {
  return {
    tree: tree === undefined ? "" : digest([tree.id, tree.receipt]),
    permissions: digest(permissions),
  };
}

/** `<omega home>/directory-trust/scheduled-continuations.json`: a list of the schedules the person allowed, by folder and task. */
export function scheduledContinuationsStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(directoryTrustStorePath(env)), "scheduled-continuations.json");
}

type Saved = Allowed & { readonly folder: string; readonly id: string };

/** The saved list. A missing or unreadable file allows nothing. */
function readSaved(env: NodeJS.ProcessEnv): Saved[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(scheduledContinuationsStorePath(env), "utf8"));
    const list = isRecord(raw) ? raw["allowed"] : undefined;
    return !Array.isArray(list)
      ? []
      : list.filter(
          (entry): entry is Saved =>
            isRecord(entry) &&
            ["folder", "id", "prompt", "trigger", "tree", "permissions"].every(
              (key) => typeof entry[key] === "string",
            ),
        );
  } catch {
    return [];
  }
}

/**
 * The yes a person gives when they schedule Omega's continuation prompt. It counts for the tree, the permission settings
 * and the times of that moment, and for one run unless the schedule repeats. When the tree or the settings have changed
 * the prompt does not run, because nobody may be there to answer a card. A schedule with no yes that fits it, such as one
 * from an older version or one that was edited, gets the card.
 *
 * The yes is kept in the person's Omega home with the real path of the folder, so they can close the chat and go on with
 * the same session there. The schedule and the session lie in the folder itself and can come with a copy of it, so they
 * are no yes: a copied folder has none.
 */
export function createScheduledContinuations(input: {
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => ScheduledContinuationScope;
}) {
  const folder = resolveDirectoryKey(input.workspaceRoot);
  const allowed = new Map<string, Allowed>();
  // The turn gets the prompt as text only, so the task that last handed it over is looked up by that text.
  const handedOver = new Map<string, AllowedTask>();
  let turn: { readonly yes: Allowed | undefined } | undefined;

  /** Put `entry` in place of the saved yes to this task, or take the saved one away. */
  const save = (id: string, entry?: Allowed): void => {
    const file = scheduledContinuationsStorePath(input.env);
    const isThis = (saved: Saved): boolean => saved.folder === folder && saved.id === id;
    if (entry === undefined && !readSaved(input.env).some(isThis)) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      withFileLockSync(`${file}.lock`, () => {
        const next = readSaved(input.env).filter((saved) => !isThis(saved));
        if (entry !== undefined) next.push({ folder, id, ...entry });
        writeFileAtomicSync(
          file,
          `${JSON.stringify({ allowed: next.slice(-MAX_SAVED) }, null, 2)}\n`,
        );
      });
    } catch {
      // A yes that is not saved lasts for this chat, and a later one asks again.
    }
  };
  const forget = (id: string): void => {
    allowed.delete(id);
    save(id);
  };
  const yesFor = (task: AllowedTask): Allowed | undefined => {
    const yes =
      allowed.get(task.id) ??
      readSaved(input.env).find((saved) => saved.folder === folder && saved.id === task.id);
    const now = taskDigests(task);
    return yes?.prompt === now.prompt && yes.trigger === now.trigger ? yes : undefined;
  };
  const changedSince = (yes: Allowed): ScheduledTaskNotRun | undefined => {
    const now = scopeDigests(input.now());
    if (yes.tree !== now.tree) return "other-tree";
    return yes.permissions === now.permissions ? undefined : "permissions";
  };
  const refusal = (task: AllowedTask): ScheduledTaskNotRun | undefined => {
    if (!continues(task.prompt) || input.now().unasked) return undefined;
    const yes = yesFor(task);
    return yes === undefined ? undefined : changedSince(yes);
  };

  return {
    /** A schedule was created here, by the person or by a call they allowed. */
    allow(task: ScheduledTask): ScheduledTask {
      if (continues(task.prompt)) {
        const entry = { ...taskDigests(task), ...scopeDigests(input.now()) };
        allowed.set(task.id, entry);
        save(task.id, entry);
      }
      return task;
    },
    /** Why a due task may not run, or undefined when it may, or when the card asks. Any other prompt may run. */
    refusal,
    /** The schedule was cancelled. */
    forget,
    /** The task's prompt goes to the chat, which can hold it behind a running turn. */
    handOver(task: ScheduledTask): void {
      if (continues(task.prompt)) handedOver.set(task.prompt.trim(), task);
    },
    /** A turn starts with this text. Checks a scheduled one again and says which task may not run, and why. */
    startTurn(
      text: string,
      scheduled: boolean,
    ): { readonly id: string; readonly reason: ScheduledTaskNotRun } | undefined {
      turn = undefined;
      if (!scheduled || !continues(text)) return undefined;
      const task = handedOver.get(text.trim());
      turn = { yes: task && yesFor(task) };
      if (task === undefined) return undefined;
      const reason = refusal(task);
      if (task.trigger.kind !== "every") forget(task.id); // it was for one run, and this is it
      return reason === undefined ? undefined : { id: task.id, reason };
    },
    /**
     * The trees the running turn may drive with no card, or undefined when it needs one for anything. A scheduled
     * continuation drives only the tree it was allowed for, also one that came back with the session, and asks without a
     * yes; any other turn drives the trees started in this chat.
     */
    drivableTrees(startedHere: ReadonlySet<string>): ReadonlySet<string> | undefined {
      if (turn === undefined) return startedHere;
      const { yes } = turn;
      if (yes === undefined || changedSince(yes) !== undefined) return undefined;
      const tree = input.now().tree;
      return new Set(tree === undefined ? [] : [tree.id]);
    },
  };
}
