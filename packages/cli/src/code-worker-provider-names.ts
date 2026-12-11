/**
 * The provider names `omega code-worker` knows, and its refusal of any other.
 *
 * `codeWorkerProviderFromArgs` builds a provider for `echo`, `anthropic`, `openai`, `openai-responses` and `codex`,
 * and `claude-code` runs the Claude Code route. With no `--provider` it builds the OpenAI-compatible provider that
 * `--base-url` points at (api.openai.com by default). Every other name used to fall through to that default, so
 * `--provider opneai` ran as OpenAI: it asked for OPENAI_API_KEY, or with one set sent the task to api.openai.com.
 * Now an unknown name is refused with exit code 2 before anything runs: by the subcommands whose run builds the
 * provider (chat, continue, repl, mailbox-run and daemon, with their aliases) as `omega code-worker` starts, and by
 * `codeWorkerProviderFromArgs` itself. So is a `--provider` with no name after it (empty, blank, another flag, or
 * nothing), which read as no `--provider` and so ran as OpenAI: `--provider "$UNSET"` in a script.
 */
import type { CodeWorkerArgumentProblem } from "./code-worker-equals-form.js";
import { UNKNOWN_PROVIDER_EXIT_CODE, UnknownProviderNameError, knownNames, unknownProviderMessage } from "./provider-name-refusal.js";

/** Every `--provider` name `omega code-worker` runs; its refusals list them in this order. */
export const CODE_WORKER_PROVIDER_NAMES = ["echo", "claude-code", "anthropic", "openai", "openai-responses", "codex"] as const;

const KNOWN = new Set<string>(CODE_WORKER_PROVIDER_NAMES);
const HINT = "For another OpenAI-compatible endpoint, leave out --provider: --base-url <url> --api-key-env <VAR> --model <model> (https://docs.futureagi.com/docs/omega/chat/setup-and-login#configuration).";

/**
 * `--provider`'s value: the argument after the first `--provider`, `undefined` with no `--provider`, and `""` when no
 * name follows it (the argument is missing, blank, or another flag: `--provider --json`).
 */
function providerArgument(args: readonly string[]): string | undefined {
  const index = args.indexOf("--provider");
  if (index === -1) return undefined;
  const given = args[index + 1];
  return given === undefined || given.trim() === "" || given.startsWith("--") ? "" : given;
}

/** The refusal of the `--provider` name `typed`, which `omega code-worker` does not know. */
export function codeWorkerUnknownProviderMessage(typed: string): string {
  return unknownProviderMessage({
    lead: "omega code-worker has no provider",
    flag: "--provider",
    typed,
    known: knownNames(CODE_WORKER_PROVIDER_NAMES), rule: "closed-list", // only its own names are shown, so the name given never is
    hint: HINT
  });
}

/** The refusal of a `--provider` with no name after it. */
function codeWorkerBlankProviderMessage(): string {
  return `omega code-worker read no provider name after --provider, so nothing was run. Known: ${CODE_WORKER_PROVIDER_NAMES.join(", ")}. ${HINT}`;
}

/** The refusal of `args`' `--provider`, or `undefined` when it names a provider `omega code-worker` knows or is not given. */
function codeWorkerProviderRefusal(args: readonly string[]): string | undefined {
  const typed = providerArgument(args);
  if (typed === undefined || KNOWN.has(typed)) return undefined;
  return typed === "" ? codeWorkerBlankProviderMessage() : codeWorkerUnknownProviderMessage(typed);
}

/** The usage error (exit code 2) for a `--provider` in `args` that names no provider `omega code-worker` knows, or `undefined`. */
export function codeWorkerUnknownProviderProblem(args: readonly string[]): CodeWorkerArgumentProblem | undefined {
  const message = codeWorkerProviderRefusal(args);
  return message === undefined ? undefined : { message, exitCode: UNKNOWN_PROVIDER_EXIT_CODE };
}

/** `args`' `--provider` name when `omega code-worker` knows it (`undefined` with no `--provider`); throws the refusal otherwise. */
export function codeWorkerKnownProvider(args: readonly string[]): string | undefined {
  const message = codeWorkerProviderRefusal(args);
  if (message !== undefined) throw new UnknownProviderNameError(message);
  return providerArgument(args);
}

/** The subcommands whose run builds the provider `--provider` names, by their first names (each has aliases, such as `run` for `chat`). */
export const CODE_WORKER_PROVIDER_SUBCOMMANDS = ["chat", "continue", "repl", "mailbox-run", "daemon"] as const;

/**
 * The refusal of `omega code-worker --provider <name>` with no subcommand before it (exit code 2, lead ruling 497 (c)): it
 * lists {@link CODE_WORKER_PROVIDER_SUBCOMMANDS} and never shows the name. It was `Unknown code-worker command: --provider`
 * with exit code 1, which is also where the `=` refusal's advice ("give --provider and its value as two arguments") led.
 */
export function codeWorkerProviderWithoutSubcommandMessage(): string {
  const names = CODE_WORKER_PROVIDER_SUBCOMMANDS;
  return `omega code-worker takes --provider after a subcommand, so nothing was run. Give one of ${names.slice(0, -1).join(", ")} or ` +
    `${names.at(-1)!} first, as in: omega code-worker chat --provider <name> --task <task>`;
}

/**
 * The subcommands whose run reads no `--provider` (follow-up of lead ruling 497, 2026-10-26): `eval`, with its aliases
 * `evaluate` and `score`, scores a stored interactive session from its recorded metrics and runs no model. Every other
 * subcommand reads the flag: chat, continue, repl, mailbox-run and daemon build the provider it names
 * ({@link CODE_WORKER_PROVIDER_SUBCOMMANDS}), and status, brief, answer-supervisor-ask and proof copy it into the chat and
 * continue commands they print (`codeWorkerProviderCommandArgs` in code-worker-command.ts). eval ignored it, or read the
 * name after it as the record id. provider-local-server-and-providerless.test.ts derives this list from `codeWorkerCommand`'s
 * dispatch and each subcommand's readers; its first name is the one a refusal shows.
 */
export const CODE_WORKER_PROVIDERLESS_SUBCOMMANDS: readonly string[] = ["eval", "evaluate", "score"];

/**
 * The refusal (exit code 2) of `--provider` in any form (`--provider <name>`, `--provider` with nothing or a flag after it,
 * `--provider=<name>`) given to a subcommand in {@link CODE_WORKER_PROVIDERLESS_SUBCOMMANDS}, before anything runs, or
 * `undefined`. It names that subcommand by its first name and the subcommands that run a provider, never the name given.
 */
export function codeWorkerProviderlessProblem(command: string, args: readonly string[]): CodeWorkerArgumentProblem | undefined {
  if (!CODE_WORKER_PROVIDERLESS_SUBCOMMANDS.includes(command)) return undefined;
  if (!args.some((arg) => arg === "--provider" || arg.startsWith("--provider="))) return undefined;
  const names = CODE_WORKER_PROVIDER_SUBCOMMANDS;
  return {
    message: `omega code-worker ${CODE_WORKER_PROVIDERLESS_SUBCOMMANDS[0]!} reads no --provider, so nothing was run: it scores a stored ` +
      `session and runs no model. Give --provider to a subcommand that runs one (${names.slice(0, -1).join(", ")} or ${names.at(-1)!}), ` +
      "as in: omega code-worker chat --provider <name> --task <task>",
    exitCode: 2
  };
}
