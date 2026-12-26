/**
 * Nothing that Omega saves by itself brings back what the person just forgot. A chat makes one of these and puts it in
 * front of the three places where automatic memory is written: the memory store, the records of past turns and the
 * shared brain. A write is refused while the turn in which something was erased still runs, and afterwards when its
 * text holds something forgotten that the person has not said again since. The second rule also covers what outlives
 * a turn: helpers, background lanes and prompts that waited in the queue. What is saved on purpose is let through: the
 * commands in which a person saves something get the memory without this check (`memoryOfPerson` in both chats).
 *
 * `/delete --all confirm` goes by time, not by text: what a turn or a task saves that began before the delete ended is
 * left out, whatever it says, also when it is the `remember` of the model. What begins later is saved as always.
 *
 * What was forgotten stands only in this object, never in a file, a log, a trace or an error. So the next start of the
 * chat, another chat and another process with the same memory know nothing of it: their notes are not checked. A chat
 * is one conversation of one person, also in a gateway, so nobody's `/forget` touches what another person saves.
 * The text is compared by whole words (see `pointersIn`): the same thing said in quite other words gets through.
 */
import { createHash } from "node:crypto";
import type { MemoryStore } from "@omega/core";
import { AsyncScope } from "../async-scope.js";
import type { BrainContribution, SocietyBrain } from "../society/brain.js";
import { isFixedMember } from "./fixed-member.js";
import {
  FORGET_PARAPHRASE_TERM_OVERLAP,
  isUserFactRecord,
  RECALL_STOPWORDS,
} from "./memory-operator.js";
import type { TrajectDbBridge } from "./trajectdb-bridge.js";

type Written = Parameters<MemoryStore["put"]>[0];
type Holds = (text: Words) => boolean;
/** A text that was erased. `derived`: a lesson or the like, erased because it was made from a fact. */
export interface ErasedText {
  readonly content: string;
  readonly derived?: boolean;
}
/**
 * Runs an erase of the person, after the erases and the saves that began before it. What Omega saves by itself meanwhile
 * waits until it is over, and is compared then. `late`: such an earlier save still runs after a minute, so its text can be
 * stored after the erase; the person is told.
 */
export type WhileErasing = <T>(erase: (late: boolean) => Promise<T>) => Promise<T>;
export interface ForgottenText {
  erasing: WhileErasing;
  /** Runs a delete of everything; it says whether anything was deleted. Every save by Omega itself waits until it is over. */
  deletingAll(erase: () => Promise<boolean>): Promise<void>;
  /** Runs a turn or a command of the person: it begins now, whatever led to it. */
  turn<T>(run: () => T): T;
  /** Runs a task beside the turns. It begins now, or with the turn or the task that starts it. */
  task<T>(run: () => T): T;
  /** Something was erased: what it said, the words of `/forget`, and the messages that wait to be sent. */
  erased(facts: readonly ErasedText[], query?: string, waiting?: readonly string[]): void;
  /** A turn begins. `typed`: its text, when the person typed it; `erased`: the turn goes on with one in which something was erased. */
  turnStarts(typed?: string, erased?: boolean): void;
  /** The person says these again: `/remember`, or `/forget undo`, which is about to put them back. */
  states(facts: readonly { readonly content: string }[]): void;
  store<S extends MemoryStore>(inner: S): S;
  turnRecords(inner: TrajectDbBridge): TrajectDbBridge;
  brain(inner: SocietyBrain): SocietyBrain;
}

const DETECTOR = "forgotten.text";
const WHY = "it may hold what was just forgotten";
const OLD = "it began before everything was deleted";

/** True for the refusal of a write by {@link ForgottenText}; it names no text. */
export function isForgottenTextRefusal(error: unknown): boolean {
  const blockedBy =
    error instanceof Error ? (error as { blockedBy?: unknown }).blockedBy : undefined;
  return Array.isArray(blockedBy) && blockedBy.includes(DETECTOR);
}

/** The record of an automatic write, or undefined when only this one was refused; what comes with it is still saved. */
export async function skipForgottenText<T>(write: Promise<T>): Promise<T | undefined> {
  try {
    return await write;
  } catch (error) {
    if (!isForgottenTextRefusal(error)) throw error;
    return undefined;
  }
}

// The code of a store's own write gate, so every automatic writer already goes on without the record.
const refusal = (why = WHY): Error =>
  Object.assign(new Error(`Not saved: ${why}.`), {
    code: "MEMORY_WRITE_BLOCKED",
    blockedBy: [DETECTOR],
  });

/** `say` gets a line for the person: once after each delete of everything that left something out. */
export function createForgottenText(say?: (line: string) => void): ForgottenText {
  let forgotten: Pointers[] = [];
  let typedNow: string | undefined; // only when it holds a part of what was forgotten
  let erasedInTurn = false;
  const running = new Set<Promise<unknown>>();
  // Set on the path of an erase. What it writes itself, such as a digest without the erased sentence, belongs to it.
  const inErase = new AsyncScope<{ readonly late: boolean }>();
  let deletes = 0; // how often everything was deleted
  let told = true;
  const deleting = new Set<Promise<unknown>>();
  const saving = new Set<Promise<unknown>>();
  const began = new AsyncScope<number>(); // the count of deletes when the turn or the task began
  const isOld = (): boolean => {
    const old = (began.getStore() ?? deletes) < deletes;
    if (old && !told) {
      told = true;
      say?.("Not saved in memory: what a task found that began before /delete --all.");
    }
    return old;
  };
  /** One save by Omega itself. `check` throws when the text may not be saved; without it the save is one on purpose. */
  const save = async <T>(write: () => Promise<T> | T, check?: () => void): Promise<T> => {
    if (inErase.getStore()) return await write();
    const erases = check === undefined ? deleting : running;
    while (erases.size > 0) await Promise.allSettled(erases);
    // No `await` from here to the write: a delete that begins now finds it in `saving`.
    if (isOld()) throw refusal(OLD);
    check?.();
    const work = Promise.resolve(write());
    saving.add(work);
    try {
      return await work;
    } finally {
      saving.delete(work);
    }
  };
  const sent = new Set<string>(); // digests: a message sent again after the erase is not said again
  const stated = new Set<string>();
  const digest = (text: string): string =>
    createHash("sha256").update(text.trim()).digest("base64");
  const said = (text: string): void => {
    const words = read(text);
    const all = (holds: readonly Holds[]): boolean => holds.every((has) => has(words));
    const left = forgotten
      .filter(({ alone, perhaps, saidIn }) => {
        return !(alone.length > 0 && all(alone) && all(perhaps)) && !saidIn(words);
      })
      .map((fact) => ({ ...fact, alone: fact.alone.filter((holds) => !holds(words)) }));
    // What was made from facts is let go with the last of them.
    const erases = new Set(left.filter((fact) => !fact.derived).map((fact) => fact.erase));
    forgotten = left.filter((fact) => erases.has(fact.erase));
  };
  const held = (text: string): boolean => isHeld(forgotten, text);
  const maySave = (text: string): boolean => {
    if (erasedInTurn) return false;
    if (forgotten.length === 0) return true;
    const plain = text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/gu, " "); // the time of a record is not its text
    // The person's own message is always saved, also one that only asks about it.
    return !held(typedNow === undefined ? plain : plain.replaceAll(typedNow, " "));
  };
  const check = (text: string): void => {
    if (!maySave(text)) throw refusal();
  };
  /** Waits for the saves on their way, a minute at most: one that also goes to a server can take most of that. */
  const stillSaving = async (): Promise<boolean> => {
    if (saving.size === 0) return false;
    const ended = (async () => {
      while (saving.size > 0) await Promise.allSettled(saving);
      return false;
    })();
    const word = setTimeout(() => say?.("Waiting for a save that began before."), 2_000);
    let limit: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<boolean>((resolve) => {
      limit = setTimeout(() => resolve(true), 60_000);
    });
    try {
      const late = await Promise.race([ended, tooLong]);
      if (late)
        say?.(
          "A save that began before did not end in a minute. Its text may be stored after this.",
        );
      return late;
    } finally {
      clearTimeout(word);
      clearTimeout(limit);
    }
  };
  let last: Promise<unknown> = Promise.resolve();
  // One erase after the other: two at once would each write back a digest that both change, with the other's sentence.
  const erasing: WhileErasing = async (erase) => {
    const outer = inErase.getStore();
    if (outer !== undefined) return await erase(outer.late); // a part of the one that runs
    const work = last.then(async () => {
      const late = await stillSaving(); // it looks for what they wrote, too
      return await inErase.run({ late }, () => erase(late));
    });
    last = work.catch(() => undefined);
    running.add(work);
    try {
      return await work;
    } finally {
      running.delete(work);
    }
  };
  return {
    erasing,
    deletingAll: async (erase) => {
      const work = erasing(async () => {
        let deleted = true; // also when it was cut off
        try {
          deleted = await erase();
        } finally {
          if (deleted) {
            deletes += 1;
            told = false;
          }
        }
      });
      deleting.add(work);
      try {
        await work;
      } finally {
        deleting.delete(work);
      }
    },
    turn: (run) => began.run(deletes, run),
    task: (run) => began.run(began.getStore() ?? deletes, run),
    erased(facts, query, waiting = []) {
      erasedInTurn = true;
      for (const text of waiting) sent.add(digest(text));
      forgotten.push(...pointersOf(facts, query));
    },
    turnStarts(typed, erased = false) {
      erasedInTurn = erased;
      typedNow = undefined;
      if (typed === undefined || sent.has(digest(typed))) return;
      sent.add(digest(typed));
      said(typed);
      if (held(typed)) typedNow = typed.trim();
    },
    states(facts) {
      for (const { content } of facts) {
        said(content);
        stated.add(digest(content)); // also what was made from a fact and comes back with it
      }
    },
    store: (inner) => {
      const checked: Wrap =
        (call) =>
        (record, ...rest) => {
          const written = record as Written;
          const forgottenOnly = (): void => {
            if (!stated.has(digest(written.content))) check(textOf(written));
          };
          return save(() => call(record, ...rest), onPurpose(written) ? undefined : forgottenOnly);
        };
      return wrapped(inner, {
        put: checked,
        putExact: checked,
        applyConsolidationWrite: checked,
        update:
          (call) =>
          async (id, patch, ...rest) => {
            const content = (patch as { readonly content?: string }).content;
            const change = () => call(id, patch, ...rest);
            return await (content === undefined ? change() : save(change, () => check(content)));
          },
      });
    },
    turnRecords: (inner) =>
      wrapped(inner, {
        recordTurn: (call) => (input) => {
          const { goal, lessons, filesChanged } = input as Parameters<
            TrajectDbBridge["recordTurn"]
          >[0];
          const text = [goal, ...(lessons ?? []), ...(filesChanged ?? [])].join("\n");
          return save(
            () => call(input),
            () => check(text),
          );
        },
      }),
    brain: (inner) =>
      wrapped(inner, {
        contribute: (call) => async (item) => {
          const { goal, artifact, insight, decomposition, provenance } = item as BrainContribution;
          // The copy that `remember` makes comes after its memory was let through.
          const copy = provenance.source === "assistant-remember-tool";
          const text = [goal, artifact, insight ?? "", ...(decomposition ?? [])].join("\n");
          try {
            return await save(() => call(item), copy ? undefined : () => check(text));
          } catch (error) {
            if (!isForgottenTextRefusal(error)) throw error;
            return { written: false, reason: (error as Error).message };
          }
        },
      }),
  };
}

type Call = (...args: unknown[]) => unknown;
type Wrap = (call: Call) => Call;

/** `inner` with some methods wrapped, when it has them; everything else is its own. */
function wrapped<T extends object>(inner: T, wraps: Readonly<Record<string, Wrap>>): T {
  return new Proxy(inner, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const call = (value as Call).bind(target);
      if (typeof property === "string" && Object.hasOwn(wraps, property))
        return wraps[property]!(call);
      return isFixedMember(target, property) ? value : call;
    },
  });
}

/** `remember`, `/remember`, `/forget undo` and a convention the person stated; never what `/dream` makes of such records. */
function onPurpose(record: Written): boolean {
  const metadata = record.metadata;
  if (metadata?.dreamId !== undefined) return false;
  return (
    isUserFactRecord(record) ||
    (record.tags.includes("convention") && metadata?.gateProtocol !== undefined)
  );
}

function textOf(record: Written): string {
  return [record.content, ...record.tags, JSON.stringify(record.metadata ?? {})].join("\n");
}

const UNSPACED =
  /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}]/u;
const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;
const wordsOf = (text: string): string[] => text.normalize("NFC").match(WORD) ?? [];
const lower = (words: readonly string[]): string[] => words.map((word) => word.toLowerCase());
/** The words that say something, without "the", "user" and the like. */
const telling = (text: string): string[] => [
  ...new Set(
    lower(wordsOf(text)).filter(
      (w) => w.length >= 3 && !RECALL_STOPWORDS.has(w) && !/^users?$/u.test(w),
    ),
  ),
];

/**
 * How another text can hold a forgotten fact. Each one looks for whole words, so "tea" is not in "team", and none goes by
 * one ordinary word: "tea" or "port" alone does not make a note about something else unwelcome.
 *  - the fact itself, or three quarters of its words;
 *  - a name or a number that stands in it;
 *  - every word of `/forget` together with one more word of the fact.
 */
function pointersIn(fact: string, query: string, derived: boolean, erase: symbol): Pointers {
  const whole = lower(wordsOf(fact));
  const terms = telling(fact);
  const isIn: Holds = ({ row }) => row.includes(` ${whole.join(" ")} `);
  const together: Holds[] = whole.length > 1 ? [isIn] : [];
  if (terms.length >= 3) {
    together.push((text) => {
      const shared = terms.filter((term) => text.lower.has(term)).length;
      return shared >= 3 && shared / terms.length >= FORGET_PARAPHRASE_TERM_OVERLAP;
    });
  }
  // A lesson speaks of other things too, so its names and single words are not taken for the fact.
  if (derived) return { erase, derived, alone: [], perhaps: [], together, saidIn: isIn };
  const { names, perhaps } = namesIn(fact, query);
  const alone = names.map(
    (name): Holds =>
      // a short name counts only as it was written: "Tea" is not "tea"
      name.length > 3
        ? (text) => text.lower.has(name.toLowerCase())
        : (text) => text.written.has(name),
  );
  const asked = telling(query);
  if (asked.length > 0) {
    together.push((text) => {
      const has = (word: string): boolean =>
        text.lower.has(word) || text.lower.has(`${word}s`) || text.lower.has(`${word}es`);
      return asked.every(has) && new Set([...asked, ...terms].filter(has)).size >= 2;
    });
  }
  // A script without spaces has no words to compare.
  for (const part of [query.trim(), fact.trim()])
    if (part.length > 1 && UNSPACED.test(part)) alone.push(({ text }) => text.includes(part));
  const saidIn: Holds = (text) =>
    (whole.length > 1 && isIn(text)) ||
    (alone.length === 0 && terms.length > 0 && terms.every((term) => text.lower.has(term)));
  const starts = perhaps.map(
    (word): Holds =>
      (text) =>
        text.lower.has(word),
  );
  return { erase, derived, alone, perhaps: starts, together, saidIn };
}
/** Whether a text holds something of what was erased. */
export function holdsForgotten(
  facts: readonly ErasedText[],
  query?: string,
): (text: string) => boolean {
  const pointers = pointersOf(facts, query);
  return (text) => isHeld(pointers, text);
}
function pointersOf(facts: readonly ErasedText[], query = ""): Pointers[] {
  const erase = Symbol("erase");
  const someFact = facts.some((fact) => fact.derived !== true);
  return facts.map(({ content, derived }) =>
    pointersIn(content, query, someFact && derived === true, erase),
  );
}
const isHeld = (pointers: readonly Pointers[], text: string): boolean => {
  if (pointers.length === 0) return false;
  const words = read(text);
  return pointers.some(
    ({ alone, together }) => alone.some((has) => has(words)) || together.some((has) => has(words)),
  );
};
/** The words of a text, taken once for everything that is looked for in it. */
interface Words {
  readonly text: string;
  readonly written: ReadonlySet<string>;
  readonly lower: ReadonlySet<string>;
  /** All of them in their order, with one space around each. */
  readonly row: string;
}
function read(text: string): Words {
  const words = wordsOf(text);
  const low = lower(words);
  return { text, written: new Set(words), lower: new Set(low), row: ` ${low.join(" ")} ` };
}
interface Pointers {
  /** The erase it belongs to, and whether it was only made from a fact of that erase. */
  readonly erase: symbol;
  readonly derived: boolean;
  /** Each of these is no longer looked for once the person typed it. A question with all the names in it counts as saying the fact again. */
  readonly alone: readonly Holds[];
  /** A word that may be a name, or only begins a sentence. It is not looked for, but it must be typed too before the rest is let go. */
  readonly perhaps: readonly Holds[];
  /** These are looked for until the person said the fact again: a question about it holds most of its words too. */
  readonly together: readonly Holds[];
  /** The person said the fact again, or all its words when no name stands in it. Every name that is left counts as well. */
  readonly saidIn: Holds;
}
/** Names and numbers of a fact: a capital letter that does not just begin a sentence, what "called" or "named" stands before, and digits, but no year. A capital that begins a sentence counts when `/forget` was typed with it. */
function namesIn(text: string, query: string): { names: string[]; perhaps: string[] } {
  const asked = wordsOf(query);
  const perhaps: string[] = [];
  const fact = text.normalize("NFC");
  const names = new Set<string>();
  for (const match of fact.matchAll(WORD)) {
    const word = match[0];
    // Only the last characters before the word: a long text would take minutes otherwise. The "x" stands for what was cut.
    const from = Math.max(0, match.index - 80);
    const before = (from > 0 ? "x" : "") + fact.slice(from, match.index);
    const begins = /(?:^|[.!?:\n])[\s"'\u201c(]*$/u.test(before);
    const named =
      /\b(?:called|named|name is)\s+["'\u201c(]*$/iu.test(before) &&
      !RECALL_STOPWORDS.has(word.toLowerCase());
    const number =
      /\p{N}/u.test(word) &&
      (/\p{L}/u.test(word) || word.length > 3) &&
      !/^(?:19|20)\d\d$/u.test(word);
    if (
      word.length >= 3 &&
      (named || number || /\p{Lu}/u.test(begins && !asked.includes(word) ? word.slice(1) : word))
    )
      names.add(word);
    else if (begins && /^\p{Lu}/u.test(word) && telling(word).length > 0)
      perhaps.push(word.toLowerCase());
  }
  return { names: [...names], perhaps };
}
