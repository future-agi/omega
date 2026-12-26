import { createInterface } from "node:readline"; import { confirmProjectProviders, projectProviderEntries, projectProviderLine } from "../connect/project-provider-boundary.js";
import { askAgainAfterStop } from "../after-stop.js";
import { endWithClosedTerminal } from "../broken-pipe.js";
import {
  adoptDirectoryTrustDecision,
  buildTrustCeremony,
  DIRECTORY_TRUST_REDUCED_NOTE,
  DIRECTORY_TRUST_TRUSTED_NOTE,
  directoryTrustUnsavedNote,
  type DirectoryTrustDecision
} from "./directory-trust.js";
import { directoryTrustPreview, printableName } from "./directory-trust-preview.js";
import { attachPasteInput, insertPaste } from "./pasted-input.js";
import type { ChatCommandIo } from "./types.js"; import { answerInWords, saysNo, saysStop } from "./answer-words.js";
import { FOLDER_NOT_SAID } from "./trust-answer-kept.js";

/**
 * Line mode's trust card: the question the full-screen chat's launch card asks, for `omega chat --no-tui` at a terminal.
 *
 * It runs before the session reads anything from the directory (its config, its instruction files, its agents and
 * skills), so a directory with no decision loads none of it before this is answered. It offers the card's three
 * answers on one line: `trust` trusts the directory (a lone `t` re-asks once instead of trusting) and `d` runs it
 * reduced, both saved with a receipt (as `--trust-directory` saves its answer), and `p` prints the one-time preview
 * of what trust would load, by name only, then asks again. Anything else, an empty line, end of input or Ctrl-C
 * decides nothing: the directory stays undecided, which is reduced, and the next launch asks again. A sentence is a
 * message to Omega: it goes out in the chat (`send`).
 *
 * Only a person at a terminal is asked. A run with no terminal, `--json`, a prompt given as an argument and a headless
 * or CI run ({@link ciEnvironment}) are not asked and stay undecided; `--trust-directory trusted` is the way such a run
 * trusts a directory. Repo-supplied file names in the preview are printed escaped ({@link printableName}).
 */
export interface LineModeTrustCardInput {
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly gitRoot?: string;
  readonly write: (text: string) => void;
  /** The question of a start: the answer is not repeated, the start's safety line follows (`startSafetyLine`). A failure is said. */
  readonly atStart?: boolean;
  /**
   * One answer line; `undefined` for end of input or Ctrl-C. `card` writes what the question is about once more, for a
   * process that goes on after a stop.
   */
  readonly readAnswer: (question: string, card: () => void) => Promise<string | undefined>;
  /** Takes a message that was typed as the answer. Nothing is decided by it. */
  readonly send?: (message: string) => void;
}

/** A line at the question that is no answer to it and no key beside one: the person writes to Omega. */
const isMessage = (line: string): boolean =>
  !/^[\u0000-\u007f]?$/u.test(line) && !saysNo(line) && !saysStop(line) && answerInWords(line) === undefined;

/** The answer line's prompt. */
export const LINE_MODE_TRUST_QUESTION = "Trust this folder? [trust]  [d] don't trust  [p] preview  [Enter] decide later: ";

/** Printed once for `t`, `y` or `yes`: only the full word trusts a folder, because a yes may have been typed for something else. */
export const lineModeTrustShortNote = (letter: string): string => `Type trust to trust this folder; ${letter} is not enough.`;

/** Printed when the card is left unanswered. */
export const LINE_MODE_TRUST_LATER_NOTE =
  "Not decided: this folder stays undecided, so this session runs reduced (answer not saved). The next launch here asks again.";

/** Printed when a message was typed at `/trust`. */
export const LINE_MODE_TRUST_NO_CHANGE = "Nothing changes for this folder. Your message goes to Omega.";

/** Ask, apply and report. Resolves with the decision made, or `undefined` when the card was left unanswered. */
export async function runLineModeTrustCard(input: LineModeTrustCardInput): Promise<DirectoryTrustDecision | undefined> {
  const ceremony = buildTrustCeremony({ workspaceRoot: input.workspaceRoot, ...(input.gitRoot !== undefined ? { gitRoot: input.gitRoot } : {}) });
  const providers = projectProviderEntries(input.workspaceRoot, input.env); // read before the question: the answer covers what it shows
  const review = reviewFolder(input);
  const card = (): void => input.write(wrapOutside([
    `Trust this folder? ${printableName(ceremony.directory)}`,
    `  ${printableName(ceremony.escalation.scopeNote)}`,
    ...(ceremony.escalation.escalated && ceremony.escalation.reason !== undefined ? [`  ${printableName(ceremony.escalation.reason)}`] : []),
    "  Chat uses this folder's instruction files, agents, skills, project settings and saved approvals only if you trust it.",
    ...ceremony.threatModel.map((line) => `  - ${line}`),
    ...(providers.length > 0 ? ["  Its .omega/models.json connects to:", ...providers.map((entry) => `    ${printableName(projectProviderLine(entry))}`)] : []),
    ...(review.things.length > 0 ? ["  It starts by itself:", ...review.things.map((thing) => `    ${folderThingInWords(thing)}`)] : []),
    "  Enter: run reduced — this session only, answer not saved; asks next launch.",
    ""
  ].join("\n"), terminalColumns()));
  card();
  let reaskedShortTrust = false;
  for (;;) {
    const typed = (await input.readAnswer(LINE_MODE_TRUST_QUESTION, card))?.trim() ?? "";
    const answer = typed.toLowerCase(); const no = answerInWords(answer) === "no";
    if (answer === "p" || answer === "preview") {
      input.write(wrapOutside(["Would load if trusted (names only; nothing runs):", ...directoryTrustPreview(input.workspaceRoot, input.env).map((line) => `  ${line}`), ""].join("\n"), terminalColumns()));
      continue;
    }
    if ((answer === "t" || answerInWords(answer) === "yes") && !reaskedShortTrust) {
      reaskedShortTrust = true;
      input.write(`${lineModeTrustShortNote(answer)}\n`);
      continue;
    }
    const decision: DirectoryTrustDecision | undefined = answer === "trust" ? "trusted" : answer === "d" || no || answer === "don't trust" || answer === "dont trust" ? "reduced" : undefined;
    if (decision === undefined) {
      const isSent = input.send !== undefined && isMessage(typed);
      if (isSent) input.write(`${wrapOutside(input.atStart === true ? FOLDER_NOT_SAID : LINE_MODE_TRUST_NO_CHANGE, terminalColumns())}\n`);
      else if (input.atStart !== true) input.write(`${LINE_MODE_TRUST_LATER_NOTE}\n`);
      if (isSent) input.send?.(typed);
      return undefined;
    }
    const adopted = adoptDirectoryTrustDecision({
      workspaceRoot: input.workspaceRoot,
      decision,
      sessionId: "line-mode-card",
      ...(input.gitRoot !== undefined ? { gitRoot: input.gitRoot } : {}),
      env: input.env
    });
    if (decision === "trusted") {
      confirmProjectProviders({ workspaceRoot: input.workspaceRoot, entries: providers, save: adopted.recorded, env: input.env });
      allowFolder({ workspaceRoot: input.workspaceRoot, review, save: adopted.recorded, env: input.env });
    }
    if (!adopted.recorded || input.atStart !== true) input.write(`${adopted.recorded ? (decision === "trusted" ? DIRECTORY_TRUST_TRUSTED_NOTE : DIRECTORY_TRUST_REDUCED_NOTE) : directoryTrustUnsavedNote(decision, adopted.error)}\n`);
    return decision;
  }
}

/** The answer line where a trusted folder brings something that came after the yes. */
export const LINE_MODE_NEW_THINGS_QUESTION = "Use it too? [y/N]: ";
/** Printed when a message was typed there: it stays out, as without an answer. */
export const LINE_MODE_NEW_THINGS_LATER = "It stays out for now. The next start here asks again.";

/** Asks about what came into a trusted folder since the yes. Enter is "Not now": it stays out, and nobody asks about exactly this again. */
export async function runLineModeNewThingsCard(input: LineModeTrustCardInput): Promise<void> {
  const review = reviewFolder(input);
  if (!review.asks) return;
  const card = (): void => input.write(wrapOutside([
    `${printableName(input.workspaceRoot)}:`, ...leftOutInWords(review, true).map((line) => `  ${line}`), "  y: use the folder as it is now. Enter: not now.", ""
  ].join("\n"), terminalColumns()));
  card();
  const answer = await input.readAnswer(LINE_MODE_NEW_THINGS_QUESTION, card);
  if (answer === undefined) return; // no answer: the next start asks again
  if (input.send !== undefined && isMessage(answer.trim())) {
    input.write(`${LINE_MODE_NEW_THINGS_LATER}\n`);
    input.send(answer.trim());
    return;
  }
  const isYes = answerInWords(answer.trim().toLowerCase()) === "yes";
  const isSaved = (isYes ? allowFolder : refuseFolder)({ workspaceRoot: input.workspaceRoot, review, save: true, env: input.env });
  if (!isSaved) input.write("Your answer could not be saved, so it holds for this chat only.\n");
}

/**
 * Whether this line-mode launch asks the trust card: a person at a terminal, not `--json` and not a one-turn prompt.
 * An injected `readControlLine` is the terminal's answer line (tests); otherwise stdin and stdout must be a terminal
 * and stdin must not be injected.
 */
export function lineModeTrustCardAsks(io: ChatCommandIo, input: { readonly json: boolean; readonly oneShot: boolean }): boolean {
  if (input.json || input.oneShot || io.oneShot === true || ciEnvironment(io.env ?? process.env)) return false;
  if (io.readControlLine !== undefined) return io.isTty === true;
  return io.stdin === undefined && io.isTty !== false && process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/** How long the terminal must stay quiet before a question is shown, and the longest wait for that. */
const QUIET_INPUT_MS = 60;
const QUIET_INPUT_LIMIT_MS = 1_000;
/**
 * Drop what was typed before a question is on the screen: it cannot be an answer to it. Resolves `false` when Ctrl-C or
 * Ctrl-D was among it, which answers nothing. `keepRaw` leaves the terminal in raw mode for the question that follows at
 * once: in line mode a Ctrl-D typed between the two would be lost, and a Ctrl-C would end the process without its last words.
 */
export async function typedNothingToStop(input: NodeJS.ReadStream, quietMs: number = QUIET_INPUT_MS, keepRaw = false): Promise<boolean> {
  if (input.isTTY !== true) return true;
  let stopped = false;
  await new Promise<void>((resolve) => {
    let quiet = setTimeout(finish, quietMs);
    const limit = setTimeout(finish, QUIET_INPUT_LIMIT_MS);
    function drop(chunk: Buffer | string): void {
      if (/[\u0003\u0004]/u.test(chunk.toString())) stopped = true;
      clearTimeout(quiet);
      quiet = setTimeout(finish, quietMs);
    }
    function finish(): void {
      clearTimeout(quiet);
      clearTimeout(limit);
      input.off("data", drop);
      input.pause();
      if (stopped || !keepRaw) input.setRawMode(false);
      resolve();
    }
    // Raw mode also hands over a line that has no Enter yet, which would otherwise be the start of the answer.
    input.setRawMode(true);
    input.on("data", drop);
    input.resume();
  });
  return !stopped;
}
/**
 * The card's answer line: `io.readControlLine` when given, else one readline question on the terminal. `freshOnly` is
 * for a question that comes up while the chat starts: only what is typed after it is shown counts. `signal` withdraws the
 * question: it has no answer then.
 */
export function lineModeTrustAnswerReader(io: ChatCommandIo, write: (text: string) => void, options: { readonly freshOnly?: boolean; readonly signal?: AbortSignal } = {}): (question: string, card?: () => void) => Promise<string | undefined> {
  const readControlLine = io.readControlLine;
  if (readControlLine !== undefined) {
    return async (question) => {
      write(question);
      try {
        return await readControlLine();
      } catch {
        return undefined;
      }
    };
  }
  return async (question, card) => options.freshOnly === true && !(await typedNothingToStop(process.stdin, QUIET_INPUT_MS, true)) ? undefined : await new Promise<string | undefined>((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true }); endWithClosedTerminal(rl);
    let settled = false;
    const settle = (answer: string | undefined): void => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(answer);
    };
    if (options.signal?.aborted === true) {
      settle(undefined);
      return;
    }
    options.signal?.addEventListener("abort", () => settle(undefined), { once: true });
    rl.once("close", () => settle(undefined)); // end of input, or the window closed
    rl.once("SIGINT", () => settle(undefined)); // Ctrl-C decides nothing
    const open = {};
    askAgainAfterStop(rl, () => card);
    attachPasteInput(rl, {
      openQuestion: () => open,
      onPaste: ({ text }) => insertPaste(rl, text),
      onRefused: () => {
        write("  Pasted lines are not used as an answer.\n");
        rl.prompt(true);
      }
    });
    rl.question(question, (answer) => settle(answer));
  });
}
import { terminalColumns, wrapOutside } from "../consent-text.js";
import { ciEnvironment } from "../cli-headless-exit.js";
import { allowFolder, folderThingInWords, leftOutInWords, refuseFolder, reviewFolder } from "./folder-review.js";

// Beside the other headless check, so a command that asks only this does not load the trust question.
export { ciEnvironment };
