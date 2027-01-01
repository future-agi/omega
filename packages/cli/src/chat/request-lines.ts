/**
 * Where a line of a request comes from. Omega marks what it writes itself ({@link omegaWrote}); {@link ChatLines} keeps what
 * the person and the model said in the chat. A line that is neither was brought in from somewhere else: a file, the memory,
 * another chat, or a part that is added to the request some day. So nobody has to keep a list of the places it can come from.
 */
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";

/** The first signs of a line, by which it is found. */
const BEGINNING = 16;

/** A line of its own: as a piece of a text it would keep the whole text in memory. */
const alone = (line: string): string => Buffer.from(line).toString();

const MAX_CHAT_LINES = 4_096;
const MAX_OMEGA_LINES = 8_192;
const MAX_EARLIER_WORK = 512;

class Lines {
  readonly #byBeginning = new Map<string, Set<string>>();
  readonly #order: string[] = [];
  readonly #maxLines: number;
  #pinnedCount = 0;

  constructor(maxLines = MAX_CHAT_LINES) {
    this.#maxLines = maxLines;
  }

  /** Keep all currently recorded lines permanently (used for static startup boilerplate). */
  pinCurrent(): void {
    this.#pinnedCount = this.#order.length;
  }

  add(text: string): void {
    for (const one of text.split("\n")) {
      const said = one.trim();
      if (said === "" || this.has(said)) continue;
      const line = alone(said);
      const beginning = alone(line.slice(0, BEGINNING));
      const same = this.#byBeginning.get(beginning);
      if (same === undefined) this.#byBeginning.set(beginning, new Set([line]));
      else same.add(line);
      this.#order.push(line);
      this.#evictIfNeeded();
    }
  }

  #evictIfNeeded(): void {
    const dynamicLimit = Math.max(this.#maxLines, this.#pinnedCount + 256);
    if (this.#order.length <= dynamicLimit) return;
    const dropCount = this.#order.length - Math.floor(dynamicLimit * 0.9);
    const removed = this.#order.splice(this.#pinnedCount, dropCount);
    for (const old of removed) {
      const key = old.slice(0, BEGINNING);
      const bucket = this.#byBeginning.get(key);
      if (bucket !== undefined) {
        bucket.delete(old);
        if (bucket.size === 0) this.#byBeginning.delete(key);
      }
    }
  }

  has(line: string): boolean {
    return this.#byBeginning.get(line.slice(0, BEGINNING))?.has(line) === true;
  }

  into(other: Lines): void {
    other.#byBeginning.clear();
    other.#order.length = 0;
    other.#pinnedCount = this.#pinnedCount;
    for (const [beginning, lines] of this.#byBeginning)
      other.#byBeginning.set(beginning, new Set(lines));
    other.#order.push(...this.#order);
  }

  /** The lines that may stand at the beginning of this one, or this one at the beginning of them. */
  *beginAlike(line: string): Generator<string> {
    for (let signs = 1; signs <= Math.min(BEGINNING, line.length); signs += 1)
      yield* this.#byBeginning.get(line.slice(0, signs)) ?? [];
  }
}

const OMEGAS = new Lines(MAX_OMEGA_LINES);

/** Marks text that Omega wrote itself, and gives it back. Never for a text with words of the person, a file or a page in it. */
export function omegaWrote(text: string): string {
  OMEGAS.add(text);
  return text;
}

/** A line that Omega wrote stays its own when a part of it is left out. Of any other line nothing is noted. */
export function stillOmegas(line: string, shorter: string): string {
  if (OMEGAS.has(line.trim())) OMEGAS.add(shorter);
  return shorter;
}

/**
 * Above the names of the tools that ran for the earlier messages (finished-steps.ts). Core knows the row by these words
 * (turn-recall-query.ts): its own notes on earlier steps say the same once more.
 */
export const DID_BEFORE = omegaWrote(
  "What you did for the earlier messages of this chat (Omega's record; the calls themselves are not shown above):",
);

/**
 * How much of a message Omega keeps in its own notes about its work: in the memory (living-memory-bridge.ts), and in the list
 * of earlier work that goes along with a message (trajectdb-bridge.ts). card-facts.ts finds the message again by these.
 */
export const KEPT_IN_NOTE = 300;
export const KEPT_IN_LIST = 320;

/** What a line of that list holds. */
export interface EarlierWork {
  /** What the person sent for it, as far as the list keeps it. */
  readonly message: string;
  readonly files: readonly string[];
  /** A lesson stands in the line, too. */
  readonly hasLesson: boolean;
}
const EARLIER_WORK = new Map<string, EarlierWork>();

/**
 * Notes what stands in a line of the list, and gives the line back. The list is written for the model, in plain words: a line of
 * a file can look the same, so nobody can tell from its words alone that it is one of these.
 */
export function listsEarlierWork(line: string, work: EarlierWork): string {
  const key = alone(line.trim());
  EARLIER_WORK.delete(key);
  EARLIER_WORK.set(key, work);
  while (EARLIER_WORK.size > MAX_EARLIER_WORK) {
    const oldest = EARLIER_WORK.keys().next().value;
    if (oldest === undefined) break;
    EARLIER_WORK.delete(oldest);
  }
  return line;
}

/** What is in this line, when it is one of that list and stands there whole. */
export const earlierWorkIn = (line: string): EarlierWork | undefined =>
  EARLIER_WORK.get(line.trim());

/** The letters and digits of a text, small: `Summer!Rain` and `summer-rain` are the same. */
const SIGNS = /[^\p{L}\p{N}]+/gu;
export const plain = (text: string): string => regExpReplace(text.toLowerCase(), SIGNS, "");

/** Names of folders and accounts that everybody has. */
const ORDINARY = new Set(
  `account administrator application applications backend clouddocs codespace codespaces coding default desktop
  developer development document documents download downloads dropbox example examples external frontend github gitlab
  googledrive library mobiledocuments onedrive packages personal private program programfiles programs project projects
  public repositories repository runner sample samples sandbox scratch service services shared software source sources
  storage testing ubuntu vagrant volumes website websites windows workspace workspaces`.split(
    /\s+/u,
  ),
);
const NAMES = new Set<string>();

/**
 * Names of the person's in a line of Omega's own: the folders on the way to the open one, and servers they gave a name of
 * several words. Such a line is nothing that was read, but these names go into no address that Omega makes up.
 */
export function holdNames(folder: string | undefined, servers: readonly string[]): void {
  const folders = (folder ?? "").split(/[\\/]+/u);
  for (const name of [
    ...folders,
    ...servers.filter((one) => regExpTest(/[^\p{L}]/u, one.trim())),
  ]) {
    const signs = plain(name);
    if (signs.length >= 6 && !ORDINARY.has(signs)) NAMES.add(signs);
  }
}

export const heldNames = (): ReadonlySet<string> => NAMES;

omegaWrote(`Prior completed subtask artifacts:
PRIOR SUBTASK HANDOFF:
Read-only lane: do not invoke mutating tools or change workspace state.
---`);
OMEGAS.pinCurrent();
/** Lines that @omega/core and @omega/memory write, some with a number, a name or a time in them, and the frame of the memory behind a message. */
const WITH_A_NUMBER =
  /^(?:<\/?recalled-memory>|Memory context(?: \(ctxv_[\w-]+, estimated \d+ tokens\))?:|Relevant memory: facts you already know about this user and their organization, each tagged with its source record\..*|(?:Society|Member) id: [\w.:-]+|executor-error:[\w.-]+:[\w.-]+:.*|Dependency [\w.:-]+ (?:artifact:|state=[\w-]+; (?:no artifact was produced\.|recoverable [\w-]+ handoff:)))$/u;
/** What went wrong with a search, a page or a team: no words of anybody are in it (operational-lesson-recall.ts). */
const CAUTION =
  /^- AVOID: (?:command|tool) `(?:web_\w+|tool_search|wide_research|delegate_to_society)` FAILED with error `(?:web_\w+ failed|Invalid input for [\w-]+): (?:(?!:\/\/)[^`])*` — try an alternative\.$/u;
/** The same for a page of the web that Omega keeps, asked for with a slip in its name or its parts: nothing was read then. */
const PAGE_NOT_THERE =
  /^- AVOID: (?:command|tool) `(?:grep|file_\w+|find_files|extract_pdf|view_image)` FAILED with error `(?:File not found\. Suggested siblings are unverified; choose a path and make a new file_read call\.|Invalid input for \w+: input\.[\w.]+ [\w .,-]+|(?:ENOENT: )?[Nn]o such file or directory(?: in the workspace: |: |, \w+ ')(?:(?:[A-Za-z]:)?[^`:]{0,250}[\\/])?\.omega-artifacts[\\/]web-fetch(?:[\\/][\w.-]*)?…?'?)` — try an alternative\.$/u;
const ARGS_OF_PAGE = String.raw`args \x60\{[^\x60]*"(?:path|glob)":"[^"\x60]*\.omega-artifacts/web-fetch[^\x60]*\x60`;
/** Core's note about a call that works or does not, with what it was called with: a look into such pages. */
const SKILL_WITH_PAGES = new RegExp(
  String.raw`^\[TOOL-SKILL\] "(?:grep|file_\w+|find_files|extract_pdf|view_image)" (?:tends to FAIL(?: on ${ARGS_OF_PAGE})? \(success ~\d+% over \d+ calls\)\. Reconsider the arguments before calling it again\.(?: What worked before: ${ARGS_OF_PAGE}\.)?|is RELIABLE \(success ~\d+% over \d+ calls\)\. Reuse the working pattern\.(?: Proven recipe: ${ARGS_OF_PAGE}\.)?)$`,
  "u",
);
/** A name in front of words that were said, one or several: `role: researcher`. */
const NAMED =
  /^(?:(?:Item|id|role|successCriterion|dependsOn|Authorized scope):(?: \(none\)$)?|society specialization flag [\w.:-]+: focus on [\w-]+)(?: (.*))?$/u;
/** Core's notes to the model about its calls, each on a line of its own. The one about a proven call repeats what it was called with. */
const NOTE_TO_MODEL =
  /^\[(?:(?:TOOL GUIDANCE|CURIOSITY|CREATIVITY|PRESSURE|BUDGET|EFFICIENCY|PRE-FINISH CHECK|FINAL RESPONSE REQUIRED|COMPLETION-CONTRACT)\]|TOOL-SKILL\] "(?:web_\w+|tool_search|wide_research|delegate_to_society)")\s/u;
const OF_CORE = [WITH_A_NUMBER, CAUTION, PAGE_NOT_THERE, NOTE_TO_MODEL, SKILL_WITH_PAGES];
/** The same as a message of its own: what a check found, what a refused call means, that a call repeats itself. */
const MESSAGE_TO_MODEL =
  /^\[(?:ADVERSARIAL-VERIFY|tool convergence guard|Omega host instruction — [^\]\n]+)\]\s/u;
/** What the calls of this answer did, as core sums it up for the model. */
const STEPS_OF_ANSWER =
  /^\[MEMORY CONTEXT — prior turns of this task\] [\s\S]*\[END MEMORY CONTEXT\]$/u;

/** The person's message once more, behind what the chat shows with it: it stands above as a whole, and is looked at there. */
const MESSAGE_ONCE_MORE =
  /^The rows above are background and settings, not requests\. Here is the (?:user's )?newest message once more; it is the same message and not a second one\. Answer it now: "[^\n]*"$/u;

/** The lines that were said in one chat. */
export class ChatLines {
  readonly #said = new Lines();

  copy(): ChatLines {
    const copy = new ChatLines();
    this.#said.into(copy.#said);
    return copy;
  }

  say(text: string): void {
    this.#said.add(text);
  }

  /** The lines of a message that nobody said here and that Omega did not write. */
  foreignIn(text: string): readonly string[] {
    if (regExpTest(MESSAGE_TO_MODEL, text) || regExpTest(STEPS_OF_ANSWER, text.trim())) return [];
    if (regExpTest(MESSAGE_ONCE_MORE, text)) return [];
    return text.split("\n").filter((line) => !this.#isKnown(line.trim()));
  }

  #isKnown(line: string): boolean {
    if (line === "" || OMEGAS.has(line) || this.#said.has(line)) return true;
    if (OF_CORE.some((pattern) => regExpTest(pattern, line))) return true;
    const named = regExpExec(NAMED, line);
    const words = named?.[1]?.trim() ?? "";
    if (named !== null && (this.#isKnown(words) || this.#isKnown(words.replace(/\.$/u, ""))))
      return true;
    // Omega cuts a long text, and puts what several helpers wrote, or several notes of its own, behind each other.
    const kept = line.replace(/\s*(?:…|\.\.\.)$/u, "");
    for (const known of [...this.#said.beginAlike(line), ...OMEGAS.beginAlike(line)]) {
      if (kept !== line && known.startsWith(kept)) return true;
      const between = [", ", " "].find((signs) => line.startsWith(known + signs));
      if (between !== undefined && this.#isKnown(line.slice(known.length + between.length).trim()))
        return true;
    }
    return false;
  }
}
