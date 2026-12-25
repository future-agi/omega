/**
 * Commands that open a form, a card or a sign-in, and the text that comes together with them.
 *
 * A form is on screen once React has drawn it, and the keys pressed after that are for it. What was typed before
 * that is for nobody yet, so the box takes nothing more after such a command until the App has seen what the command
 * did ({@link createFormInputHold}). Then it goes to the box, and no Enter that came with it sends it. Text with the
 * shape of a key goes to no box ({@link keysIn}). In a terminal that is not known to mark pastes the command waits in
 * the box for its own Enter ({@link cutAfterFormCommand}), and the text goes below it in the same way.
 */

import { regExpReplace, regExpTest } from "../../own-fields.js";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { afterWaitingKeys, createReadingClock } from "./reading-clock.js";
import { resolveTuiSlash, type TuiSlashAction } from "./slash.js";
import { terminalInputCount } from "./terminal-input-guard.js";

/** `opens`: it can open a form, maybe after a while. `may-open`: it opens one at once, or none. */
export type FormOpening = "opens" | "may-open";

type Kind = TuiSlashAction["kind"];
/** `secret`: like `opens`, and what it asks for can be a secret. `may-ask-secret`: the same for `may-open`. */
type Opening = FormOpening | "secret" | "may-ask-secret" | undefined;
type Rule<K extends Kind> =
  Opening | ((action: Extract<TuiSlashAction, { readonly kind: K }>) => Opening);

const withoutName = (action: { readonly name?: string }): Opening =>
  action.name === undefined ? "opens" : undefined;

/** Backend commands that ask for a line of text in the chat (`withControlPrompt`). */
const askingBackendCommand = (name: string, argument: string | undefined): Opening => {
  if (name === "/setup" || name === "/onboarding") return "secret";
  // With nothing behind them they answer with a text, and what comes next can be the key all the same.
  if (name === "/connect" || (name === "/mcp" && argument === "key")) return "secret";
  return name === "/cd" ? "opens" : undefined;
};

/** Every command of the full-screen chat. A new one does not compile until it is said here what it opens. */
const OPENS: { readonly [K in Kind]: Rule<K> } = {
  // A model whose provider has no key yet opens the key field.
  modelPicker: (action) => (action.query === undefined ? "secret" : "may-ask-secret"),
  modelRegistry: "may-ask-secret",
  onboarding: "secret",
  sessions: "opens",
  manage: "opens",
  continueTurn: "opens",
  theme: withoutName,
  skin: withoutName,
  indicator: withoutName,
  processes: "opens",
  login: "secret",
  credits: "opens",
  subscribe: "opens",
  migrate: "opens",
  tools: "opens",
  diff: "opens",
  mcpAdd: "secret",
  mcpTools: "opens",
  logout: "opens",
  mcpKey: "secret",
  secret: "secret",
  trust: (action) => (action.reset === true ? undefined : "opens"),
  passthrough: ({ text }) => {
    const [name = "", argument] = text.trim().toLowerCase().split(/\s+/u);
    return askingBackendCommand(name, argument);
  },
  help: undefined,
  features: undefined,
  clear: undefined,
  newSession: undefined,
  exit: undefined,
  interrupt: undefined,
  pauseTurn: undefined,
  verbosity: undefined,
  verbosityStatus: undefined,
  focus: undefined,
  resumeSession: undefined,
  transcriptRewrite: undefined,
  keys: undefined,
  vim: undefined,
  hardwareCursor: undefined,
  motion: undefined,
  access: undefined,
  accessStatus: undefined,
  keymapConfig: undefined,
  workflowMode: undefined,
  societyMode: undefined,
  talk: undefined,
  memory: undefined,
  memorySearch: undefined,
  remember: undefined,
  forget: undefined,
  correction: undefined,
  skills: undefined,
  societyConfig: undefined,
  societyMemberCopies: undefined,
  overview: undefined,
  mode: undefined,
  browserMode: undefined,
  mcpReconnect: undefined,
  mcpToggle: undefined,
  mcpTrust: undefined,
  schedule: undefined,
  import: undefined,
  undo: undefined,
  redo: undefined,
  usage: ({ command }) => (command === "/secret" ? "secret" : undefined),
};

function openingOf(line: string): Opening {
  if (!line.trimStart().startsWith("/")) return undefined;
  const action = resolveTuiSlash(line);
  const rule = OPENS[action.kind] as Rule<never>;
  return typeof rule === "function" ? (rule as (action: TuiSlashAction) => Opening)(action) : rule;
}

/** Can this line, sent from the message box, open a form? */
export function formOpening(line: string): FormOpening | undefined {
  const opening = openingOf(line);
  if (opening === "secret") return "opens";
  return opening === "may-ask-secret" ? "may-open" : opening;
}

/** The commands after which text waits for a second Enter ({@link EarlyText}); their other names count too. */
export function waitsForSecondEnter(line: string): boolean {
  if (!line.trimStart().startsWith("/")) return false;
  const action = resolveTuiSlash(line);
  if (action.kind === "passthrough") return /^\/setup(?:\s|$)/iu.test(action.text.trim());
  return action.kind === "login" || action.kind === "tools";
}

/** Can this line lead to a question whose answer is a secret? */
export function asksForSecret(line: string): boolean {
  const opening = openingOf(line);
  return opening === "secret" || opening === "may-ask-secret";
}

/** Does this line open a field for one secret, so that nothing else can be meant for it? */
function asksOnlyForSecret(line: string): boolean {
  if (!line.trimStart().startsWith("/")) return false;
  const { kind } = resolveTuiSlash(line);
  return kind === "secret" || kind === "mcpKey";
}

/**
 * Does this line ask for a key as such? What is typed after it is for its field. In a terminal that is not known to mark
 * pastes it runs at its Enter as well: waiting for more of a paste would put the first letters of the key elsewhere.
 */
export function asksForKeyAtOnce(line: string): boolean {
  if (!line.trimStart().startsWith("/")) return false;
  const action = resolveTuiSlash(line);
  if (action.kind === "modelRegistry")
    return action.argv[0] === "providers" && /^(?:add|rotate)$/u.test(action.argv[1] ?? "");
  // `/model <name>` opens the key field of a provider that has no key; `/setup` and `/connect <name>` lead to one.
  if (action.kind === "modelPicker") return action.query !== undefined;
  if (action.kind === "passthrough") return openingOf(line) === "secret";
  return action.kind === "login" || asksOnlyForSecret(line);
}

/** The provider or app that `/connect <name>` names, when the line has nothing else in it. */
export const connectTarget = (line: string): string | undefined =>
  /^\/connect\s+([a-z\d][\w.-]*)\s*$/iu.exec(line.trim())?.[1];

/** `/setup` and its other name with nothing behind them. They answer with a text and open no field. */
export const isPlainSetup = (line: string): boolean =>
  /^\/(?:setup|onboarding)$/iu.test(line.trim());

const KEY_START = /^(?:sk|pk|rk|whsec|ghp|gho|glpat|hf|gsk|xai|nvapi|csk|fw|tvly|r8|pplx)[-_]/iu;
/** A key can look like these too. Alone it counts as one; in a sentence it is a session, a commit or a trace. */
const ID = /^(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{32,40})$/iu;
/** The same while it is still being typed: a commit has up to 40 characters, and a run's id begins with the time. */
const PART_OF_ID = /^(?:(?:0x)?[\da-f]{1,40}|(?:0x)?[\dA-F]{1,40}|0[\dA-HJKMNP-TV-Z]{1,25})$/u;

function changes(run: string, classes: readonly RegExp[]): number {
  const kinds = Array.from(run, (char) => classes.findIndex((one) => one.test(char)));
  return kinds.filter((kind, at) => at > 0 && kind !== kinds[at - 1]).length;
}

/** Letters and digits in an order that no word, name or date has. */
function isRandom(run: string, least: number): boolean {
  if (run.length < least || !/\d/u.test(run) || !/[A-Za-z]/u.test(run)) return false;
  if (regExpTest(PART_OF_ID, run)) return false;
  if (changes(run, [/\d/u]) >= 4) return true;
  return run.length >= 20 && changes(run, [/\d/u, /[a-z]/u, /[A-Z]/u]) / run.length >= 0.42;
}

/** Has this word an order of letters and digits as a key has it? A path, a link, a branch, a commit and a long word have not. */
function isRandomWord(word: string): boolean {
  if (word.includes("://")) return false;
  // A path has a slash as well; a key with one is 40 characters of base64.
  if (word.includes("/"))
    return /^[\w/+]{40}$/u.test(word) && isRandom(word.replace(/\W/gu, ""), 30);
  const runs = word.split(/[^A-Za-z\d]+/u);
  return runs.some((run) => isRandom(run, regExpTest(KEY_START, word) ? 12 : 16));
}

/** The words that begin as a key does. That is all the first screen can see: it starts without @omega/core. */
const maskKeyStarts = (text: string): string =>
  regExpReplace(text, /\S{20,}/gu, (word) => (regExpTest(KEY_START, word) ? "[redacted]" : word));
let maskSecrets = maskKeyStarts;

/** The App brings the rules of @omega/core for a secret in a text. All boxes use them from then on. */
export function maskSecretsWith(mask: (text: string) => string): void {
  maskSecrets = mask;
}

/** Are the rules of {@link maskSecretsWith} there? */
export const seesAllKeys = (): boolean => maskSecrets !== maskKeyStarts;

/** No rule for a secret goes on over this, so every word is looked at alone, and all of them in one pass. */
const BETWEEN_WORDS = "\n;\n";

/** Which of these words is a secret by itself? */
function secretWords(words: readonly string[]): readonly boolean[] {
  const text = words.join(BETWEEN_WORDS);
  const masked = maskSecrets(text);
  if (masked === text) return words.map(() => false);
  const shown = masked.split(BETWEEN_WORDS);
  if (shown.length !== words.length) return words.map((word) => maskSecrets(word) !== word);
  return words.map((word, at) => word !== shown[at]);
}

/** A part of a text: from `start` up to `end`. */
interface Part {
  readonly start: number;
  readonly end: number;
}

const wordsOf = (text: string): readonly Part[] =>
  Array.from(text.matchAll(/\S+/gu), ({ 0: word, index }) => ({
    start: index,
    end: index + word.length,
  }));

/** The words of `text` with the shape of a key. All that belong to it when it takes more than one word to see it. */
export function keysIn(text: string): readonly Part[] {
  const words = wordsOf(text);
  if (regExpTest(ID, text.trim())) return words;
  const found = words.map(({ start, end }) => text.slice(start, end));
  const secret = secretWords(found);
  const keys = words.filter((_, at) => secret[at] === true || isRandomWord(found[at] ?? ""));
  if (keys.length > 0) return keys;
  const masked = maskSecrets(text);
  if (masked === text) return keys;
  let from = 0;
  while (from < text.length && text[from] === masked[from]) from += 1;
  let to = text.length;
  while (to > from && text[to - 1] === masked[masked.length - text.length + to - 1]) to -= 1;
  const all = words.filter(({ start, end }) => start <= to && end >= from);
  const first = all[0];
  return first === undefined ? [] : [{ start: first.start, end: all.at(-1)?.end ?? first.end }];
}

const LEAST_KEY = 20;
/** A word that has the shape of a key and nothing else: no id, no commit, no address and no file name. */
export function isLoneKey(text: string): boolean {
  const word = text.trim();
  if (word.length < LEAST_KEY || /\s/u.test(word) || regExpTest(ID, word)) return false;
  if (word.includes("://") || /\.[a-z][a-z\d]{0,4}$/iu.test(word)) return false;
  return keysIn(word).length > 0;
}

/** The last word, when more of it can come and it begins as a key does. `hf-transformers` is a name: that key has `hf_`. */
const BEGUN_KEY =
  /(?<!\S)(?:(?:sk|pk|rk|glpat|xai|nvapi|csk|tvly|pplx)[-_]|(?:whsec|ghp|gho|hf|gsk|fw|r8)_)(?=\S*\d|\S{9})\S*$/iu;
const holdsKey = (text: string): boolean => !regExpTest(ID, text.trim()) && keysIn(text).length > 0;
/** What the saved copy of a line has in the place of a key. A line with it is not complete, and never runs. */
const GAP = "[key left out]";
/** What the rules of {@link maskSecretsWith} write for a secret. */
const REDACTED = /\[(?:redacted(?: private key)?|REDACTED:[\w.-]+)\]/gu;
/** These words, when they are in the line already: one character each, which is in no text and makes no secret of them. */
const STAND_INS = [
  [GAP, "\uFDD0"],
  ["[redacted]", "\uFDD1"],
  ["[redacted private key]", "\uFDD2"],
] as const;
/** One of these, or the digest of a file or an image, also behind its name: `nginx@sha256:…`. */
const NO_KEY =
  /(?<![\da-z])sha(?:1|224|256|384|512)[:-][\da-f]{40,128}(?![\da-z])|[\uFDD0-\uFDD2]/giu;
/** The rule for this header takes the quote after it as well: it stands apart while the rules run. */
const HEADER_QUOTE = /(Authorization:\s*(?:Bearer|Basic)\s+[^\s"']+)(["'])(?=\s|$)/giu;
const APART = "\u205F";
const GAP_ONE = STAND_INS[0][1];
const LONG_WORD = /\S{12,}/gu;
/** An address or a setting keeps the rest when only a part of it is the key. */
function aroundKey(word: string): string {
  if (!isRandomWord(word)) return word;
  const other = regExpReplace(word, NO_KEY, "");
  if (other !== word && !holdsKey(other)) return word;
  const rest = word
    .split(/([/?&=#:,;"'()<>[\]{}|]+)/u)
    .map((part) => (holdsKey(part) ? GAP : part))
    .join("");
  return rest === word || holdsKey(regExpReplace(rest.replaceAll(GAP, ""), NO_KEY, ""))
    ? GAP
    : rest;
}
/** Nothing to recall is left when the key was all there was. */
const orNothing = (text: string): string =>
  text.includes(GAP) && text.replaceAll(GAP, "").trim() === "" ? "" : text;
/**
 * `text` with {@link GAP} for what has the shape of a key: what a file on disk may hold of a line. All other words stay,
 * long ones too: a path, a commit, an address. The rules of {@link maskSecretsWith} see the whole text first, so nothing
 * that they hide stays; what they do not see is looked for in the rest. Twice gives the same as once.
 */
export function withoutKeys(text: string): string {
  let line = text;
  for (const [words, one] of STAND_INS) line = line.replaceAll(words, one);
  const apart = regExpReplace(line, HEADER_QUOTE, `$1${APART}$2`);
  const masked = maskSecrets(apart);
  if (masked !== apart)
    line = regExpReplace(regExpReplace(masked, /\u205F(?=["'])/gu, ""), REDACTED, GAP_ONE);
  if (!regExpTest(ID, line.trim())) line = regExpReplace(line, LONG_WORD, aroundKey);
  for (const [words, one] of STAND_INS) line = line.replaceAll(one, words);
  return orNothing(line);
}

/** The same for a draft that is still being typed: its last word can be the beginning of a key. */
export const draftWithoutKeys = (text: string): string =>
  orNothing(regExpReplace(withoutKeys(text), BEGUN_KEY, GAP));

/** Two saved copies of one line say the same here: another store has its own words where a key was. */
export const sameLine = (text: string): string => regExpReplace(text, REDACTED, GAP);

/** Is this the saved copy of a line that had a key in it? */
export const lacksKey = (line: string): boolean => line.includes(GAP);

/** What the chat says instead of running such a line. */
export const LACKS_KEY = `Not sent: this line had a key in it, which is not saved. Put the key where it says ${GAP}, or take that out.`;

/** `line` without the {@link GAP} at its end when its command asks for just that in a field of its own. */
export function askForKey(line: string): string {
  if (!line.startsWith("/") || !line.endsWith(` ${GAP}`)) return line;
  const command = line.slice(0, -GAP.length).trimEnd();
  if (lacksKey(command) || /\s-|=/u.test(command)) return line;
  return resolveTuiSlash(command).kind === "login" || asksOnlyForSecret(command) ? command : line;
}

/** `text` without these parts. One of the two spaces around each goes too. */
function without(text: string, parts: readonly Part[]): string {
  let rest = "";
  let at = 0;
  for (const { start, end } of parts) {
    rest += text.slice(at, start);
    at = /\s/u.test(text.charAt(end)) && (rest === "" || /\s$/u.test(rest)) ? end + 1 : end;
  }
  return rest + text.slice(at);
}

/**
 * How long nothing may be read after a drawing before the box takes text again (ms). A form can close, or show the
 * next one, while the text that came with the command is still being read.
 */
export const FORM_QUIET_MS = 100;

/**
 * Wait {@link FORM_QUIET_MS}, then read what waits in the terminal. `quiet` runs when no key came in all that time,
 * `more` when one did. A slow drawing makes both later, and changes nothing else. Returns how to stop it.
 */
export function afterQuietInput(more: () => void, quiet: () => void): () => void {
  const before = terminalInputCount();
  let stopReading = (): void => undefined;
  const timer = setTimeout(() => {
    stopReading = afterWaitingKeys(() => (terminalInputCount() === before ? quiet() : more()));
  }, FORM_QUIET_MS);
  return () => {
    clearTimeout(timer);
    stopReading();
  };
}

/** What the chat says about text that it did not take. It never repeats the text. */
export const FORM_TEXT_DROPPED =
  "Text that followed a command that can open a form was not used. Type it again.";

/** What the first screen says about text behind a command that runs when the chat is ready. */
export const FORM_TEXT_WAITS = "This text goes in the message box after the command has run.";
/** The same when the command can ask for a secret: only the chat sees if there is a field, and if the text is for it. */
export const SECRET_TEXT_WAITS =
  "This text waits for the command. If it is not used then, the chat says so.";
/** Which of the two is true behind `command`? */
export const textWaitsBehind = (command: string): string =>
  asksForSecret(command) ? SECRET_TEXT_WAITS : FORM_TEXT_WAITS;

/** The same below a command that asks for a secret ({@link asksForSecret}) and still waits for its Enter. */
export const SECRET_COMMAND_WAITS =
  "Text that followed a command was not used. Press Enter, then type it again.";

/** What `/setup` says at its end: it opens no field for a key. */
export const NO_KEY_FIELD = "No key field is open. /login opens one.";

/** What the chat says when a key was pasted after a command that opened no field for it. */
export const KEY_WITHOUT_FIELD =
  "What you pasted looks like a key. It was not sent and is not kept. /login opens the field for it.";

/** What the chat says when text typed at the menu of `/login` was not for a key field. */
export const LOGIN_TEXT_DROPPED =
  "What you typed at the sign-in menu was not used and is not kept.";

/** What the chat says when it left out a part of the text only. */
export const KEY_LEFT_OUT =
  "Something that looks like a key was left out. The rest is in the message box. It was not sent.";

/** What the chat says about text that was typed before a card came, and is in the message box now. */
export const FORM_TEXT_KEPT =
  "What you typed right after the command is in the message box. It was not sent.";

/** What the chat says when Enter did not send the text that came right after a command. */
export const EARLY_TEXT_KEPT =
  "Not sent: this was typed right after the command. Press Enter again to send it.";

/**
 * Text that comes right after a command that can open a form, when no form is there to take it. All of it is in the
 * box, and an Enter that came with it does not send it. After some commands ({@link waitsForSecondEnter}) this goes on
 * for {@link CONSENT_SHORTCUT_ARM_MS} of reading time, and what was typed in that time takes a second Enter later. A
 * draft that is not changed in that time is sent as always.
 */
export interface EarlyText {
  /** The command has been drawn, and no form is open. `kept` puts what came since then into the box. */
  readonly start: (secondEnter: boolean, kept: readonly (() => void)[]) => void;
  /** What was typed before a card came is in the box now. `secondEnter`: Enter does not send it the first time. */
  readonly keptBefore: (secondEnter: boolean) => void;
  /** The person changed the draft from `before`. */
  readonly edited: (draft: string, before: string) => void;
  /** Does this Enter leave the draft in the box? Never for a command. */
  readonly holds: (draft: string) => boolean;
}

/** `onKept` runs when Enter did not send `draft`. `first`: nothing was said about it yet in that time. */
export function createEarlyText(onKept: (draft: string, first: boolean) => void): EarlyText {
  const clock = createReadingClock(CONSENT_SHORTCUT_ARM_MS);
  let waits = false; // the command is one of those after which it goes on
  let replaying = false; // `kept` runs
  const counting = (): boolean => replaying || (waits && clock.counting());
  let early = false; // some of the draft was typed in that time
  let refused = false; // and Enter was pressed on it
  let told = false;
  return {
    start(secondEnter, kept) {
      early = false;
      refused = false;
      told = false;
      waits = secondEnter;
      if (waits) clock.restart();
      replaying = true;
      for (const again of kept) again();
      replaying = false;
      early &&= waits;
    },
    keptBefore(secondEnter) {
      early = secondEnter;
      refused = false;
    },
    edited(draft, before) {
      const now = counting();
      early = draft.trim() !== "" && ((early && before.trim() !== "") || now);
      if (now) refused = false;
    },
    holds(draft) {
      if (!early || draft.trim() === "" || draft.trimStart().startsWith("/")) return false;
      const now = counting();
      if (!now && refused) return false;
      if (now) refused = true;
      else
        setImmediate(() => {
          early = false; // another Enter of the same read does not send it either
        });
      onKept(draft, !told || !now);
      told = true;
      return true;
    },
  };
}

/**
 * The part of `text` the box may take at once when it is put behind `before`: up to and with the first line that
 * can open a form. `undefined` when no line with a line break after it can, and the box takes all of it.
 */
export function cutAfterFormCommand(
  before: string,
  text: string,
  opens: (line: string) => boolean,
): string | undefined {
  const typed = before.slice(before.lastIndexOf("\n") + 1);
  let start = 0;
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
    if (opens(`${start === 0 ? typed : ""}${text.slice(start, end)}`)) return text.slice(0, end);
    start = end + 1;
  }
  return undefined;
}

/** What the message box asks before it takes a key. */
export interface InputHold {
  readonly active: () => boolean;
  /**
   * Keep one piece of input out of the box. `again` gives it to the box later, as it was typed; input that a card got has
   * none. `text` is what it adds to a draft: "\n" for Enter, {@link ERASED} for Backspace, "" for any other key.
   * Returns a line to show, if any.
   */
  readonly add: (again: (() => void) | undefined, text: string) => string | undefined;
  /**
   * The box holds `draft`, and gets `text` at `cursor`. When that makes a key that was typed early, this keeps the piece
   * (`again` gives the box what is left of it later), is `active` until the rest of the key has been read, and returns
   * the draft without the part of the key that was there. `at` a card the command may still ask for a key; a key form
   * asks for one without a command too.
   */
  readonly withoutKey: (
    draft: string,
    cursor: number,
    text: string,
    again: ((text: string) => void) | undefined,
    at?: "card" | "key form",
  ) => { readonly draft: string; readonly cursor: number } | undefined;
}

/** Backspace, in the `text` of {@link InputHold.add}. */
export const ERASED = "\b";

export interface FormInputHold extends InputHold {
  /** `command`, which can open a form, was sent; the box takes nothing more until {@link end}. */
  readonly start: (opening: FormOpening, command: string) => void;
  /** The command that was sent still runs until `ended` settles: its form can come till then. */
  readonly runsUntil: (ended: Promise<unknown>) => void;
  /** The field that the command opened takes what was typed for it before it was there. */
  readonly takeForField: () => string;
  /** Something else was sent: the command before it asks for nothing more. */
  readonly forget: () => void;
  readonly opening: () => FormOpening | undefined;
  /** What is on screen now. */
  readonly drawn: (formOpen: boolean) => void;
  /** A key is being read, and more of it can come: it is too early for {@link end}. */
  readonly readsKey: () => boolean;
  /** The form of the command can still come, or one word is being typed: it is too early for {@link end} as well. */
  readonly goesOn: () => boolean;
  readonly wasOpen: () => boolean;
  /**
   * Everything that was kept, for the box. `again` when no form was in between: the box takes it as it was typed. Else it
   * is `text`. `dropped`: there was more, which has the shape of a key, or came in one piece with a command that asks
   * for a secret. `ofKey`: it was kept because of a key, and not because of a command.
   */
  readonly end: () => {
    readonly again: readonly (() => void)[];
    readonly text: string;
    readonly dropped: boolean;
    readonly ofKey: boolean;
    /** A key was pasted after a command that had opened no field: {@link KEY_WITHOUT_FIELD}. */
    readonly noField: boolean;
    /** Does `text` wait for a second Enter? */
    readonly textWaits: boolean;
    /** {@link waitsForSecondEnter} */
    readonly secondEnter: boolean;
  };
}

interface KeptInput {
  readonly again: (() => void) | undefined;
  readonly text: string;
}

/** `text` without its last character, which can take two places. */
const withoutLast = (text: string): string =>
  text.slice(0, (text.codePointAt(text.length - 2) ?? 0) > 0xffff ? -2 : -1);

/** What the pieces make together. Empty when there is only white space. */
function typedText(pieces: readonly KeptInput[]): string {
  let text = "";
  for (const piece of pieces) text = piece.text === ERASED ? withoutLast(text) : text + piece.text;
  return text.trim() === "" ? "" : text.replace(/^\n+/u, "");
}

/** A piece that nobody types with one key, so it was pasted: letters, digits and signs in one read. */
const PASTED_WORD = /^\s*[\x21-\x7e]{3,}\s*$/u;
/** A command that does not answer in this time keeps the box no longer (ms). */
const COMMAND_RUNS_MS = 5_000;
/** How long the next letter of a word that begins like a key may take (ms of reading time). */
const NEXT_OF_KEY_MS = 2_000;

/** `onKey` runs when {@link InputHold.withoutKey} has found one: {@link FormInputHold.end} is due again. */
export function createFormInputHold(onKey: () => void = () => undefined): FormInputHold {
  const clock = createReadingClock(CONSENT_SHORTCUT_ARM_MS);
  const nextOfKey = createReadingClock(CONSENT_SHORTCUT_ARM_MS);
  const nextOfWord = createReadingClock(CONSENT_SHORTCUT_ARM_MS);
  const restOfKey = createReadingClock(NEXT_OF_KEY_MS);
  const commandTime = createReadingClock(COMMAND_RUNS_MS);
  let running: Promise<unknown> | undefined;
  let noForm = false; // the last command could ask for a key, and ended without a form; nothing came since then
  let pastedLater = false; // `kept` was pasted after such a command
  let opening: FormOpening | undefined;
  let kept: KeptInput[] = [];
  let secondEnter = false;
  let secret = false;
  let onlySecret = false;
  let opened = false;
  let open = false;
  let aroundForm = false; // some of `kept` was typed before the form, or at it
  let dropped = false;
  let refusing = false; // a key is being read; no part of it is kept
  let byHand = false; // the last piece was one letter
  let ofKey = false;
  let early: Part | undefined; // what was typed into the draft while the command could still ask for a key
  let clean = ""; // the last text without a key in it; the box gets the same text once more
  const asksForKey = (): boolean => secret || secondEnter;
  /** The one word that was typed so far, when more of it can come. */
  const openWord = (): string | undefined => {
    if (!secret && !pastedLater) return undefined;
    const text = typedText(kept);
    return /^\S+$/u.test(text) ? text : undefined;
  };
  /** Keep `text`, that came when nothing was kept, until it is seen what it is. */
  const holdAgain = (text: string, again: ((text: string) => void) | undefined): void => {
    opening = "opens";
    ofKey = true;
    kept.push({ again: again && (() => again(text)), text });
    nextOfWord.restart();
    onKey();
  };
  const keysInNew = (text: string): readonly Part[] => {
    if (text.trim() === clean) return [];
    const keys = keysIn(text);
    if (keys.length === 0) clean = text.trim();
    return keys;
  };
  /** Take the keys out of `kept`. True when the last of them can still go on. */
  const dropKeys = (): boolean => {
    const text = asksForKey() ? typedText(kept) : "";
    const keys = keysInNew(text);
    if (keys.length === 0) return false;
    dropped = true;
    aroundForm = true;
    kept = [{ again: undefined, text: without(text, keys) }];
    return keys.at(-1)?.end === text.length;
  };
  /**
   * What the form asks for is a secret of any shape. A line of one word that was pasted can be it; a sentence is not,
   * except where the form has only the field for the secret.
   */
  const holdsSecret = (): boolean => {
    if (!secret) return false;
    if (onlySecret) return typedText(kept) !== "";
    let line = "";
    let pasted = false;
    for (const { text } of [...kept, { text: "\n" }]) {
      if (text === ERASED) {
        line = withoutLast(line);
        continue;
      }
      for (const [at, part] of text.split("\n").entries()) {
        if (at > 0) {
          if (pasted && /^\S{4,}$/u.test(line.trim())) return true;
          line = "";
          pasted = false;
        }
        line += part;
        if (!/^.?$/su.test(part.trim())) pasted = true;
      }
    }
    return false;
  };
  return {
    active: () => opening !== undefined,
    withoutKey(draft, cursor, text, again, at) {
      if (opening !== undefined || !(asksForKey() || at === "key form")) return undefined;
      const firstAfterIt = noForm;
      noForm = false;
      if (draft.trim() === "" && restOfKey.counting() && !/\s/u.test(text)) {
        holdAgain(text, undefined);
        refusing = true;
        dropped = true;
        byHand = text.length === 1;
        nextOfKey.restart();
        return { draft, cursor };
      }
      if (firstAfterIt && draft.trim() === "" && !clock.counting() && PASTED_WORD.test(text)) {
        pastedLater = true;
        holdAgain(text, again);
        return { draft, cursor };
      }
      if (at === "key form") secret = true;
      if (draft.trim() === "") early = undefined;
      const after = draft.slice(0, cursor) + text + draft.slice(cursor);
      const end = cursor + text.length;
      const now = at !== undefined || clock.counting();
      let to = Math.min(early?.end ?? 0, draft.length);
      let from = Math.min(early?.start ?? cursor, to);
      if (early === undefined && !now) return undefined;
      const begunBefore = to;
      if (early === undefined) [from, to] = [cursor, end];
      else {
        if (cursor < to) to += text.length;
        if (now) [from, to] = [Math.min(from, cursor), Math.max(to, end)];
      }
      early = { start: from, end: to };
      // The words the piece is in. Later than that only the one it goes on with, when that was begun in time.
      const words = wordsOf(after).filter((word) =>
        now
          ? word.start < end && word.end > cursor
          : word.start < cursor && word.end >= cursor && word.start < begunBefore,
      );
      const first = words[0];
      const last = words.at(-1);
      if (first === undefined || last === undefined) return undefined;
      const start = Math.max(first.start, from);
      const part = after.slice(start, last.end);
      if (regExpTest(ID, part) && part !== after.trim()) return undefined;
      byHand = text.length === 1;
      const keys = keysInNew(part).map((key) => ({
        start: key.start + start,
        end: key.end + start,
      }));
      if (keys.length === 0) return undefined;
      opening = "opens";
      ofKey = true;
      dropped = true;
      const inPiece = keys
        .map((key) => ({
          start: Math.max(key.start, cursor) - cursor,
          end: Math.min(key.end, end) - cursor,
        }))
        .filter((key) => key.end > key.start);
      const rest = without(text, inPiece);
      if (rest !== "") kept.push({ again: again && (() => again(rest)), text: rest });
      if (rest !== "" && again === undefined) aroundForm = true;
      if (keys.at(-1)?.end === end) {
        refusing = true;
        nextOfKey.restart();
      }
      onKey();
      const inDraft = keys
        .filter((key) => key.start < cursor)
        .map((key) => ({ start: key.start, end: Math.min(key.end, cursor) }));
      const left = draft.slice(0, cursor);
      const kind = inDraft.reduceRight(
        (all, key) => all.slice(0, key.start) + all.slice(key.end),
        left,
      );
      return { draft: kind + draft.slice(cursor), cursor: kind.length };
    },
    add(again, text) {
      nextOfWord.restart();
      byHand = text.length === 1;
      if (refusing) {
        const space = text.search(/\s/u);
        if (space === -1) {
          nextOfKey.restart();
          return undefined;
        }
        // The key ends here. What comes after it is text again.
        refusing = false;
        nextOfKey.stop();
        const rest = text.slice(space + 1);
        if (rest === "") return undefined;
        aroundForm = true;
        kept.push({ again: undefined, text: rest });
        return undefined;
      }
      kept.push({ again, text });
      if (again === undefined) aroundForm = true;
      return undefined;
    },
    start(next, command) {
      opening = next;
      secondEnter = waitsForSecondEnter(command);
      secret = asksForSecret(command);
      onlySecret = asksOnlyForSecret(command);
      early = undefined;
      running = undefined;
      noForm = false;
      clock.stop();
      restOfKey.stop();
    },
    runsUntil(ended) {
      if (opening === undefined || !secret) return;
      running = ended;
      commandTime.restart();
      const settled = (): void => {
        if (running === ended) running = undefined;
      };
      ended.then(settled, settled);
    },
    takeForField() {
      const word = opening !== undefined && secret ? openWord() : undefined;
      if (word === undefined) return "";
      kept = [];
      return word;
    },
    forget() {
      if (opening !== undefined) return;
      noForm = false;
      restOfKey.stop();
      secondEnter = false;
      secret = false;
      early = undefined;
      clean = "";
    },
    opening: () => opening,
    drawn(formOpen) {
      open = formOpen;
      if (!formOpen || opened) return;
      opened = true;
      if (typedText(kept) === "") kept = [];
      else aroundForm = true;
    },
    wasOpen: () => opened,
    readsKey() {
      if (pastedLater) return openWord() !== undefined && nextOfWord.elapsed() < FORM_QUIET_MS;
      if (!refusing && dropKeys()) {
        refusing = true;
        nextOfKey.restart();
      }
      return refusing && nextOfKey.counting();
    },
    goesOn: () =>
      !open &&
      !pastedLater &&
      ((running !== undefined && commandTime.counting()) ||
        (openWord() !== undefined && nextOfWord.counting())),
    end() {
      const noField = pastedLater && isLoneKey(typedText(kept));
      if (noField) kept = [];
      else if (!pastedLater) dropKeys();
      const begun = openWord();
      if (!pastedLater && begun !== undefined && (open || regExpTest(KEY_START, begun))) {
        dropped = true;
        kept = [];
        if (!open) restOfKey.restart();
      }
      // Someone who types a key by hand may stop in the middle of it.
      if (refusing && byHand) restOfKey.restart();
      if ((open || aroundForm) && holdsSecret()) {
        dropped = true;
        kept = [];
      }
      const asText = open || aroundForm;
      const held = {
        again: asText ? [] : kept.flatMap(({ again }) => again ?? []),
        text: asText ? typedText(kept) : "",
        dropped,
        ofKey,
        noField,
        textWaits: secondEnter || secret,
        secondEnter,
      };
      if (!ofKey) clock.restart();
      noForm = secret && !ofKey && !opened && !open;
      running = undefined;
      pastedLater = false;
      nextOfKey.stop();
      nextOfWord.stop();
      commandTime.stop();
      opening = undefined;
      refusing = false;
      ofKey = false;
      kept = [];
      opened = false;
      open = false;
      aroundForm = false;
      dropped = false;
      return held;
    },
  };
}
