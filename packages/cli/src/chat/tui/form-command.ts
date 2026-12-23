/**
 * Commands that open a form, a card or a sign-in, and the text that comes together with them.
 *
 * A form is on screen once React has drawn it, and the keys pressed after that are for it. Text that comes in
 * the same read as the command is not for the message box: the box does not show, save or send it. So the box
 * takes nothing more after such a command until the App has seen what the command did
 * ({@link createFormInputHold}). In a terminal that is not known to mark pastes the lines wait in the box; there
 * the box ends with the command ({@link cutAfterFormCommand}).
 */

import { resolveTuiSlash, type TuiSlashAction } from "./slash.js";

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
  if (name === "/connect" && argument !== undefined) return "secret";
  return name === "/cd" ? "opens" : undefined;
};

/** Every command of the full-screen chat. A new one does not compile until it is said here what it opens. */
const OPENS: { readonly [K in Kind]: Rule<K> } = {
  modelPicker: (action) => (action.query === undefined ? "opens" : "may-open"),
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
  mcpAdd: "opens",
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
  diff: undefined,
  undo: undefined,
  redo: undefined,
  usage: undefined,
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

/** Can this line lead to a question whose answer is a secret? */
export function asksForSecret(line: string): boolean {
  const opening = openingOf(line);
  return opening === "secret" || opening === "may-ask-secret";
}

/**
 * How long the terminal must have sent nothing before the box takes text again (ms). A form can close, or show the
 * next one, while the text that came with the command is still being read.
 */
export const FORM_QUIET_MS = 100;

/** What the chat says about text that it did not take. It never repeats the text. */
export const FORM_TEXT_DROPPED =
  "Text that followed a command that can open a form was not used. Type it again.";

/**
 * The part of `text` the box may take when it is put behind `before`: up to and with the first line that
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
  /** Keep one piece of input out of the box; `again` gives it to the box later. Returns a line to show, if any. */
  readonly add: (again: () => void, text: string) => string | undefined;
}

export interface FormInputHold extends InputHold {
  /** A command that can open a form was sent; the box takes nothing more until {@link end}. */
  readonly start: (opening: FormOpening) => void;
  readonly opening: () => FormOpening | undefined;
  readonly end: () => { readonly again: readonly (() => void)[]; readonly hadText: boolean };
}

export function createFormInputHold(): FormInputHold {
  let opening: FormOpening | undefined;
  let again: (() => void)[] = [];
  let hadText = false;
  return {
    active: () => opening !== undefined,
    add(run, text) {
      again.push(run);
      hadText ||= text.trim().length > 0;
      return undefined;
    },
    start(next) {
      opening = next;
    },
    opening: () => opening,
    end() {
      const held = { again, hadText };
      opening = undefined;
      again = [];
      hadText = false;
      return held;
    },
  };
}
