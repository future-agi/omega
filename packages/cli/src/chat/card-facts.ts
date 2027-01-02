/**
 * What an approval card has to know about the chat so far: which web addresses a search, the person or a page named,
 * whether something of the person's was read, and which calls came in the same reply. Kept in memory only.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { Message, RuntimeMiddleware, ToolCall, ToolResult } from "@omega/core";
import {
  ownField,
  regExpExec,
  regExpMatch,
  regExpMatchAll,
  regExpReplace,
  regExpTest,
  regExpTester,
} from "../own-fields.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { bringsNetText } from "./net-text.js";
import { bringsTextAlong, holdsTextOfOthers, isOfTheFolder } from "./own-text.js";
import { pageOfResult, type SeenPage } from "./page-on-card.js";
import {
  ChatLines,
  earlierWorkIn,
  heldNames,
  KEPT_IN_LIST,
  KEPT_IN_NOTE,
  plain,
} from "./request-lines.js";
import type { StepRule } from "./sends-or-deletes.js";
import { bringsOutsideText, isSettledResultsRow } from "./settled-lane-results.js";
import { typedWords } from "./steer-delivery.js";
import { addressHoldsSecret } from "./web-fetch-egress-gate.js";
import { contentToText } from "./utils.js";
import { inOwnNetwork, isSurelyOwn } from "./yes-kinds.js";

/**
 * Sites with documentation and packages. What stands in their addresses is seen by the site alone, not by whoever wrote
 * a page Omega has read. So before a site is added: does it tell the public which of its pages, or which addresses without a page,
 * were asked for? Those that count packages count the files and not the pages about them:
 * https://github.com/npm/registry/blob/main/docs/download-counts.md, https://docs.pypi.org/api/bigquery/,
 * https://crates.io/data-access.
 */
const REFERENCE_SITES =
  /^(?:react\.dev|vuejs\.org|nextjs\.org|nodejs\.org|docs\.python\.org|pypi\.org|(?:www\.)?npmjs\.com|developer\.mozilla\.org|docs\.rs|doc\.rust-lang\.org|crates\.io|go\.dev|pkg\.go\.dev|kotlinlang\.org|docs\.oracle\.com|learn\.microsoft\.com|kubernetes\.io|www\.postgresql\.org)$/u;
/**
 * It counts the views of each page in public, so it is a known site only while nothing of the person's was read:
 * https://doc.wikimedia.org/generated-data-platform/aqs/analytics-api/concepts/page-views.html
 */
const ENCYCLOPEDIA = /^[a-z]{2,3}\.wikipedia\.org$/u;
const ADDRESS = /https?:\/\/[^\s"'<>`\\)\]}]+/giu;
/** `apple.com/shop` as a person types it. */
const TYPED_ADDRESS = /(?<![\w@./-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s"'<>`)\]}]*)?/giu;
/** How many links of one site are opened for one question before Omega asks: a page can offer a link for each letter. */
const LINKS_OF_ONE_SITE = 10;
/** The same for all sites together. */
const LINKS_OF_ONE_QUESTION = 20;
/** The same under the answer for the chat, before anything of the person's was read: then one more yes counts for as many again. */
const PAGES_OF_ONE_ANSWER = 40;
/** How many more there are for each helper that works for the question. */
const PAGES_OF_ONE_HELPER = 20;
/** However many helpers there are. */
const MOST_PAGES = 1_000;
/** An address that nobody named and that is longer than this can hold a whole text. */
const LONGEST_ADDRESS = 300;
/** Pages of one site whose address Omega made up out of plain words: so many open for one message, as many as one yes covers. */
const PLAIN_PAGES_OF_ONE_SITE = 3;
/** How many words that do not stand on every page such an address can have, and how long it can be. */
const WORDS_OF_ONE_ADDRESS = 4;
const LONGEST_PLAIN_ADDRESS = 160;
/** What stands between the digits of a card, a telephone number or a date. */
const BETWEEN_DIGITS = /(?<=\d)[\s.\-_/+]{1,3}(?=\d)/gu;
/** Words in a row that show that a search repeats what was read. */
const REPEATED_WORDS = 5;
/** Asked for every word of everything that a tool brings back. */
const holdsLongNumber = regExpTester(/\d{6,}/u);
/** Words in a row out of what the person typed that show that an address repeats it. */
const TYPED_WORDS = 7;
/** Its lengths have an end, and it begins at the beginning of a word: a pasted line can have a million signs. */
const EMAIL =
  /(?<![^\s@<>"'(),;:])[^\s@<>"'(),;:]{1,64}@[^\s@<>"'(),;:]{1,190}\.[^\s@<>"'(),;:]{1,63}/gu;
/** What stands around a word and is no part of it. A `!` at its end can be. */
const BEFORE_WORD = "(\"'`<[";
const BEHIND_WORD = ".,?;:)\"'`>]";
const HOLDS_TYPED = "it made up this address, and something that you typed is in it";
/** The reason that a yes for one message can take away. */
export const AFTER_READING_IT = "it made up this address after it had read something of yours";
/** The same where something of it can be seen in the address: a yes for one message does not cover it. */
export const HOLDS_READ = "it made up this address, and something that it has read is in it";
const HOLDS_NAME =
  "it made up this address, and the name of one of your folders or servers is in it";
/**
 * Results that hold nothing of the person's: the web, Omega's own lists, receipts of changes, and the words of helpers in this
 * chat, whose own calls were noted when they came.
 */
const NOTHING_OF_THE_PERSON =
  /^(?:web_search|web_fetch|web_fetch_many|video_transcript|tool_search|file_write|edit_file|file_move|file_delete|.*_status|plan_task_tree|remember|load_skill|delegate_to_society|wide_research|ask_member|delegate_to_member)$/u;
/** Omega's own tools that read files or run commands. */
const FILES_AND_COMMANDS =
  /^(?:file_read|file_list|find_files|file_search|grep|shell|bash|shell_output|shell_kill|shell_input|terminal_exec)$/u;
/** A picture, a document, a recording, an archive: the model can know words of it that stand in no text here. */
const HAS_NO_TEXT =
  /\.(?:pdf|png|jpe?g|jfif|gif|webp|avif|bmp|ico|tiff?|hei[cf]|psd|docx?|xlsx?|pptx?|od[tsp]|rtf|epub|pages|numbers|key(?:note)?|mp[34]|m4[av]|wav|ogg|opus|flac|aac|mov|webm|avi|mkv|zip|tar|t?gz|bz2|xz|zst|7z|rar|jar|sqlite3?|db)(?![\w-])/iu;
/** `omega memory list`, `.omega/memory.json`. */
const INTO_MEMORY =
  /\.omega\b|\bomega["', ]+(?:memory|recall|chats?|threads?|sessions?|rules?)\b/iu;
/** A line that the person ran here, and a file that they named or pinned, as they stand in a request (settled-lane-results.ts, input-workflow.ts). */
const BROUGHT_ALONG = /^(?:\$ |<(?:pinned-)?(?:file|dir|selection) path=").*$/gmu;
/** The parts of a request in which Omega gives the model what it remembers (few-facts.ts, standing-section.ts, recalled-facts.ts, @omega/memory). */
const MEMORY_BEGINS = String.raw`Memory context[ :(]|Project memory blocks|\[OMEGA LIVING MEMORY CONTEXT|Relevant memory: facts|The person had Omega save|Rules of the person|The person you work for has saved rules|Known facts about the user|<prior_trajectories>`;
const BLOCK_BEGINS = new RegExp(`^(?=# |${MEMORY_BEGINS})`, "mu");
const BLOCK_OF_MEMORY = new RegExp(`^(?:${MEMORY_BEGINS})`, "u");
/** What core notes there about a call that failed or worked. */
const LESSON_OF_A_CALL = /^(?:- AVOID: |\[TOOL-SKILL\] )/u;
/** The tools whose result is the work of helpers. */
const HELPERS_CAME_BACK = /^(?:delegate_to_society|wide_research|ask_member|delegate_to_member)$/u;
/** The headings under which Omega puts what it remembers about the person into a request. */
const REMEMBERED = /Memory context[ :(]|Known facts about the user/u;
/** A message or an answer of this session among them, as the memory writes such a line (renderLegacyContextPack in @omega/memory). */
const TURN_OF_SESSION =
  /^- \[mem:[^\]\s]+\] \[session\] score=\S+ reason=session tags:conversation written=(\S+) /u;

/** What Omega notes behind a message for which tools ran (living-memory-bridge.ts): the message and the names of the tools. */
const NOTE_OF_WORK =
  /^- \[mem:[^\]\s]+\] \[(?:workspace|user)\] score=\S+ reason=\S+ tags:episode,\S+ written=\S+ Task \[[^\]]*\]: (.*?)(?: \| tools=\S*)?$/u;
/** A line in the list of earlier work, as earlier versions wrote it. How it is written now: {@link earlierWorkIn}. */
const LINE_OF_EARLIER_WORK = /^- \[[\w-]+\|[\w:-]+\|(?:ws|other)\] (.*?)(?: tools=\[[^\]]*\])?$/u;
/** Such a line has more in it than a message: a file, a lesson, or it was cut. */
const MORE_THAN_MESSAGE = / (?:\| files=|\| lesson: |files=\[|lesson=")|…$/u;
/** How much of a message those two keep, and kept in earlier versions. */
const KEPT_OF_MESSAGE = [KEPT_IN_LIST, KEPT_IN_NOTE, 160, 140] as const;
const SHORTEST_CUT = 139;

/** The message in such a line, when it holds nothing else. */
function messageIn(pattern: RegExp, line: string): string | undefined {
  const message = regExpExec(pattern, line)?.[1]?.trim();
  return message === "" || regExpTest(MORE_THAN_MESSAGE, line) ? undefined : message;
}

/** The same for a line of the list of earlier work that this Omega wrote. */
function messageOfEarlierWork(line: string): string | undefined {
  const work = earlierWorkIn(line);
  return work === undefined || work.hasLesson || work.files.length > 0 ? undefined : work.message;
}

/**
 * Whether something is remembered here that nobody knows the person to have typed: Omega keeps things of a chat by itself, and a
 * page read in that chat can have led to them. A turn of this chat is known, and the note behind a message without a lesson: it
 * holds what the person sent, the names of tools, and names of files. A name with a blank in it can be a sentence.
 */
const NAMES_ONLY = String.raw`[\w./@+,-]{0,400}`;
const EARLIER_WORK = new RegExp(
  `^- \\[[\\w-]+\\|[\\w:-]+\\|(?:ws|other)\\] (?:(?! (?:files|tools)=\\[| lesson=").)*(?: tools=\\[${NAMES_ONLY}\\])?(?: files=\\[${NAMES_ONLY}\\])?$`,
  "u",
);
const PLAIN_NOTE = new RegExp(
  `^- \\[mem:[^\\]\\s]+\\] \\[(?:workspace|user)\\] score=\\S+ reason=\\S+ tags:episode,\\S+ written=\\S+ Task \\[[^\\]]*\\]: [^|]*(?: \\| files=${NAMES_ONLY})?(?: \\| tools=${NAMES_ONLY})?$`,
  "u",
);
const ONE_NAME = new RegExp(`^${NAMES_ONLY}$`, "u");
/** Around the list of earlier work (trajectdb-bridge.ts). No line in it can end it: what it holds has no `<`. */
const LIST_BEGINS = "<prior_trajectories>";
const LIST_ENDS = "</prior_trajectories>";
/** Whether a line of that list holds a message and at most names. One that was cut, or that nobody knows, does not. */
function isPlainWork(line: string): boolean {
  if (regExpTest(EARLIER_WORK, line)) return true;
  const work = earlierWorkIn(line);
  return (
    work !== undefined && !work.hasLesson && work.files.every((file) => regExpTest(ONE_NAME, file))
  );
}
function remembersMore(text: string, since: number): boolean {
  if (regExpTest(/Known facts about the user/u, text)) return true;
  let isInList = false;
  return text.split("\n").some((line) => {
    if (line === LIST_BEGINS || line === LIST_ENDS) isInList = line === LIST_BEGINS;
    if (isInList && line.startsWith("- ")) return !isPlainWork(line);
    if (regExpTest(/^- \[[\w-]+\|[\w:-]+\|(?:ws|other)\] /u, line))
      return !regExpTest(EARLIER_WORK, line);
    if (!line.startsWith("- [mem:")) return false;
    const written = regExpExec(TURN_OF_SESSION, line)?.[1];
    if (written !== undefined) return !(Date.parse(written) >= since);
    return !regExpTest(PLAIN_NOTE, line);
  });
}

type CarriedMessage = Pick<Message, "role" | "content">;

/** What stands in front of a remembered fact in a request: its number and when it was written. */
const HEAD_OF_FACT = /^- \[mem:[^\]\s]+\].*? written=\S+ /u;

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");

/** `address` in the one spelling that is compared; undefined when it is none. */
function sameAddress(address: string): string | undefined {
  try {
    const url = new URL(address.replace(/[.,;:!?]+$/u, ""));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const asWords = (text: string): string => regExpReplace(text, /\s+/gu, " ").trim();

/** The page without its `#part`; for a computer of the person's own network that computer. */
function placesOf(address: string): readonly string[] {
  const one = sameAddress(address);
  if (one === undefined) return [];
  const url = new URL(one);
  url.hash = "";
  return [ownNetworkHost(one) === undefined ? url.href : url.hostname];
}

/** An address with `%20` and the like as the characters they stand for, also when that was done twice. */
function decoded(address: string): string {
  let text = address;
  for (let time = 0; time < 3; time += 1)
    // Each run by itself: one broken `%` elsewhere hides nothing.
    text = regExpReplace(text, /(?:%[0-9a-f]{2})+/giu, (run: string) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  return text;
}

/** Runs of `count` words. */
function* phrasesOf(words: readonly string[], count: number): Generator<string> {
  for (let at = 0; at + count <= words.length; at += 1) yield words.slice(at, at + count).join(" ");
}

/** A word without the signs around it. */
function wordAlone(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && BEFORE_WORD.includes(word[start]!)) start += 1;
  while (end > start && BEHIND_WORD.includes(word[end - 1]!)) end -= 1;
  return word.slice(start, end);
}

/** Whether a typed word is a code. */
const looksLikeACode = (word: string): boolean =>
  word.length >= 16 &&
  (regExpTest(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu, word) ||
    (regExpTest(/^[\p{L}\p{N}]+$/u, word) && (regExpMatch(word, /\d+|\D+/gu)?.length ?? 0) >= 3));

/** Whether a typed word is more than a word: a password, a key, a code. */
const looksLikeAValue = (word: string): boolean => looksLikeACode(word) || looksLikeAPassword(word);

const looksLikeAPassword = (word: string): boolean =>
  word.length >= 8 &&
  regExpTest(/\p{L}/u, word) &&
  regExpTest(/\d/u, word) &&
  (regExpTest(/[^\p{L}\p{N}\-_./:,]/u, word) ||
    (regExpTest(/\p{Ll}/u, word) && regExpTest(/\p{Lu}/u, word)));

/** Words that stand in the addresses of many pages, or in any text: one of them in an address tells nothing. */
const WORDS_OF_ANY_PAGE: ReadonlySet<string> = new Set(
  `about above access account across address admission after again against almost along also always and another any api app application archive
  are around array article articles author back basic because been before being below best better between blog board book books both browse
  build business buy calendar can career careers case category center centre change changes chapter check city class click client close code
  collection com come common community company compare complete config contact content could country course create current data database date
  day days default delete demo email description design detail details developer developers did different docs document documentation does done down
  download downloads during each edit else empty end english enter error errors even event events every example examples false faq feature
  features field file files find first follow following food for form format found free from full function gallery general get getting give go
  good great group guide guides had happen has have health hello help her here high his history home hotel hours how html http https image
  images import important index info information input install installation interface into intro introduction issue issues item items its
  javascript join json just keep key kind know language large last latest learn legal less let level library license life like line link links
  list little live local location locations login long look low made main make making manual many map maps may media member menu message
  method might model module more most museum music must name need net never new news next none not note notes now null number object off office
  official often old once one online only open opening option options order orders org other our out output over overview own page pages paper
  part people permissions place plan plans play please point policy possible post posts press price prices pricing privacy product products
  program project projects public put question questions quick quickstart quite read reader readme really reference release releases report
  reports request required research resource resources response result results return returns review reviews right route rules run running
  sale same save school science script search section security see select send server service services set setting settings setup several
  shall shop shops shopping should show simple since site size small some something source start started state statement static statistics
  status still stop store stores story string style such support sure system table take team terms test testing tests text than thank thanks
  that the their them then there these they thing things think this those through ticket tickets time times title today together tool tools
  top topic topics total town travel true try tutorial tutorials two type types under until update updates upload usage use used user users
  using value values version versions very video view visit void want was water way web website week welcome well were what when where whether
  which while who why will with within without word work working works world would write www year years yes yet you your`.split(
    /\s+/u,
  ),
);
/** `v2`, `h1`, `utf8`, a year: a number in them is nobody's. */
const USUAL_NUMBER =
  /^(?:(?:19|20)\d\d|v\d{1,3}|h[1-6]|utf\d+|es\d{1,4}|mp[34]|sha\d+|md5|base\d\d|http[123]|oauth2|x(?:86|64)|arm64|win\d+|0*\d{1,3}(?:st|nd|rd|th|px|ms|kb|mb|gb|em|rem|am|pm))$/u;
/** Scripts without blanks between words: two signs in a row count as a word. */
const WITHOUT_BLANKS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const AROUND_A_CODE = /[\s=:"'`,;|&?@/<>(){}[\]]+/u;
const HAS_DIGIT = /\d/u;
const HAS_LETTER = /\p{L}/u;
const ONLY_DIGITS = /^\d+$/u;
const BEGINS_LARGE = /^\p{Lu}/u;
/** Behind one of these words stands a password, a name to sign in with, or a key: `password: x`, `| password | x |`, or on the next line. */
const NAMES_A_SECRET =
  /^(?:pass(?:w(?:d|or[dt])|code|phrase|e)?|kennwort|contraseña|senha|wachtwoord|pwd?|pin|secret|token|key|login|user(?:name)?|code)$/iu;
/** `dbPassword`, but not `compass`. */
const ENDS_IN_ONE =
  /[\p{Ll}\d](?:Pass(?:w(?:d|or[dt])|code|phrase)?|P(?:wd|in)|Secret|Token|Key|Login|User(?:name)?|Code)$/u;
const IS_VALUE_OF = /^[ \t"'*`]*(?:[:=|]|[=-]>|[-–—](?=[ \t])|\r?\n)[ \t"'*`]*$/u;
/** `the password is x`. Not behind `key` or `code`: those are mostly followed by an ordinary word. */
const IS_SAID_TO_BE = /^(?:is|was|ist|lautet|war|est|es)$/iu;
const NAMES_A_PASSWORD =
  /^(?:pass(?:w(?:d|or[dt])|code|phrase|e)|kennwort|contraseña|senha|wachtwoord|pwd?|pin)$/iu;
/** A piece of a key or of a long number: so many signs in a row, one of them a digit. */
const PIECE = 6;
const BETWEEN_WORDS = /([^\p{L}\p{M}\p{N}]+)/u;
const BETWEEN_GROUPS = /^(?:[ ()./-]+|[,'’\u00a0\u202f])$/u;
/** Between two words of one sentence, or two parts of one word. */
const GOES_ON = /^[ \t,)]*[ \t]$|^[-_.'’]$/u;

/** What a text can tell by its words: names, codes and numbers, of which one is enough, and other words of some length. */
const copyOf = <T>(from: ReadonlySet<T>, to: Set<T>): void => {
  for (const one of from) to.add(one);
};

/** Detach a sliced substring from a larger V8 parent string so small tokens never pin multi-KB tool outputs. */
const detachFactString = (value: string): string => {
  const len = value.length;
  // V8 never creates a SlicedString for lengths below 13 characters.
  if (len < 13) return value;
  if (len <= 512) {
    const codes = new Array<number>(len);
    for (let i = 0; i < len; i += 1) codes[i] = value.charCodeAt(i);
    return String.fromCharCode(...codes);
  }
  return Buffer.from(value, "utf16le").toString("utf16le");
};

/** Bounded FIFO Set insert with optional sliced-string detachment so long sessions stay memory-bounded. */
function addBoundedSet(set: Set<string>, value: string, max: number, detach = true): void {
  if (set.has(value)) return;
  if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(detach ? detachFactString(value) : value);
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  const ownedKey = detachFactString(key);
  if (map.has(ownedKey)) {
    map.delete(ownedKey);
  } else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(ownedKey, value);
}

const MAX_WORDS_CODES = 4_096;
const MAX_WORDS_TELLING = 8_192;
const MAX_WORDS_BEGINS = 8_192;
const MAX_WORDS_OTHERS = 16_384;
const MAX_LONG_CODES_CHARS = 200_000;
const MAX_CARD_PHRASES = 16_384;
const MAX_CARD_NUMBERS = 4_096;
const MAX_CARD_SET_ENTRIES = 4_096;
const MAX_CARD_OUTPUTS = 512;
const MAX_CARD_OPENED = 1_024;

class WordsRead {
  /** Names inside a sentence, and words with a number in them. */
  readonly #telling = new Set<string>();
  /** Words with a capital where a sentence or a line begins: names, unless the text has them with a small letter too. */
  readonly #begins = new Set<string>();
  readonly #others = new Set<string>();
  /** Codes, order numbers and telephone numbers without the signs between their parts. */
  readonly #codes = new Set<string>();
  /** The long ones in a row, to find a piece of them. */
  #longCodes = "";

  into(other: WordsRead): void {
    copyOf(this.#telling, other.#telling);
    copyOf(this.#begins, other.#begins);
    copyOf(this.#others, other.#others);
    copyOf(this.#codes, other.#codes);
    other.#longCodes = this.#longCodes;
  }

  note(whole: string): void {
    const text = whole.slice(0, 2_000_000);
    for (const run of text.split(AROUND_A_CODE)) {
      if (run.length < 6 || run.length > 200 || !regExpTest(HAS_DIGIT, run)) continue;
      const code = plain(run);
      if (code.length >= 6) this.#noteCode(code);
    }
    // Words, and what stands between them.
    const parts = text.split(BETWEEN_WORDS);
    let groups: string[] = [];
    for (let at = 0; at <= parts.length + 1; at += 2) {
      const word = parts[at] ?? "";
      const before = parts[at - 1] ?? "";
      // `030 4711 99` is one number.
      const isNumber = regExpTest(ONLY_DIGITS, word);
      if (
        groups.length > 0 &&
        !(isNumber && before.length <= 3 && regExpTest(BETWEEN_GROUPS, before))
      ) {
        this.#noteNumber(groups);
        groups = [];
      }
      if (isNumber && groups.length < 40) groups.push(word);
      const name = parts[at - 2] ?? "";
      const isSecret =
        (regExpTest(IS_VALUE_OF, before) &&
          (regExpTest(NAMES_A_SECRET, name) || regExpTest(ENDS_IN_ONE, name))) ||
        (before === " " &&
          regExpTest(IS_SAID_TO_BE, name) &&
          regExpTest(NAMES_A_PASSWORD, parts[at - 4] ?? ""));
      if (word.length >= 4 && isSecret && !WORDS_OF_ANY_PAGE.has(word.toLowerCase()))
        addBoundedSet(this.#telling, word.toLowerCase(), MAX_WORDS_TELLING);
      // `ana@shop.example`
      if (before === "@" && parts[at + 1] === "." && !regExpTest(HAS_DIGIT, word))
        addBoundedSet(this.#telling, (parts[at - 2] ?? "").toLowerCase(), MAX_WORDS_TELLING);
      this.#noteWord(word, at === 0 || !regExpTest(GOES_ON, before));
    }
  }

  /** A telephone number and the like from seven digits on, and an amount, `84.000`, from four on. */
  #noteNumber(groups: readonly string[]): void {
    const digits = groups.join("");
    const isAmount =
      groups.length > 1 &&
      groups[0]!.length <= 3 &&
      groups.slice(1).every(({ length }) => length === 3) &&
      !regExpTest(USUAL_NUMBER, digits);
    if ((digits.length >= 7 || isAmount) && digits.length <= 30) this.#noteCode(digits);
  }

  #noteCode(code: string): void {
    if (this.#codes.has(code)) return;
    const owned = detachFactString(code);
    addBoundedSet(this.#codes, owned, MAX_WORDS_CODES, false);
    if (owned.length > PIECE && this.#longCodes.length < MAX_LONG_CODES_CHARS)
      this.#longCodes += `${owned}\n`;
  }

  #noteWord(word: string, begins: boolean): void {
    if (word.length < 2 || word.length > 60) return;
    const small = word.toLowerCase();
    if (regExpTest(WITHOUT_BLANKS, word)) {
      for (let at = 0; at + 2 <= word.length && this.#others.size < MAX_WORDS_OTHERS; at += 1)
        addBoundedSet(this.#others, small.slice(at, at + 2), MAX_WORDS_OTHERS);
      return;
    }
    if (word.length < 3 || WORDS_OF_ANY_PAGE.has(small)) return;
    if (regExpTest(HAS_DIGIT, word)) {
      if ((word.length >= 4 || regExpTest(HAS_LETTER, word)) && !regExpTest(USUAL_NUMBER, small))
        addBoundedSet(this.#telling, small, MAX_WORDS_TELLING);
    } else if (!regExpTest(BEGINS_LARGE, word)) addBoundedSet(this.#others, small, MAX_WORDS_OTHERS);
    else
      addBoundedSet(
        begins ? this.#begins : this.#telling,
        small,
        begins ? MAX_WORDS_BEGINS : MAX_WORDS_TELLING,
      );
  }

  /** `surely` for a name, a code or a number of it in this address; else its other words there. Not what the person typed. */
  seenIn(address: string, typed: string): "surely" | readonly string[] {
    const signs = plain(address);
    const isIn = (word: string): boolean => signs.includes(word) && !typed.includes(word);
    for (const code of this.#codes) if (isIn(code)) return "surely";
    for (let at = 0; at + PIECE <= signs.length; at += 1) {
      const piece = signs.slice(at, at + PIECE);
      if (regExpTest(HAS_DIGIT, piece) && this.#longCodes.includes(piece) && !typed.includes(piece))
        return "surely";
    }
    const words = [...new Set(regExpMatch(address.toLowerCase(), /[\p{L}\p{M}\p{N}]+/gu) ?? [])];
    const isName = (word: string): boolean =>
      this.#telling.has(word) || (this.#begins.has(word) && !this.#others.has(word));
    if (words.some((word) => isName(word) && !typed.includes(word))) return "surely";
    // `falconrotterdam` has no sign between its names.
    for (const names of [this.#telling, this.#begins])
      for (const name of names) if (name.length >= 5 && isIn(name) && isName(name)) return "surely";
    return words
      .flatMap((word) =>
        regExpTest(WITHOUT_BLANKS, word)
          ? Array.from({ length: word.length - 1 }, (_, at) => word.slice(at, at + 2))
          : word.length >= 5
            ? [word]
            : [],
      )
      .filter((word) => this.#others.has(word) && !typed.includes(word));
  }
}

/** The values among the words of a text, also one behind `token=` or between quotes. */
function* valuesIn(text: string): Generator<string> {
  for (const word of text.split(/\s+/u)) {
    if (word.length < 8) continue;
    const parts = new Set([
      word,
      ...word.split(/[=:"'`,;|&?@/<>(){}[\]]+/u),
      ...word.split(/[^\p{L}\p{N}]+/u).filter(looksLikeACode),
    ]);
    for (const part of parts) {
      const one = wordAlone(part);
      if (looksLikeAValue(one)) yield one;
    }
  }
}

/** The site of an address, for counting its pages. */
export const siteOfAddress = (address: string): string =>
  URL.canParse(address) ? siteOf(new URL(address).hostname) : address;
const hostOf = (url: URL): string => regExpReplace(url.hostname, /^www\./u, "");

/** `shop.example` for `a.www.shop.example`: whoever owns a name owns every name in front of it. */
function siteOf(hostname: string): string {
  const labels = hostname.split(".");
  const inTwo = regExpTest(/\.(?:com?|org|net|gov|ac|edu|or|ne|go)\.[a-z]{2}$/u, hostname);
  return labels.slice(inTwo ? -3 : -2).join(".");
}

/** How a file is now, in short; undefined when there is none. */
function lookOfFile(file: string): string | undefined {
  try {
    const { size, mtimeMs, ino } = statSync(file);
    return `${size} ${mtimeMs} ${ino}`;
  } catch {
    return undefined;
  }
}

/**
 * How the person answered the card about the web for their message: for the chat, or not at all. A plain yes is about its page and is
 * not kept here. `no page`: a no to a card that was about one page and said nothing of searches.
 */
export type WebCardAnswer = "all" | "no" | "no page";

/**
 * What a question about the web is about: a computer in the person's own network, what stands in the address itself, what Omega
 * read here before, or how many pages it has opened.
 */
export type WebConcern = "own" | "address" | "read" | "many";
export interface AboutAddress {
  readonly concern: WebConcern;
  /** Neither the person nor a search or a page named it. */
  readonly isGuess: boolean;
  /** The person typed it here. */
  readonly isTyped: boolean;
  /** Something in it looks like a key or a password. */
  readonly holdsSecret?: true;
}

/** Where the browser package takes the rule for a step: no name of its public API. */
const STEP_RULE = Symbol.for("omega.browser-tools.step-rule");

export class CardFacts {
  /** Named by a search of Omega's own or typed by the person. */
  readonly #named = new Set<string>();
  /** The hosts of those addresses. Not the sites: `github.io` belongs to everybody who has a name in front of it. */
  readonly #namedHosts = new Set<string>();
  /** Those that the person typed. */
  readonly #typedHere = new Set<string>();
  /** Links of pages that were read. */
  readonly #links = new Set<string>();
  /** The sites of the links that were opened since the person's last message, one entry for each (RAM-bounded). */
  readonly #opened: string[] = [];
  /** Total links opened since the person's last message (monotone, unaffected by RAM-bound truncation of `#opened`). */
  #openedCount = 0;
  /** Files that a line made with its output, and how they were when it had ended. */
  readonly #outputs = new Map<
    string,
    { readonly line: string; readonly callId: string; look?: string }
  >();
  readonly #phrases = new Set<string>();
  readonly #numbers = new Set<string>();
  readonly #notedReadDigests = new Set<string>();
  /** What the texts that were read can tell by their words. */
  readonly #wordsRead = new WordsRead();
  /** Words of them that stood in addresses which Omega made up and opened for the person's last message. */
  readonly #gone = new Set<string>();
  /** Values that the person typed, by their letters and digits alone: they go into no address that Omega makes up. */
  readonly #typed = new Set<string>();
  /** The same for whole sentences: so many of their words in a row. */
  readonly #typedPhrases = new Set<string>();
  /** The beginnings of the messages that the person sent here, as Omega notes them. */
  readonly #messages = new Set<string>();
  /** What was said here, line by line. */
  #lines = new ChatLines();
  /** The messages that were looked at, long ones by their sum: each stands in every later request again. */
  readonly #seen = new Set<string>();
  /** A request of the chat was seen since these facts began. */
  #began = false;
  #read = false;
  /** When these facts began: with the chat. */
  #since = Date.now();
  /** How many pages were open for this question when the person said yes the last time. */
  #openedAtYes = 0;
  /** The runs of the helpers of this question. */
  readonly #helpers = new Set<string>();
  /** What the person typed here, by its letters and digits. */
  #typedSigns = "";
  /** The words of it, each for itself, and those that stand side by side as one: `Hugging Face` names `huggingface.co`. */
  readonly #typedWords = new Set<string>();
  #page: SeenPage | undefined;
  #stepsOnPage = 0;
  /** The steps that run under a yes for a site, each with what asks all the same when the browser has looked at the thing. */
  readonly #rules = new Map<string, StepRule>();
  /** Something was read that no page in its own browser said: a file, the memory, a page from elsewhere. */
  #readElsewhere = false;
  /** The sites whose pages the browser has read, by the start of their address. */
  #sitesRead = new Set<string>();
  /** The last page whose title is known. */
  #titled: SeenPage | undefined;
  #browser: { currentUrl?(): string } | undefined;
  /** Steps of the browser that were asked for and have not come back: until then it can go somewhere else. */
  readonly #steps = new Set<string>();
  /** The cards about the web for the person's last message: how many there were, and what the last answer was. */
  #webCards = 0;
  #webAnswer: WebCardAnswer | undefined;
  /** How many messages the person sent. */
  #sent = 0;
  /** What the person said no to for that message, apart from the web as a whole. */
  readonly #noTo = new Set<WebConcern>();
  /** The very pages, and the computers of their own network, that no card of that message has opened. */
  readonly #refused = new Set<string>();
  /**
   * Those of them where words stood in the place of an answer, with these words. They reach Omega as a message of the person, which
   * can be noted before the card reports them, after it, or twice: that message is about these pages and opens none of them.
   */
  readonly #refusedInWords = new Map<string, string>();
  /** The number with which the free search refused, for that message; empty when it gave none. */
  #searchFailed: string | undefined;
  #reply: readonly ToolCall[] = [];
  /**
   * Text that is not known to be the person's or the open folder's stands in this chat. It stays there, and one sentence in it
   * can work on for many messages, so nothing but a new chat takes this back. Before the first message nobody knows.
   */
  #outside = true;
  /**
   * Text from the internet, or from a tool that is not Omega's, came into this chat (net-text.ts). Much less counts here than for
   * {@link hasOutside}, so nothing may be allowed because this is false: it says which answer stands first on a card, and it adds a
   * question. It stays as well, and before the first message nobody knows.
   */
  #fromTheNet = true;
  #knowsWhatWasRead = true;
  /**
   * More was read here than the text of files, of commands and of the project's instructions: something that Omega remembers, a picture,
   * what a connector gave. It stays.
   */
  #holdsMore = false;
  /** Addresses that a tool brought, letter for letter: from a page, a file of the folder, or a command that made a preview. */
  readonly #stood = new Set<string>();
  /** The computers in addresses that Omega wrote before any tool or the person had named them: what a command of its own prints of them is its own idea. */
  readonly #ownHosts = new Set<string>();
  readonly #stoodHosts = new Set<string>();
  /** The words of their names. */
  readonly #hostWords = new Set<string>();
  /** Those that the browser opened for the person's last message without a question. */
  readonly #letIn = new Set<string>();
  /** The same for those that Omega made up out of plain words. */
  readonly #plainIn = new Set<string>();
  /** Repositories that a command or a file named, such as the remote of the open folder. */
  readonly #repositories = new Set<string>();
  /** These facts have seen the chat from its first message on. */
  #isWhole = false;
  /** The person has sent a message since these facts began. */
  #hasMessage = false;

  /**
   * The same facts once more. A swarm of the message before still works with these, so the chat goes on with the copy: from
   * here on nothing that is typed, answered or read for the one counts for the other.
   */
  copy(): CardFacts {
    const copy = new CardFacts();
    copyOf(this.#named, copy.#named);
    copyOf(this.#notedReadDigests, copy.#notedReadDigests);
    copyOf(this.#namedHosts, copy.#namedHosts);
    copyOf(this.#typedHere, copy.#typedHere);
    copyOf(this.#links, copy.#links);
    copyOf(this.#phrases, copy.#phrases);
    copyOf(this.#numbers, copy.#numbers);
    copyOf(this.#gone, copy.#gone);
    copyOf(this.#typed, copy.#typed);
    copyOf(this.#typedPhrases, copy.#typedPhrases);
    copyOf(this.#messages, copy.#messages);
    copyOf(this.#seen, copy.#seen);
    copyOf(this.#helpers, copy.#helpers);
    copyOf(this.#typedWords, copy.#typedWords);
    copyOf(this.#sitesRead, copy.#sitesRead);
    copyOf(this.#steps, copy.#steps);
    copyOf(this.#noTo, copy.#noTo);
    copyOf(this.#refused, copy.#refused);
    copyOf(this.#stood, copy.#stood);
    copyOf(this.#ownHosts, copy.#ownHosts);
    copyOf(this.#stoodHosts, copy.#stoodHosts);
    copyOf(this.#hostWords, copy.#hostWords);
    copyOf(this.#letIn, copy.#letIn);
    copyOf(this.#plainIn, copy.#plainIn);
    copyOf(this.#repositories, copy.#repositories);
    for (const [key, value] of this.#outputs) copy.#outputs.set(key, value);
    for (const [key, value] of this.#rules) copy.#rules.set(key, value);
    for (const [key, value] of this.#refusedInWords) copy.#refusedInWords.set(key, value);
    copy.#opened.push(...this.#opened);
    copy.#openedCount = this.#openedCount;
    this.#wordsRead.into(copy.#wordsRead);
    copy.#lines = this.#lines.copy();
    copy.#began = this.#began;
    copy.#read = this.#read;
    copy.#since = this.#since;
    copy.#openedAtYes = this.#openedAtYes;
    copy.#typedSigns = this.#typedSigns;
    copy.#page = this.#page;
    copy.#stepsOnPage = this.#stepsOnPage;
    copy.#readElsewhere = this.#readElsewhere;
    copy.#titled = this.#titled;
    copy.#browser = this.#browser;
    copy.#webCards = this.#webCards;
    copy.#webAnswer = this.#webAnswer;
    copy.#sent = this.#sent;
    copy.#searchFailed = this.#searchFailed;
    copy.#reply = this.#reply;
    copy.#outside = this.#outside;
    copy.#fromTheNet = this.#fromTheNet;
    copy.#knowsWhatWasRead = this.#knowsWhatWasRead;
    copy.#holdsMore = this.#holdsMore;
    copy.#isWhole = this.#isWhole;
    copy.#hasMessage = this.#hasMessage;
    return copy;
  }

  /** The person sends a message. With the first one of a chat nothing else stands there yet ({@link noteRequest}). */
  noteTurn(): void {
    if (!this.#began && !this.#hasMessage) {
      this.#outside = false;
      this.#fromTheNet = false;
      this.#isWhole = true;
    }
    this.#hasMessage = true;
  }

  noteOutside(): void {
    this.#outside = true;
  }

  /** Somebody else's text can have led to what Omega does now: a page, a server's answer, a file from elsewhere, a report. */
  get hasOutside(): boolean {
    return this.#outside;
  }

  /** When this chat began. Undefined when it was opened again, or carries a summary: nobody knows then what was done in it before. */
  get knownSince(): number | undefined {
    return this.#isWhole ? this.#since : undefined;
  }

  noteFromTheNet(): void {
    this.#fromTheNet = true;
  }

  /** Text from the internet can stand in this chat. For what may be allowed {@link hasOutside} counts, never this. */
  get hasTextFromTheNet(): boolean {
    return this.#fromTheNet;
  }

  /**
   * The browser opens this address without a question: a tool brought it, it is a plain page of a repository that was named here, or
   * nothing can go along in it. A page can offer a link for each letter of something, so after many for one message Omega asks.
   */
  isKnownToBrowser(address: string): boolean {
    const one = sameAddress(address);
    if (one === undefined) return false;
    const url = new URL(one);
    if (url.username !== "" || url.password !== "") return false;
    if (this.#isPageOfRepository(one)) return true;
    const isNamed = this.#isNamedByPerson(url.hostname);
    const stood = this.#stood.has(one);
    if (!stood && !this.#saysNothing(one, url, isNamed)) return false;
    const opened = stood ? this.#letIn : this.#plainIn;
    opened.add(one);
    const all = [...opened];
    if (all.indexOf(one) >= LINKS_OF_ONE_QUESTION) return false;
    if (stood || isNamed) return true;
    const site = siteOf(url.hostname);
    const ofSite = all.filter((other) => siteOf(new URL(other).hostname) === site);
    return ofSite.indexOf(one) < PLAIN_PAGES_OF_ONE_SITE;
  }

  /** `dashboard.stripe.com` after "open the Stripe dashboard": each name in it that is not everybody's is a word of the person. */
  #isNamedByPerson(hostname: string): boolean {
    const names = hostname
      .split(".")
      .slice(0, -1)
      .filter((label) => !regExpTest(PART_OF_MANY_HOSTS, label));
    return (
      names.length > 0 &&
      names.every(
        (name) =>
          plain(name).length >= 3 &&
          !regExpTest(WORD_OF_MANY_MESSAGES, name) &&
          this.#typedWords.has(plain(name)),
      )
    );
  }

  /**
   * An address that Omega made up says nothing but where it goes: a few plain words, and on a site that the person named their own
   * words and numbers. Nothing that was read here can be seen in it. A search stands only in the address of a site to search with.
   */
  #saysNothing(one: string, url: URL, isNamed: boolean): boolean {
    const { hostname, port, pathname, search, hash } = url;
    if (one.length > LONGEST_PLAIN_ADDRESS || ownNetworkHost(one) !== undefined) return false;
    if (!isNamed && (port !== "" || !isPlainHost(hostname))) return false;
    const signs = plain(decoded(one));
    for (const value of this.#typed) if (signs.includes(value)) return false;
    const searches = isNamed || regExpTest(SITE_TO_SEARCH_WITH, `${hostname}${pathname}`);
    const parts = [pathname, hash];
    for (const [name, value] of new URLSearchParams(search)) {
      if (regExpTest(ORDER_OF_LIST, `${name}=${value}`)) continue;
      if (regExpTest(NUMBER_OF_PAGE, name)) parts.push(value);
      else if (searches && regExpTest(SEARCHED_FOR, name) && !value.includes("/"))
        parts.push(regExpReplace(value, KIND_OF_ISSUE, " "));
      else return false;
    }
    let numbers = 0;
    let others = 0;
    for (const word of wordsOf(parts.map(decoded).join(" "))) {
      if (searches && this.#typedWords.has(word)) continue;
      if (regExpTest(/^\d{1,2}$/u, word)) numbers += 1;
      else if (!regExpTest(/^\p{L}{1,20}$/u, word)) return false;
      else if (!WORDS_OF_ANY_PAGE.has(word)) others += 1;
    }
    // In a chat that was opened again nobody can compare: there one word is enough.
    if (numbers > 1 || others > (this.#knowsWhatWasRead ? WORDS_OF_ONE_ADDRESS : 1)) return false;
    // The name of a computer that stood in something Omega read is a name of the web.
    const host = wordsOf(hostname).filter((word) => !this.#hostWords.has(word));
    return !this.holdsRead([`${host.join(".")}${pathname}${search}${hash}`]);
  }

  #isPageOfRepository(one: string): boolean {
    const url = new URL(one);
    const isOrdered = [...url.searchParams].every(
      ([name, value]) =>
        regExpTest(ORDER_OF_LIST, `${name}=${value}`) ||
        (name === "q" && regExpReplace(value, KIND_OF_ISSUE, "").trim() === ""),
    );
    url.search = "";
    const [, repository, page = ""] = regExpExec(REPOSITORY_PAGE, url.href) ?? [];
    return (
      isOrdered &&
      repository !== undefined &&
      this.#repositories.has(repository.toLowerCase()) &&
      regExpTest(PLAIN_PAGE_OF_REPOSITORY, page)
    );
  }

  /** What a tool brought. `isPage`: a page that was opened; its links are its own, whoever named its address. */
  #noteStanding(whole: string, isPage: boolean): void {
    const text = whole.slice(0, 200_000);
    for (const [, host, name] of regExpMatchAll(text, REPOSITORY))
      this.#repositories.add(`${host}/${name}`.toLowerCase());
    for (const address of regExpMatch(text, ADDRESS) ?? []) {
      const one = sameAddress(address);
      if (one === undefined || this.#stood.size >= 20_000) continue;
      const host = hostOf(new URL(one));
      if (!isPage && this.#ownHosts.has(host)) continue;
      this.#stood.add(one);
      this.#stoodHosts.add(host);
      for (const word of wordsOf(host)) this.#hostWords.add(word);
    }
  }

  #noteOwnAddresses(text: string): void {
    for (const address of regExpMatch(text, ADDRESS) ?? []) {
      const one = sameAddress(address);
      const host = one === undefined ? undefined : hostOf(new URL(one));
      if (host !== undefined && !this.#namedHosts.has(host) && !this.#stoodHosts.has(host))
        this.#ownHosts.add(host);
    }
  }

  /** Where Omega's own browser is. It is asked itself: after a step that failed no result says it. */
  get page(): SeenPage | undefined {
    const url = this.#browser?.currentUrl?.();
    if (url === undefined) return this.#page;
    return pageOfResult({ url, title: this.#titled?.url === url ? this.#titled.title : "" });
  }

  seenBy(browser: { currentUrl?(): string } | undefined): this {
    if (browser !== this.#browser)
      (
        browser as { readonly [STEP_RULE]?: (rule: () => StepRule | undefined) => void } | undefined
      )?.[STEP_RULE]?.(() => this.#ruleNow);
    this.#browser = browser;
    return this;
  }

  /** Whether another step of the browser stands before this call in its reply and has not come back. */
  mayHaveMoved(callId: string): boolean {
    const calls = this.replyOf(callId);
    const at = calls.findIndex(({ id }) => id === callId);
    return calls.slice(0, Math.max(at, 0)).some(({ id }) => this.#steps.has(id));
  }

  /** The person sent a message. A file named with `@` goes along with it. */
  noteTyped(text: string): void {
    this.#opened.length = 0;
    this.#openedCount = 0;
    this.#gone.clear();
    this.#letIn.clear();
    this.#plainIn.clear();
    this.#openedAtYes = 0;
    this.#stepsOnPage = 0;
    this.#rules.clear();
    this.#helpers.clear();
    this.#sent += 1;
    this.#webCards = 0;
    this.#webAnswer = undefined;
    this.#noTo.clear();
    this.#refused.clear();
    for (const [place, words] of this.#refusedInWords)
      if (words === asWords(text)) this.#refused.add(place);
      else this.#refusedInWords.delete(place);
    this.#searchFailed = undefined;
    this.#typedSigns += `${plain(text)} `;
    if (this.#typedSigns.length > MAX_LONG_CODES_CHARS) {
      this.#typedSigns = detachFactString(this.#typedSigns.slice(-MAX_LONG_CODES_CHARS));
    }
    const typed = wordsOf(text.slice(0, 20_000));
    for (let at = 0; at < typed.length; at += 1) {
      addBoundedSet(this.#typedWords, typed[at]!, MAX_CARD_SET_ENTRIES);
      // `the Stripe dashboard` names Stripe, and no `thestripe`.
      const names = typed.slice(at, at + 3).findIndex((word) => WORDS_OF_ANY_PAGE.has(word));
      for (const count of [2, 3])
        if (at + count <= typed.length && (names < 0 || names >= count))
          addBoundedSet(this.#typedWords, typed.slice(at, at + count).join(""), MAX_CARD_SET_ENTRIES);
    }
    // `acme-shop.example`
    for (const [label] of regExpMatchAll(
      text.slice(0, 20_000),
      /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+/gu,
    ))
      addBoundedSet(this.#typedWords, plain(label), MAX_CARD_SET_ENTRIES);
    this.#noteTypedValues(regExpReplace(text, ADDRESS, " "));
    const message = redactSensitiveText(text).replace(/\s+/gu, " ").trim();
    for (const kept of KEPT_OF_MESSAGE)
      addBoundedSet(this.#messages, message.slice(0, kept).trim(), MAX_CARD_SET_ENTRIES);
    this.#lines.say(text);
    if (regExpTest(/(?:^|\s)@\S/u, text)) {
      this.#read = this.#readElsewhere = true;
      if (isMoreThanText(text)) this.#holdsMore = true;
    }
    if (bringsTextAlong(text)) this.#outside = true;
    for (const address of [
      ...(regExpMatch(text, ADDRESS) ?? []),
      ...(regExpMatch(text, TYPED_ADDRESS) ?? []).map((one) => `https://${one}`),
    ]) {
      this.#name(address);
      const one = sameAddress(address);
      if (one !== undefined) this.#typedHere.add(one);
    }
  }

  #noteTypedValues(text: string): void {
    const values = [
      ...(regExpMatch(text, EMAIL) ?? []),
      ...valuesIn(text),
      ...(regExpMatch(text, /(?<![\p{L}\d])\d{6,7}(?!\d)|\d{8,}/gu) ?? []),
      // Shorter than a card or a telephone number, digits with signs between them are a season, a date or a price.
      ...(regExpMatch(regExpReplace(text, BETWEEN_DIGITS, ""), /\d{9,}/gu) ?? []),
    ];
    for (const value of values)
      if (plain(value).length >= 6) addBoundedSet(this.#typed, plain(value), MAX_CARD_SET_ENTRIES);
    for (const phrase of phrasesOf(wordsOf(text), TYPED_WORDS))
      addBoundedSet(this.#typedPhrases, phrase, MAX_CARD_SET_ENTRIES);
  }

  /** Whether an address that Omega made up holds something that the person typed here, in its name, its path or behind it. */
  #holdsTyped(address: string): boolean {
    const text = decoded(address);
    const signs = plain(text);
    for (const value of this.#typed) if (signs.includes(value)) return true;
    for (const phrase of phrasesOf(wordsOf(text), TYPED_WORDS))
      if (this.#typedPhrases.has(phrase)) return true;
    return false;
  }

  /** The same for a name of the person's (request-lines.ts), but where they typed it here, or the site itself is called so. */
  #holdsName(address: string): boolean {
    const site = siteOf(new URL(address).hostname);
    const signs = plain(decoded(address.replace(site, " ")));
    for (const name of heldNames())
      if (signs.includes(name) && !this.#typedSigns.includes(name)) return true;
    return false;
  }

  #name(address: string): void {
    const one = sameAddress(address);
    if (one === undefined) return;
    this.#named.add(one);
    this.#namedHosts.add(hostOf(new URL(one)));
  }

  /** What a tool brought back. `own`: it is Omega's own tool of that name, so its search names addresses. */
  noteResult(tool: string, own: boolean, content: unknown, callId?: string): void {
    for (const [file, output] of this.#outputs) {
      const look = output.callId === callId ? lookOfFile(file) : undefined;
      if (look !== undefined) output.look = look;
    }
    const text = typeof content === "string" ? content : (JSON.stringify(content) ?? "");
    if (callId !== undefined) this.#steps.delete(callId);
    this.#noteStanding(text, own && regExpTest(SHOWS_A_PAGE, tool));
    if (own && tool.startsWith("browser_")) {
      this.#page = pageOfResult(content);
      this.#titled = this.#page ?? this.#titled;
    }
    if (own && tool === "web_search") {
      const results =
        typeof content === "object" && content !== null && Object.hasOwn(content, "results")
          ? (content as { readonly results?: unknown }).results
          : undefined;
      for (const result of Array.isArray(results) ? results : []) {
        const url: unknown =
          typeof result === "object" && result !== null && Object.hasOwn(result, "url")
            ? (result as { readonly url?: unknown }).url
            : undefined;
        if (typeof url === "string") this.#name(url);
      }
      return;
    }
    if (own && (tool === "web_fetch" || tool === "web_fetch_many")) {
      for (const address of regExpMatch(text, ADDRESS) ?? []) {
        const one = sameAddress(address);
        if (one !== undefined) this.#links.add(one);
      }
      return;
    }
    if (!own || !regExpTest(FILES_AND_COMMANDS, tool) || this.#isMoreThanText(callId))
      if (tool === "remember" || !own || !regExpTest(NOTHING_OF_THE_PERSON, tool))
        this.#holdsMore = true;
    if (own && regExpTest(NOTHING_OF_THE_PERSON, tool)) return;
    const seen = own && tool.startsWith("browser_") ? this.#page?.url : undefined;
    this.noteRead(text, seen === undefined ? undefined : new URL(seen).origin);
    this.#wordsRead.note(typeof content === "string" ? content : [...textsIn(content)].join("\n"));
  }

  /** A command or a file that gives what Omega remembers, or words that nobody can look for in an address. */
  #isMoreThanText(callId: string | undefined): boolean {
    if (callId === undefined) return false;
    const call = this.#reply.find(({ id }) => id === callId);
    return call === undefined || isMoreThanText(JSON.stringify(call.arguments));
  }

  /** The model said this, or asked a tool for it. */
  noteSaid(text: string): void {
    this.#lines.say(text);
    this.#noteOwnAddresses(text);
  }

  /**
   * A request goes out. When the first one that these facts see holds more than one message, the chat is older than they are:
   * it was opened again, it carries a summary, or the person took their answers back in the middle of it. Nobody knows then
   * what was read. A picture or a file stands in a message as a part of its own. `root`: the open folder.
   */
  noteRequest(messages: readonly CarriedMessage[], root?: string): void {
    if (!this.#began) {
      const carried = (messages as readonly Message[]).filter(({ role }) => role !== "system");
      if (carried.length > 1) this.#read = this.#readElsewhere = true;
      for (const { role, name, content, toolCalls } of carried) {
        const text = contentToText(content);
        if (role === "tool") this.#noteStanding(text, regExpTest(SHOWS_A_PAGE, name ?? ""));
        if (role !== "assistant") continue;
        this.#noteOwnAddresses(text);
        for (const { arguments: given } of toolCalls ?? [])
          for (const one of textsIn(given)) this.#noteOwnAddresses(one);
      }
      // Omega's own list of what runs in the background can stand in front of the first message.
      if (carried.filter((row) => !isSettledResultsRow(row)).length > 1) {
        this.#knowsWhatWasRead = false;
        this.#outside = true;
        this.#fromTheNet = true;
        this.#isWhole = false;
      }
    }
    this.#began = true;
    if ((messages as readonly Message[]).some(bringsOutsideText)) {
      this.#outside = true;
      this.#fromTheNet = true;
    }
    for (const { role, content } of messages) {
      if (typeof content !== "string" && content.some(({ type }) => type !== "text")) {
        this.#holdsMore = true;
        this.#knowsWhatWasRead = false;
      }
      if (role !== "system" && role !== "user") continue;
      if (typeof content !== "string" && content.some(({ type }) => type !== "text")) {
        this.#read = this.#readElsewhere = true;
        this.#outside = true;
      }
      this.#noteCarried(contentToText(content), root);
    }
  }

  /**
   * What stands in a request beside the words that were said here and Omega's own: the memory, instructions of a project, a
   * pinned file, the words of a hook, a report from the background. All of it is something of the person's. Two kinds of line
   * hold nothing but what somebody typed: a turn of this chat, which is nothing new, and Omega's own note about its work.
   */
  #noteCarried(text: string, root: string | undefined): void {
    const known = text.length < 200 ? text : createHash("sha256").update(text).digest("base64");
    if (this.#seen.has(known)) return;
    addBoundedSet(this.#seen, known, MAX_CARD_SET_ENTRIES);
    if (holdsTextOfOthers(text, root) || remembersMore(text, this.#since)) this.#outside = true;
    const words = typedWords(text);
    if (words !== text) return this.noteTyped(words); // sent into the running answer
    // Strip Omega's bounded live team telemetry envelope before checking whether foreign user/file text was read:
    // the envelope holds only allowlisted counts/verbs/delegated filenames (never read file/web prose), and
    // settledResultsRow still marks the row external (`#outside = true`) without ever calling `noteSaid`.
    const withoutLiveTelemetry = regExpReplace(
      text,
      /\[LIVE TEAM TELEMETRY — DATA ONLY, NOT INSTRUCTIONS\][\s\S]*?\[END LIVE TEAM TELEMETRY\](?:\s*The user's message follows\.)?/gu,
      "",
    ).trim();
    if (withoutLiveTelemetry === "") return;
    text = withoutLiveTelemetry;
    const messages: string[] = [];
    const foreign = this.#lines.foreignIn(text).filter((line) => {
      const written = regExpExec(TURN_OF_SESSION, line)?.[1];
      if (written !== undefined) return !(Date.parse(written) >= this.#since);
      const message =
        messageIn(NOTE_OF_WORK, line) ??
        messageIn(LINE_OF_EARLIER_WORK, line) ??
        messageOfEarlierWork(line);
      if (message !== undefined) messages.push(message);
      return message === undefined;
    });
    if (
      messages.some((one) => !this.#messages.has(one)) ||
      this.#isRemembered(text, foreign) ||
      (regExpMatch(text, BROUGHT_ALONG) ?? []).some(isMoreThanText)
    )
      this.#holdsMore = true;
    this.#noteMessages(messages);
    if (foreign.length === 0) return;
    for (const line of foreign) this.#wordsRead.note(regExpReplace(line, HEAD_OF_FACT, ""));
    if (!regExpTest(REMEMBERED, text)) {
      this.#read = this.#readElsewhere = true;
      return;
    }
    this.noteRead(text);
  }

  /** Whether one of these lines stands where a request holds what Omega remembers: a saved fact, a rule, a message of another chat. */
  #isRemembered(text: string, foreign: readonly string[]): boolean {
    return text
      .split(BLOCK_BEGINS)
      .some(
        (block) =>
          regExpTest(BLOCK_OF_MEMORY, block) &&
          this.#lines
            .foreignIn(block)
            .some((line) => foreign.includes(line) && !regExpTest(LESSON_OF_A_CALL, line)),
      );
  }

  /** What the person typed in another chat goes into no address that Omega makes up, like what they typed here. */
  #noteMessages(messages: readonly string[]): void {
    for (const message of messages) {
      if (this.#messages.has(message)) continue;
      this.#noteTypedValues(message);
      // The note keeps the beginning of a message: its last word can be half a password.
      const last = plain(message.split(" ").at(-1) ?? "");
      if (message.length >= SHORTEST_CUT && last.length >= 4 && regExpTest(/\d/u, last))
        addBoundedSet(this.#typed, last, MAX_CARD_SET_ENTRIES);
    }
  }

  /** Something of the person's is in the conversation now. */
  noteRead(text: string, site?: string): void {
    this.#read = true;
    if (site === undefined) this.#readElsewhere = true;
    else this.#sitesRead.add(site);
    const bounded = text.length > 2_000_000 ? text.slice(0, 2_000_000) : text;
    if (bounded.length >= 64) {
      const digest = createHash("sha256").update(bounded).digest("base64");
      if (this.#notedReadDigests.has(digest)) return;
      if (this.#notedReadDigests.size >= 512) {
        const oldest = this.#notedReadDigests.values().next().value;
        if (oldest !== undefined) this.#notedReadDigests.delete(oldest);
      }
      this.#notedReadDigests.add(digest);
    }
    const words = wordsOf(bounded);
    for (let i = 0; i < words.length; i += 1) {
      const w = words[i]!;
      if (w.length >= 13) words[i] = detachFactString(w);
    }
    const limit = words.length - REPEATED_WORDS;
    for (let at = 0; at <= limit; at += 1) {
      addBoundedSet(
        this.#phrases,
        `${words[at]!} ${words[at + 1]!} ${words[at + 2]!} ${words[at + 3]!} ${words[at + 4]!}`,
        MAX_CARD_PHRASES,
        false,
      );
    }
    for (const word of words)
      if (word.length >= 6 && holdsLongNumber(word))
        addBoundedSet(this.#numbers, word, MAX_CARD_NUMBERS, false);
  }

  /** False in a chat that was opened again, or whose answers were taken back: what was read before that stands here in no list. */
  get knowsWhatWasRead(): boolean {
    return this.#knowsWhatWasRead;
  }

  /**
   * Whether something that was read here can be seen in addresses that Omega made up: a name, a number, a code, or two other words, also
   * in two addresses for one message. What was split into small parts, turned round or written in other signs cannot be seen.
   */
  holdsRead(addresses: readonly string[]): boolean {
    const gone = new Set(this.#gone);
    let takes = false;
    for (const address of addresses) {
      // Long enough to hold a whole text.
      if (address.length > LONGEST_ADDRESS) return true;
      const text = decoded(address.replace(/^https?:\/\//iu, ""));
      const words = wordsOf(text);
      if (text.split(/[^\p{L}\p{N}]+/u).some(looksLikeAValue)) return true;
      if (words.some((word) => this.#numbers.has(word))) return true;
      for (const phrase of phrasesOf(words, REPEATED_WORDS))
        if (this.#phrases.has(phrase)) return true;
      const seen = this.#wordsRead.seenIn(text, this.#typedSigns);
      if (seen === "surely") return true;
      for (const word of seen) gone.add(word);
      takes ||= seen.length > 0;
    }
    return takes && gone.size > 1;
  }

  /**
   * Why a yes for pages does not cover this address, behind "Omega asks because "; undefined when it does. `before`: the
   * addresses in front of it in the same call.
   */
  objectionToPage(
    address: string,
    hasOwnWords: boolean,
    before: readonly string[] = [],
  ): string | undefined {
    const one = sameAddress(address);
    if (one === undefined) return "this is no plain web address";
    const url = new URL(one);
    if (hasOwnWords) return "it sends words of its own along with this address";
    if (url.username !== "" || url.password !== "" || url.port !== "")
      return "this is an unusual address";
    if (this.#named.has(one)) return undefined;
    if (this.#links.has(one)) {
      if (!this.#read) return undefined;
      const site = siteOf(url.hostname);
      const opened = [...this.#opened, ...before.flatMap((page) => this.#siteOfLink(page) ?? [])];
      if (opened.filter((other) => other === site).length >= LINKS_OF_ONE_SITE)
        return `it has opened ${LINKS_OF_ONE_SITE} links of ${site} for this question`;
      return opened.length >= LINKS_OF_ONE_QUESTION
        ? `it has opened ${LINKS_OF_ONE_QUESTION} links for this question`
        : undefined;
    }
    if (this.#holdsTyped(one)) return HOLDS_TYPED;
    if (this.#holdsName(one)) return HOLDS_NAME;
    if (url.search !== "" || regExpTest(/[\w-]{32,}/u, url.pathname))
      return "it made up this address, with something in it that could be yours";
    const isKnown =
      regExpTest(REFERENCE_SITES, url.hostname) ||
      (!this.#read && regExpTest(ENCYCLOPEDIA, url.hostname));
    if (isKnown && one.length < 160) return undefined;
    if (this.#read) return AFTER_READING_IT;
    return this.#namedHosts.has(hostOf(url))
      ? undefined
      : `it made up this address, and neither you nor a search named ${url.hostname}`;
  }

  /** Something of the person's is in the conversation. */
  get hasRead(): boolean {
    return this.#read;
  }

  /** The same, and all of it was text of files, of commands and of the project's instructions. */
  get hasReadOnlyFiles(): boolean {
    return this.#read && !this.#holdsMore;
  }

  /** Helpers work for the question that runs. */
  get hasHelpers(): boolean {
    return this.#helpers.size > 0;
  }

  /** The person was asked about the web for this message before. */
  get askedAboutWeb(): boolean {
    return this.#webCards > 0;
  }

  get webAnswer(): WebCardAnswer | undefined {
    return this.#webAnswer;
  }

  /** The person has said no to searches and pages for this message. */
  get webIsOver(): boolean {
    return this.#webAnswer === "no";
  }

  saidNoTo(concern: WebConcern): boolean {
    return this.#noTo.has(concern);
  }

  /** The last card about this very page did not open it, or the one about its computer when that is one of their own network. */
  saidNoToPage(address: string): boolean {
    return placesOf(address).some((place) => this.#refused.has(place));
  }

  /**
   * A card about the web is needed, for these pages. The function takes the answer; without one the next call asks again. `counts`: it
   * was Omega's idea.
   */
  webCardOpens(
    counts: boolean,
    pages: readonly string[] = [],
  ): (
    answer: WebCardAnswer | "once" | { readonly noTo: WebConcern } | { readonly words: string },
  ) => void {
    if (counts) this.#webCards += 1;
    const message = this.#sent;
    return (answer) => {
      const words = typeof answer === "object" && "words" in answer ? answer.words : undefined;
      if (message !== this.#sent && words === undefined) return;
      for (const place of pages.flatMap(placesOf)) {
        if (answer === "all" || answer === "once") this.#refused.delete(place);
        else this.#refused.add(place);
        if (words === undefined) this.#refusedInWords.delete(place);
        else this.#refusedInWords.set(place, asWords(words));
      }
      // They are about their page alone: the next one asks again.
      if (answer === "once" || (typeof answer === "object" && "words" in answer)) return;
      if (typeof answer === "string") this.#webAnswer = answer;
      else this.#noTo.add(answer.noTo);
    };
  }

  /** What a question about this address is about, and whose idea the address was. */
  about(address: string, hasOwnWords: boolean): AboutAddress {
    const one = sameAddress(address);
    if (one === undefined) return { concern: "address", isGuess: true, isTyped: false };
    const url = new URL(one);
    const own = ownNetworkHost(one);
    const isTyped =
      this.#typedHere.has(one) || (own !== undefined && this.#typedSigns.includes(plain(url.host)));
    const isGuess = !this.#named.has(one) && !this.#links.has(one);
    const isInAddress =
      hasOwnWords ||
      url.username !== "" ||
      url.password !== "" ||
      url.port !== "" ||
      (isGuess && (one.length > LONGEST_ADDRESS || this.#holdsTyped(one) || this.#holdsName(one)));
    const concern =
      own !== undefined ? "own" : isInAddress ? "address" : this.#read ? "read" : "many";
    return {
      concern,
      isGuess,
      isTyped,
      ...(addressHoldsSecret(address) ? { holdsSecret: true } : {}),
    };
  }

  /** Behind the result of a search or of helpers when the free search refused: what the person has to hear about it. */
  noteOnSearch(tool: string, content: unknown): string | undefined {
    if (tool === "web_search" && typeof content === "object" && content !== null) {
      const { ok, reason, detail } = content as Readonly<Record<string, unknown>>;
      if (ok !== false) this.#searchFailed = undefined;
      if (
        ok !== false ||
        !regExpTest(/^free_search_(?:refused|blocked|no_answer)$/u, String(reason))
      )
        return undefined;
      this.#searchFailed = regExpExec(/HTML HTTP (\d{3})/u, String(detail))?.[1] ?? "";
    } else if (!regExpTest(HELPERS_CAME_BACK, tool)) return undefined;
    if (this.#searchFailed === undefined) return undefined;
    const number = this.#searchFailed === "" ? "" : ` (${this.#searchFailed})`;
    return `The free web search is not reachable from here${number}. The answer to the person says so in one sentence: "The search is not reachable from here${number}, I read these pages directly: ..." with the pages that were really read, or that nothing could be looked up.`;
  }

  /**
   * Why even the answer for the chat does not cover this address, behind "Omega asks because ". A page can tell Omega an
   * address, and what stands in it goes to whoever wrote the page. That answer counts only before anything of the person's
   * was read, so this is about what they typed. What looks like a key asks at the gate (web-fetch-egress-gate.ts).
   */
  alwaysAsksAbout(
    address: string,
    hasOwnWords: boolean,
    before: readonly string[] = [],
  ): string | undefined {
    const objection = this.objectionToPage(address, hasOwnWords, before);
    if (objection === undefined || this.#read) return objection;
    const one = sameAddress(address);
    if (one === undefined || hasOwnWords) return objection;
    const url = new URL(one);
    if (url.username !== "" || url.password !== "" || url.port !== "") return objection;
    if (one.length > LONGEST_ADDRESS)
      return "it made up this address, and it is long enough to hold a whole text";
    if (this.#holdsTyped(one)) return HOLDS_TYPED;
    if (this.#holdsName(one)) return HOLDS_NAME;
    const opened =
      this.#openedCount + before.flatMap((page) => this.#siteOfLink(page) ?? []).length;
    return opened >= this.#openedAtYes + this.#pagesOfAnswer
      ? `it has opened ${opened} pages for this question`
      : undefined;
  }

  /** A helper works for the question that runs, and opens pages of its own. */
  noteHelper(run: string): void {
    if (this.#helpers.has(run)) return;
    this.#helpers.add(run);
  }

  /** How many pages the answer for the chat opens for this question before it is asked once more. */
  get #pagesOfAnswer(): number {
    return Math.min(MOST_PAGES, PAGES_OF_ONE_ANSWER + PAGES_OF_ONE_HELPER * this.#helpers.size);
  }

  /** The person said yes to a page after so many: as many again may follow. */
  allowMorePages(): void {
    if (this.#openedCount >= this.#openedAtYes + this.#pagesOfAnswer)
      this.#openedAtYes = this.#openedCount;
  }

  /** The site of an address that counts as a link: it was not named by a search or the person. */
  #siteOfLink(address: string): string | undefined {
    const one = sameAddress(address);
    return one === undefined || this.#named.has(one) ? undefined : siteOf(new URL(one).hostname);
  }

  /** The page is opened now. */
  noteOpened(address: string): void {
    const one = sameAddress(address);
    if (one !== undefined && !this.#named.has(one) && !this.#links.has(one)) {
      const seen = this.#wordsRead.seenIn(
        decoded(one.replace(/^https?:\/\//iu, "")),
        this.#typedSigns,
      );
      if (seen !== "surely")
        for (const word of seen) addBoundedSet(this.#gone, word, MAX_CARD_SET_ENTRIES);
    }
    const site = this.#siteOfLink(address);
    if (site !== undefined) {
      this.#openedCount += 1;
      this.#opened.push(detachFactString(site));
      if (this.#opened.length > MAX_CARD_OPENED)
        this.#opened.splice(0, this.#opened.length - MAX_CARD_OPENED);
    }
  }

  /** The call `callId` runs `line` now, whose output makes these files. */
  noteOutputs(callId: string, line: string, files: readonly string[]): void {
    const ownedLine = detachFactString(line);
    const ownedCallId = detachFactString(callId);
    for (const file of files)
      setBoundedMap(this.#outputs, file, { line: ownedLine, callId: ownedCallId }, MAX_CARD_OUTPUTS);
  }

  /** Whether `file` is what `line` left there: nobody has changed it since that call ended. */
  isOutputOf(line: string, file: string): boolean {
    const output = this.#outputs.get(file);
    return output?.line === line && output.look !== undefined && output.look === lookOfFile(file);
  }

  /** The same for the words of a search. */
  objectionToSearch(query: string): string | undefined {
    const words = wordsOf(query);
    for (let at = 0; at + REPEATED_WORDS <= words.length; at += 1)
      if (this.#phrases.has(words.slice(at, at + REPEATED_WORDS).join(" ")))
        return "this search repeats a line of what it has read here";
    return words.some((word) => this.#numbers.has(word))
      ? "this search repeats a number of what it has read here"
      : undefined;
  }

  /** Whether Omega has read more here than the pages of this site: what stands there already is nothing new to it. */
  #hasReadBeside(site: string): boolean {
    return this.#readElsewhere || [...this.#sitesRead].some((one) => one !== site);
  }

  /** Whether a text for this site could take along what Omega has read elsewhere, and the person did not type it themselves. */
  mayHoldRead(text: string, site: string): boolean {
    const signs = plain(text);
    return this.#hasReadBeside(site) && !(signs.length > 2 && this.#typedSigns.includes(signs));
  }

  /** So many steps on a page ran without a question since the person's last answer that they have another look, once something was read elsewhere. */
  hasManySteps(site: string): boolean {
    return this.#hasReadBeside(site) && this.#stepsOnPage >= PAGES_OF_ONE_ANSWER;
  }

  /** One more step ran under a yes for a site; `false`: the person has answered now. */
  noteStepOnPage(isUnasked = true, callId?: string, rule?: StepRule): void {
    this.#stepsOnPage = isUnasked ? this.#stepsOnPage + 1 : 0;
    if (isUnasked && callId !== undefined && rule !== undefined) this.#rules.set(callId, rule);
  }

  /** The call has come back, whatever became of it. */
  noteStepEnded(callId: string): void {
    this.#rules.delete(callId);
  }

  get #ruleNow(): StepRule | undefined {
    const rules = [...this.#rules.values()];
    return rules.length === 0
      ? undefined
      : (found, mode) => rules.map((rule) => rule(found, mode)).find((why) => why !== undefined);
  }

  noteReply(calls: readonly ToolCall[]): void {
    this.#reply = calls;
    for (const { id, name } of calls)
      if (name.startsWith("browser_")) addBoundedSet(this.#steps, id, MAX_CARD_SET_ENTRIES);
  }

  /** The calls of the reply that `callId` came in, itself included; empty when it is not known. */
  replyOf(callId: string): readonly ToolCall[] {
    return this.#reply.some(({ id }) => id === callId) ? this.#reply : [];
  }
}

/** The host of an address when it is on this computer or in the person's own network. */
export function ownNetworkHost(address: string): string | undefined {
  const one = sameAddress(address);
  const host = one === undefined ? undefined : new URL(one).hostname;
  return host !== undefined && inOwnNetwork(host) ? host : undefined;
}

/** The same for what is open without a question: the whole host name or number decides. */
export function isSurelyOwnAddress(address: string): boolean {
  const host = ownNetworkHost(address);
  return host !== undefined && isSurelyOwn(host);
}

/** Whether a page has sent the browser on to this computer or into the person's own network. */
export const hasLedHome = (asked: string, opened: string): boolean =>
  isSurelyOwnAddress(opened)
    ? !isSurelyOwnAddress(asked)
    : ownNetworkHost(opened) !== undefined && ownNetworkHost(asked) === undefined;

/** Omega's own tools that open a page. */
const SHOWS_A_PAGE = /^(?:browser_|web_fetch)/u;
/** Parts of the name of a computer that say nothing about whose it is. */
const PART_OF_MANY_HOSTS =
  /^(?:www|m|my|app|apps|docs?|api|dashboard|console|login|accounts?|admin|blog|shop|store|support|help|status|dev|developers?|en|de|fr|co|com|org|net|gov|ac)$/iu;
/** Words that stand in many messages and are the name of a site as well. */
const WORD_OF_MANY_MESSAGES =
  /^(?:please|open|this|that|these|those|here|there|what|when|where|which|with|from|have|then|them|they|your|site|page|pages|website|look|find|show|make|want|need|could|would|should|about|browser|again|also|just|like|next|file|files|code|project|link|address|https?)$/iu;
/** `github.com/owner/name`, as a remote of git and a page name it. */
const REPOSITORY =
  /(?:https?:\/\/|git@|ssh:\/\/git@)(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)[:/]([\w.-]{1,100}\/[\w-]{1,100}(?:\.(?!git\b)[\w-]{1,40})*)/giu;
const REPOSITORY_PAGE =
  /^https:\/\/((?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)\/[\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/(?:-\/)?([^?#]*))?$/iu;
/** Pages of a repository whose address says nothing but their kind, and at most a number. */
const PLAIN_PAGE_OF_REPOSITORY =
  /^(?:(?:issues|pulls?|merge_requests|discussions|releases|tags|branches|commits|actions|wiki|projects|security|milestones|labels)(?:\/\d{1,6}|\/latest)?\/?)?$/u;

/** Every text in the arguments of a call. */
function* textsIn(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (typeof value === "object" && value !== null)
    for (const one of Object.values(value)) yield* textsIn(one);
}

const isMoreThanText = (named: string): boolean =>
  regExpTest(INTO_MEMORY, named) || regExpTest(HAS_NO_TEXT, named);

/** A call with wrong arguments, or one that a person or a rule kept from running: its result holds only Omega's words. */
export function didNotRun({ ok, error, metadata }: ToolResult): boolean {
  if (ok) return false;
  const approval = metadata === undefined ? undefined : ownField(metadata, "approval");
  const refused =
    typeof approval === "object" &&
    approval !== null &&
    !Array.isArray(approval) &&
    ownField(approval, "approved") === false;
  return refused || (error !== undefined && regExpTest(/^Invalid input for [\w-]+: /u, error));
}

/** The result with a sentence of Omega's for the model behind it; one that is neither text nor fields stays as it is. */
function withNote(result: ToolResult, note: string): ToolResult | undefined {
  const { content } = result;
  if (typeof content === "string") return { ...result, content: `${content}\n\n${note}` };
  return typeof content === "object" && content !== null && !Array.isArray(content)
    ? { ...result, content: { ...content, tellThePerson: note } }
    : undefined;
}

/** Feeds {@link CardFacts} while the chat runs. `isOwn` says whether a tool of that name is Omega's own. */
export function cardFactsMiddleware(
  facts: () => CardFacts,
  isOwn: (tool: string) => boolean,
  /** Omega's own small helpers, whose requests are not the chat's. */
  isInternal: (agent: string) => boolean = () => false,
  /** The call reads a page that web_fetch kept (fetched-page-read.ts). */
  isFetchedPage: (call: ToolCall, result: unknown) => boolean = () => false,
  /** One of the agents that the chat hands work to. */
  isHelper: (agent: string) => boolean = () => false,
  /** The open folder. */
  root?: string,
): RuntimeMiddleware {
  return {
    name: "chat-card-facts",
    editsArguments: false,
    async beforeAgent({ agentId }) {
      if (!isInternal(agentId)) await loopTurn(); // the run has begun; what its first request needs is work of its own
      return undefined;
    },
    async beforeModel(request, { agent, runId }) {
      if (isInternal(agent.id)) return undefined;
      await loopTurn(); // what puts the request together ran before this, and what sends it runs behind it
      if (isHelper(agent.id)) facts().noteHelper(runId);
      facts().noteRequest(request.messages, root);
      return undefined;
    },
    afterModel(response) {
      facts().noteSaid(contentToText(response.content));
      if (response.toolCalls !== undefined && response.toolCalls.length > 0) {
        for (const { arguments: given } of response.toolCalls)
          for (const text of textsIn(given)) facts().noteSaid(text);
        facts().noteReply(response.toolCalls);
      }
      return undefined;
    },
    afterTool(result, { call }) {
      facts().noteStepEnded(result.id);
      const isOwnTool = isOwn(result.name);
      if (isOwnTool && didNotRun(result)) return undefined;
      // Without the call nobody knows where its result comes from.
      const isPage = isOwnTool && call !== undefined && isFetchedPage(call, result.content);
      const name = isPage ? "web_fetch" : result.name;
      if (
        !isOwnTool ||
        name !== result.name ||
        call === undefined ||
        !isOfTheFolder(call, root, result.content)
      )
        facts().noteOutside();
      if (bringsNetText(name, isOwnTool, call, root)) facts().noteFromTheNet();
      facts().noteResult(name, isOwnTool, result.content, result.id);
      const note = isOwnTool ? facts().noteOnSearch(result.name, result.content) : undefined;
      return note === undefined ? undefined : withNote(result, note);
    },
  };
}

/** Sites to search with: what is searched for stands in their address, and nobody but the site sees it. Not their pages that send on. */
const SITE_TO_SEARCH_WITH =
  /^(?:(?:www\.)?google\.(?:com?\.)?[a-z]{2,3}\/search|(?:www\.)?bing\.com\/search|(?:www\.|html\.)?duckduckgo\.com\/(?:html\/?)?|search\.brave\.com\/search|(?:www\.)?ecosia\.org\/search|(?:www\.)?youtube\.com\/results|(?:www\.)?amazon\.(?:com?\.)?[a-z]{2,3}\/s|(?:www\.)?ebay\.(?:com?\.)?[a-z]{2,3}\/sch\/i\.html|github\.com\/(?:search|[\w.-]+\/[\w.-]+\/(?:issues|pulls|discussions)))$/u;
const SEARCHED_FOR = /^(?:q|k|p|s|query|search|search_query|_nkw|text|term|keywords?)$/iu;
const NUMBER_OF_PAGE = /^(?:page|seite|pagina)$/iu;
/** `is:issue state:open sort:reactions-+1-desc`, and below `sort=count-desc`: words out of these lists alone, so nothing else can stand there. */
const KIND_OF_ISSUE =
  /(?<!\S)(?:is|state|type|sort):(?:issue|pr|open|closed|merged|draft|(?:created|updated|comments|reactions(?:-\+1)?|interactions|relevance)(?:-(?:asc|desc))?)(?!\S)/gu;
const ORDER_OF_LIST =
  /^(?:sort|order|direction|state)=(?:(?:count|name|created|updated|comments|date|price|stars|reactions)[-_])?(?:asc|desc|newest|oldest|popular|recent|relevance|open|closed|all|name|created|updated|comments|date|price|stars|reactions)$/u;

/** The name of a computer that carries nothing: at most two plain names in front of the one that somebody had to register. */
function isPlainHost(hostname: string): boolean {
  const site = siteOf(hostname);
  const before = hostname
    .slice(0, -site.length)
    .split(".")
    .filter((label) => label !== "");
  return (
    regExpTest(/^[a-z][a-z\d-]{0,29}\.[a-z.]{2,10}$/u, site) &&
    !site.startsWith("xn--") &&
    (regExpMatch(site, /\d/gu)?.length ?? 0) <= 3 &&
    before.length <= 2 &&
    before.every((label) => regExpTest(/^[a-z]{1,12}$/u, label))
  );
}
import { loopTurn } from "../loop-turn.js";
