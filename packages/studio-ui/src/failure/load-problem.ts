// "Code no longer loads" in words (STUDIO-10X §6.9 cause table): one concern, pure. omega dev lists an agent whose module
// does not load with its load error (`GET /entries/{id}`: code, message, hint). The card in the composer's place names
// the file and the error ("support-tools.ts no longer loads", "Syntax error at line 135: Unexpected token `=`"), says
// the fix the server suggests, and says what comes back once the file loads. It is read again whenever omega dev loads
// code (a save), so it updates itself; nothing here reads a clock or the file. Every screen reads an entry's load problem
// the same way (entryLoadProblem), so each one that cannot run says why in the same words.

import type { StudioEntry } from "@omega/studio-protocol/client";

/** An entry's load error as omega dev lists it (code, message, hint). */
export type EntryLoadError = NonNullable<StudioEntry["loadError"]>;

/** Why an entry's file does not load: its load error, and the module the entry comes from. */
export interface EntryLoadProblem {
  readonly error: EntryLoadError;
  readonly module: string;
}

/** The load problem a read of the entry lists, or undefined while its file loads (or before it is read). */
export function entryLoadProblem(read: Pick<StudioEntry, "loadError" | "source"> | undefined): EntryLoadProblem | undefined {
  // A read that lists no load error (null, or a partial read without the field) has no problem to show.
  if (read === undefined || read.loadError === null || read.loadError === undefined) return undefined;
  return { error: read.loadError, module: read.source.module };
}

export interface LoadProblemWords {
  /** "support-tools.ts no longer loads" (or "doesn't load" for an agent with no turns yet). */
  readonly headline: string;
  /** The error itself, without the server's `Entry "id":` prefix: "Syntax error at line 135: …". */
  readonly detail: string;
  /** The server's one obvious step, when it has one. */
  readonly hint: string | undefined;
  /** What comes back once the file loads again. */
  readonly next: string;
}

/** `./entries/support-tools.ts` → `support-tools.ts`. */
export function fileName(module: string): string {
  const parts = module.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
  return parts.at(-1) ?? module;
}

const PREFIX = /^Entry "[^"]*":\s*/;
const SYNTAX = /^(\S+?):(\d+)(?::\d+)? has a syntax error:\s*([\s\S]*)$/;

/** The server's message, first line only, without its `Entry "id":` prefix. */
const messageOf = (error: EntryLoadError) => error.message.split("\n")[0]!.replace(PREFIX, "").trim();

/**
 * The file that does not load, as the cause card names it: the file a syntax error is in (it can be one the entry
 * imports), else the entry's own module.
 */
export function loadProblemFile(error: EntryLoadError, module: string): string {
  return fileName(SYNTAX.exec(messageOf(error))?.[1] ?? module);
}

/** What a screen offers once the file loads again: Send (a conversation's composer) or Run (a run bar). */
export type LoadProblemAction = "Send" | "Run";

/**
 * The words for an agent whose code does not load. `module` is where the entry comes from (the entry's `source.module`);
 * `hadTurns` says whether it ran before (then it "no longer loads"). `canRetry` says whether a failed turn's Retry is
 * among what comes back. `action` is the screen's own action that comes back with the file (Send unless it says Run).
 */
export function loadProblemWords(error: EntryLoadError, module: string, options: {
  readonly hadTurns: boolean;
  readonly canRetry?: boolean;
  readonly action?: LoadProblemAction | undefined;
}): LoadProblemWords {
  const message = messageOf(error);
  const syntax = SYNTAX.exec(message);
  const file = loadProblemFile(error, module);
  const detail = syntax === null ? message : `Syntax error at line ${syntax[2]}${syntax[3]!.trim() === "" ? "." : `: ${syntax[3]!.trim()}`}`;
  const hint = error.hint === null || error.hint.trim() === "" ? undefined : error.hint.trim();
  const action = options.action ?? "Send";
  const back = options.canRetry === true ? `${action} and Retry this step come back` : `${action} comes back`;
  return {
    headline: `${file} ${options.hadTurns ? "no longer loads" : "doesn't load"}`,
    detail: detail === "" ? "omega dev could not load it." : detail,
    hint,
    // The server's fix already says to save (and that Studio reloads): said once, never twice.
    // A step that starts omega again, or gives the key to a deployment, is not done with a save.
    next: hint !== undefined && /\bstart omega again\b/i.test(hint) ? `${back} once omega has started again and it loads.`
      : hint !== undefined && /\bomega deploy\b/i.test(hint) ? `${back} once it is deployed again and loads.`
      : hint !== undefined && /\bsave\b/i.test(hint) ? `${back} as soon as it loads; this card updates itself.`
      : `${back} as soon as it loads: this card updates itself when you save the file.`
  };
}
