/**
 * `omega chat --provider <name>`. The chat names its provider with `--backend`; `--provider` is the
 * flag of `omega code-worker` and of the one-shot commands, so the chat refuses it as an unknown flag. That refusal
 * now says which `--backend` to give instead: the backend the name selects, or, for a name the chat does not know,
 * the closest backends and every one it knows. It exits 2, a usage error, and nothing is run. A start with other
 * unknown flags and no `--provider` keeps `formatUnknownChatTuiFlagError` and exit code 1.
 */
import { chatBackendNames } from "../backend-name-refusal.js";
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog.js";
import { UNKNOWN_PROVIDER_EXIT_CODE, unknownProviderMessage } from "../provider-name-refusal.js";
import { codeWorkerUnrecognisedOption } from "../code-worker-refusal-names.js";
import type { ChatCommandIo } from "../chat/types.js";
import { writeOut } from "../chat/utils.js";
import { formatUnknownChatTuiFlagError } from "./tui-routing.js";

/** The text the chat prints for its unknown launch flags, and its exit code. */
export interface ChatUnknownFlagRefusal {
  readonly text: string;
  readonly exitCode: number;
}

const LEAD = "omega chat did not start: it names the provider with --backend, not --provider";

/** The value of `--provider` (`--provider <name>` or `--provider=<name>`) in `args`, or `undefined` when it has none. */
function providerFlagValue(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token.startsWith("--provider=")) return token.slice("--provider=".length) || undefined;
    if (token === "--provider") {
      const next = args[index + 1];
      return next !== undefined && next !== "" && !next.startsWith("--") ? next : undefined;
    }
  }
  return undefined;
}

/** The refusal of a `--provider` given to `omega chat`: the backend it meant, or the closest ones. */
export function chatProviderFlagMessage(args: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  const typed = providerFlagValue(args);
  const known = chatBackendNames(env);
  if (typed === undefined) return `${LEAD} <name>, so nothing was run. Known: ${known.map((name) => name.name).join(", ")}.`;
  const entry = chatProviderCatalogEntryForBackend(typed);
  const custom = known.find((candidate) => candidate.name.toLowerCase() === typed.trim().toLowerCase());
  const backend = entry?.backend ?? custom?.name;
  if (backend !== undefined) return `${LEAD}, so nothing was run. Start again with --backend ${backend}.`;
  return goneProviderMessage(typed, env) ?? unknownProviderMessage({ lead: `${LEAD}, and has no backend`, flag: "--provider", source: "", typed, known });
}

/**
 * What the chat prints for `unknown` (its unknown launch flags in `args`), and the exit code: with `--provider` among them,
 * {@link chatProviderFlagMessage}, each other unknown flag by its position only, and exit code 2;
 * else `formatUnknownChatTuiFlagError` and exit code 1, as before. */
export function chatUnknownFlagRefusal(unknown: readonly string[], args: readonly string[], env: NodeJS.ProcessEnv = process.env): ChatUnknownFlagRefusal {
  if (!unknown.includes("--provider")) return { text: formatUnknownChatTuiFlagError(unknown), exitCode: 1 };
  const others = unknown.filter((flag) => flag !== "--provider");
  const text = `${chatProviderFlagMessage(args, env)}\n${others.length > 0 ? chatOtherUnknownFlagsText(others, args) : ""}`;
  return { text, exitCode: UNKNOWN_PROVIDER_EXIT_CODE };
}

/** Writes {@link chatUnknownFlagRefusal}'s text to the chat's output and returns its exit code. */
export function writeChatUnknownFlagRefusal(io: ChatCommandIo, unknown: readonly string[], args: readonly string[]): number {
  const refusal = chatUnknownFlagRefusal(unknown, args, io.env ?? process.env);
  writeOut(io, refusal.text);
  return refusal.exitCode;
}

/**
 * The chat's unknown launch flags other than `--provider`, named only by their position in `args` (argument 1 is the first
 * word after `omega chat`), never by any of their text, then the flags the chat takes.
 */
function chatOtherUnknownFlagsText(others: readonly string[], args: readonly string[]): string {
  const positions = others.map((flag) => args.findIndex((token) => token === flag || token.startsWith(`${flag}=`)) + 1).filter((position) => position > 0);
  const supported = formatUnknownChatTuiFlagError(others).split("\n").find((line) => line.startsWith("Supported flags: ")) ?? "";
  return `omega chat did not start: it also does not take ${positions.map(codeWorkerUnrecognisedOption).join(", ")}.\n${supported}\n`;
}
import { goneProviderMessage } from "../gone-provider.js"; // imported last (imports are hoisted) so the line numbers above are unchanged
