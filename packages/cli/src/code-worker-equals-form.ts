/**
 * The argument forms `omega code-worker` refuses before anything runs (lead rulings 115 (1) and 181).
 *
 * Every `omega code-worker` subcommand reads a flag and its value as two arguments (`--provider
 * claude-code`). Its readers look a flag up by its exact spelling, so `--provider=claude-code` used to
 * match nothing: the chat fell through to the default OpenAI provider, and `--sandbox-root=dir` ran in
 * the current directory. The command now refuses the `=` form of any flag, before anything runs, with a
 * usage error that names a declared flag, or else its position, and never repeats its value (a value can be a secret):
 * a refusal here names a flag only by a name the CLI declares (`codeWorkerShownFlagName`, rulings 244, 273, 287).
 *
 * The `--spend-*` family is read or refused per subcommand, never ignored. Where the run reaches the spend
 * reader (`normalizeCodeWorkerSpendArgv`, GATE-CMP-018), that reader checks every `--spend-*` argument first:
 * it reads a declared member in either form (`--spend-max-usd=5` as `--spend-max-usd 5`) and refuses any
 * other shape. Every other subcommand but `help`, and every REPL slash command but `/help` and `/fresh <task>`,
 * refuses one in either form with exit 2, since a cap nothing reads is a cap the user believes in and does not have.
 */
import { CODE_WORKER_SPEND_FLAGS, CODE_WORKER_SPEND_FLAG_PREFIX, normalizeCodeWorkerSpendArgv } from "./code-worker-spend-argv.js";
import { codeWorkerArgumentPosition, codeWorkerFlagForMessage, codeWorkerShownFlagName, codeWorkerUnrecognisedOption } from "./code-worker-refusal-names.js";
import { codeWorkerProviderWithoutSubcommandMessage, codeWorkerProviderlessProblem, codeWorkerUnknownProviderProblem } from "./code-worker-provider-names.js";
export { codeWorkerArgumentPosition, codeWorkerCommandForMessage, codeWorkerFlagForMessage, codeWorkerShownCommandName, codeWorkerUnrecognisedOption } from "./code-worker-refusal-names.js"; // lead rulings 244, 273, 287

/**
 * The usage error for one `--name=value` argument at `position`; `name` is its flag name, or `undefined` when the CLI
 * does not declare it, and then nothing of the argument is shown but its position.
 */
export function codeWorkerEqualsFormMessage(name: string | undefined, position?: number): string {
  if (name === undefined) {
    return `omega code-worker does not read ${position !== undefined ? codeWorkerUnrecognisedOption(position) : "an unrecognised option"} ` +
      "in the --name=value form: give each flag and its value as two arguments (--name <value>).";
  }
  return `omega code-worker does not read ${name}=<value>: give ${name} and its value as two arguments ` +
    `(${name} <value>), or ${name} alone if it takes no value.`;
}

/**
 * The usage error for the first argument in the `--name=value` form, or `undefined` when there is none.
 * Only arguments that start with `--` are looked at, so a task such as `--task "a=b"` is read as before.
 * With `spendReader` (the command's run reaches the spend reader), the `=` form of a declared value member
 * of the spend family is skipped, since that reader reads it; no other `--spend-*` argument is. The message
 * names the flag from `shown` (each argument as typed, by default `args`; the REPL marks where a quote began), or its
 * position: `args` are the arguments after the subcommand or slash command ({@link codeWorkerArgumentPosition}). */
export function codeWorkerEqualsFormProblem(
  args: readonly string[],
  options: { readonly spendReader?: boolean; readonly shown?: readonly string[] } = {}
): string | undefined {
  const index = codeWorkerEqualsFormIndex(args, options);
  return index === undefined ? undefined : codeWorkerEqualsFormMessage(codeWorkerShownFlagName(options.shown?.[index] ?? args[index]!), codeWorkerArgumentPosition(index));
}

/** The index in `args` of the argument {@link codeWorkerEqualsFormProblem} refuses, or `undefined`. */
export function codeWorkerEqualsFormIndex(args: readonly string[], options: { readonly spendReader?: boolean } = {}): number | undefined {
  const index = args.findIndex((arg) => arg.startsWith("--") && arg.indexOf("=") > 2 && !(options.spendReader === true && isSpendValueMember(arg.slice(0, arg.indexOf("=")))));
  return index === -1 ? undefined : index;
}

function isSpendValueMember(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(CODE_WORKER_SPEND_FLAGS, name) &&
    CODE_WORKER_SPEND_FLAGS[name as keyof typeof CODE_WORKER_SPEND_FLAGS].kind !== "switch";
}

/** The exit code of a `--spend-*` argument refused where no spend reader runs: a usage error. */
export const CODE_WORKER_UNREAD_SPEND_FLAG_EXIT_CODE = 2;

/**
 * The refusal of a `--spend-*` argument where no spend reader runs. `where` is the command as typed
 * (`omega code-worker status`, or a REPL slash command such as `/status`), and `flag` the argument as
 * {@link codeWorkerSpendFlagIn} names it, never with any part of its value.
 */
export function codeWorkerUnreadSpendFlagMessage(where: string, flag: string): string {
  return `${where} does not read ${flag}: only omega code-worker chat, continue, repl (in its task turns), mailbox-run ` +
    "and daemon (in each delivery they run) read a --spend-* flag. Nothing was run.";
}

/**
 * How a refusal names the first `--spend-*` argument in `args` (either form), or `undefined` when there is none:
 * its flag name, or its position after the subcommand or slash command, never any of its text ({@link codeWorkerFlagForMessage},
 * from `shown`, each argument as typed). */
export function codeWorkerSpendFlagIn(args: readonly string[], shown: readonly string[] = args): string | undefined {
  const index = args.findIndex((value) => value.startsWith(CODE_WORKER_SPEND_FLAG_PREFIX));
  return index === -1 ? undefined : codeWorkerFlagForMessage(shown[index] ?? args[index]!, codeWorkerUnrecognisedOption(codeWorkerArgumentPosition(index)));
}

/**
 * The `omega code-worker` subcommands, as typed (aliases included), whose run reaches the spend reader:
 * `chat` directly, `continue` through it, `repl` in each task turn, and `mailbox-run` and `daemon` in the
 * chat run of each delivery they claim (`codeWorkerCommand`'s dispatch; the equals-form test derives this
 * list from it).
 */
export const CODE_WORKER_SPEND_READING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "chat", "run", "ask", "prototype",
  "continue", "next", "session",
  "repl", "shell", "terminal", "interactive",
  "mailbox-run", "mailbox-worker", "worker-loop",
  "daemon", "mailbox-daemon", "worker-daemon"
]);

/** The subcommands whose run never reaches it: each refuses a `--spend-*` argument with exit 2. */
export const CODE_WORKER_SPEND_REFUSING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status", "history", "sessions",
  "brief", "handoff", "summary",
  "answer-supervisor-ask", "answer", "supervisor-answer", "reply-supervisor-ask",
  "proof", "readiness", "doctor",
  "eval", "evaluate", "score"
]);

/** What a command refuses before anything runs, and with which exit code. */
export interface CodeWorkerArgumentProblem {
  readonly message: string;
  /** 2 for a `--spend-*` argument where no spend reader runs, an unknown `--provider`, `--provider=`, `--provider` in the subcommand's place, or any `--provider` given to eval; 1, a thrown usage error, for the rest. */
  readonly exitCode: 1 | 2;
}

/**
 * What `omega code-worker <command> <args>` refuses before anything runs, or `undefined`:
 * - where the run reaches the spend reader, a `--spend-*` shape that reader cannot read, with its own message;
 * - for eval, which reads no `--provider`, a `--provider` in any form (exit 2); then for a subcommand whose run never reaches the spend reader, its first `--spend-*` argument, in either form (exit 2);
 * - then the first other `--name=value` argument; then, where the run builds a provider, an unknown `--provider` (exit 2).
 * In the subcommand's place, `--provider=<name>` gets the refusal it gets after one and `--provider <name>` one naming the subcommands, both exit 2 (lead rulings 410 Q4, 497 (c)).
 * Any other unknown subcommand gets only the `=` check; its own error follows.
 */
export function codeWorkerSubcommandArgumentProblem(command: string, args: readonly string[]): CodeWorkerArgumentProblem | undefined {
  if (CODE_WORKER_SPEND_READING_SUBCOMMANDS.has(command)) {
    try {
      normalizeCodeWorkerSpendArgv(args);
    } catch (error) {
      return { message: maskCaughtErrorText(error, (error as Error).message), exitCode: 1 };
    }
  }
  if (command === "--provider" || command.startsWith("--provider=")) return { message: command === "--provider" ? codeWorkerProviderWithoutSubcommandMessage() : codeWorkerEqualsFormMessage("--provider"), exitCode: 2 }; // with no subcommand: exit 2, not "Unknown code-worker command"
  const unreadProvider = codeWorkerProviderlessProblem(command, args), spendFlag = CODE_WORKER_SPEND_REFUSING_SUBCOMMANDS.has(command) ? codeWorkerSpendFlagIn(args) : undefined; // eval reads no --provider (2026-10-26)
  if (unreadProvider !== undefined || spendFlag !== undefined) return unreadProvider ?? { message: codeWorkerUnreadSpendFlagMessage(`omega code-worker ${command}`, spendFlag ?? ""), exitCode: CODE_WORKER_UNREAD_SPEND_FLAG_EXIT_CODE };
  const spendReader = CODE_WORKER_SPEND_READING_SUBCOMMANDS.has(command), equalsForm = codeWorkerEqualsFormProblem(args, { spendReader }), equalsAt = codeWorkerEqualsFormIndex(args, { spendReader });
  return equalsForm !== undefined ? { message: equalsForm, exitCode: args[equalsAt ?? -1]?.startsWith("--provider=") === true ? 2 : 1 } : spendReader ? codeWorkerUnknownProviderProblem(args) : undefined; // --provider=<name>: exit 2
}

/**
 * Ends a refused `omega code-worker` command: an exit-1 problem is thrown as the usage error it has
 * always been, and an exit-2 one is written to standard error, its exit code returned.
 */
export function codeWorkerRefusedArgumentsExit(problem: CodeWorkerArgumentProblem): number {
  if (problem.exitCode === 1) throw new Error(problem.message);
  process.stderr.write(`${problem.message}\n`);
  return problem.exitCode;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
