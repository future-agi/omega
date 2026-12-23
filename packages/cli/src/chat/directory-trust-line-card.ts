import { createInterface } from "node:readline"; import { confirmProjectProviders, projectProviderEntries, projectProviderLine } from "../connect/project-provider-boundary.js";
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
import type { ChatCommandIo } from "./types.js";

/**
 * Line mode's trust card: the question the full-screen chat's launch card asks, for `omega chat --no-tui` at a terminal.
 *
 * It runs before the session reads anything from the directory (its config, its instruction files, its agents and
 * skills), so a directory with no decision loads none of it before this is answered. It offers the card's three
 * answers on one line: `trust` trusts the directory and `d` runs it reduced, both saved with a receipt (as
 * `--trust-directory` saves its answer), and `p` prints the one-time preview of what trust would load, by name only,
 * then asks again. Any other text (`t`, `yes`, a first message) is not an answer: the card says so, hands a typed
 * message to the caller, and asks again, up to {@link MAX_UNKNOWN_ANSWERS} times. An empty line, end of input or
 * Ctrl-C decides nothing: the directory stays undecided, which is reduced, and the next launch asks again.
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
  /** One answer line; `undefined` for end of input or Ctrl-C. */
  readonly readAnswer: (question: string) => Promise<string | undefined>;
  /** Takes a message typed at the question, for the chat prompt's history. Without it the text is not kept. */
  readonly keepMessage?: (text: string) => void;
}

/** Unknown answers the card asks again after. The next one decides nothing, so a pasted block cannot loop here. */
const MAX_UNKNOWN_ANSWERS = 3;

/** The answer line's prompt. */
export const LINE_MODE_TRUST_QUESTION = "Trust this folder? [trust]  [d] don't trust  [p] preview  [Enter] decide later: ";

/** Printed when a lone `t` is entered instead of the full word `trust`. */
export const LINE_MODE_TRUST_SHORT_T_NOTE = "Type trust to trust this folder; t is not enough.";

/** Printed for any other text the card does not know. */
export const LINE_MODE_TRUST_UNKNOWN_NOTE = "That is not an answer here: type trust, d or p, or press Enter to decide later.";

/** Printed after it when the text looks like a message, which the chat prompt then offers on ↑. */
export const LINE_MODE_TRUST_KEPT_NOTE = "Your message is kept: press ↑ at the chat prompt to bring it back.";

/** Printed when the card is left unanswered. */
export const LINE_MODE_TRUST_LATER_NOTE =
  "Not decided: this folder stays undecided, so this session runs reduced (answer not saved). The next launch here asks again.";

/** Ask, apply and report. Resolves with the decision made, or `undefined` when the card was left unanswered. */
export async function runLineModeTrustCard(input: LineModeTrustCardInput): Promise<DirectoryTrustDecision | undefined> {
  const ceremony = buildTrustCeremony({ workspaceRoot: input.workspaceRoot, ...(input.gitRoot !== undefined ? { gitRoot: input.gitRoot } : {}) });
  const providers = projectProviderEntries(input.workspaceRoot, input.env); // read before the question: the answer covers what it shows
  input.write(wrapOutside([
    `Trust this folder? ${printableName(ceremony.directory)}`,
    `  ${printableName(ceremony.escalation.scopeNote)}`,
    ...(ceremony.escalation.escalated && ceremony.escalation.reason !== undefined ? [`  ${printableName(ceremony.escalation.reason)}`] : []),
    "  Chat uses this folder's instruction files, agents, skills, project settings and saved approvals only if you trust it.",
    ...ceremony.threatModel.map((line) => `  - ${line}`),
    ...(providers.length > 0 ? ["  Its .omega/models.json connects to:", ...providers.map((entry) => `    ${printableName(projectProviderLine(entry))}`)] : []),
    "  Enter: decide later — this session runs reduced, answer not saved; asks next time.",
    ""
  ].join("\n"), terminalColumns()));
  let unknownAnswers = 0;
  for (;;) {
    const typed = (await input.readAnswer(LINE_MODE_TRUST_QUESTION))?.trim();
    const answer = typed?.toLowerCase();
    if (answer === "p" || answer === "preview") {
      input.write(wrapOutside(["Would load if trusted (names only; nothing runs):", ...directoryTrustPreview(input.workspaceRoot, input.env).map((line) => `  ${line}`), ""].join("\n"), terminalColumns()));
      continue;
    }
    const decision: DirectoryTrustDecision | undefined = answer === "trust" ? "trusted" : answer === "d" || answer === "don't trust" || answer === "dont trust" ? "reduced" : undefined;
    if (decision === undefined && typed !== undefined && typed.length > 0) {
      input.write(`${answer === "t" ? LINE_MODE_TRUST_SHORT_T_NOTE : LINE_MODE_TRUST_UNKNOWN_NOTE}\n`);
      if (input.keepMessage !== undefined && /\s/u.test(typed)) {
        input.keepMessage(typed);
        input.write(`${LINE_MODE_TRUST_KEPT_NOTE}\n`);
      }
      unknownAnswers += 1;
      if (unknownAnswers <= MAX_UNKNOWN_ANSWERS) continue;
    }
    if (decision === undefined) {
      input.write(`${LINE_MODE_TRUST_LATER_NOTE}\n`);
      return undefined;
    }
    const adopted = adoptDirectoryTrustDecision({
      workspaceRoot: input.workspaceRoot,
      decision,
      sessionId: "line-mode-card",
      ...(input.gitRoot !== undefined ? { gitRoot: input.gitRoot } : {}),
      env: input.env
    });
    if (decision === "trusted") confirmProjectProviders({ workspaceRoot: input.workspaceRoot, entries: providers, save: adopted.recorded, env: input.env });
    input.write(`${adopted.recorded ? (decision === "trusted" ? DIRECTORY_TRUST_TRUSTED_NOTE : DIRECTORY_TRUST_REDUCED_NOTE) : directoryTrustUnsavedNote(decision, adopted.error)}\n`);
    return decision;
  }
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

/**
 * A CI run (`CI` set to anything but empty, `0` or `false`) is not asked the trust question, terminal or not: it is a
 * headless run, so the directory stays undecided (reduced) unless `--trust-directory trusted` answered in advance.
 */
export function ciEnvironment(env: NodeJS.ProcessEnv): boolean {
  const value = env["CI"];
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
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
export function lineModeTrustAnswerReader(io: ChatCommandIo, write: (text: string) => void, options: { readonly freshOnly?: boolean; readonly signal?: AbortSignal } = {}): (question: string) => Promise<string | undefined> {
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
  return async (question) => options.freshOnly === true && !(await typedNothingToStop(process.stdin, QUIET_INPUT_MS, true)) ? undefined : await new Promise<string | undefined>((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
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
