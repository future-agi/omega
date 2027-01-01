/**
 * Two launch arguments `omega chat` used to drop without a word, both reached from scripts:
 *
 * - A prompt given as an argument (`omega chat --json "hello"`). Every token that is not a flag or a
 *   flag's value was ignored, so the command opened a session, read no turn, printed nothing and exited 0.
 *   {@link chatPromptArgument} collects those tokens; chat runs them as one turn and exits.
 * - `--model <backend>:<model>` with no `--backend`, the form `omega agents run --model` takes. The colon
 *   form is not a registry route (`<provider>/<model>`), so it was read as a bare model id with no backend,
 *   and chat fell back to the offline echo model. {@link expandBackendModelArgument} turns it into
 *   `--backend <backend> --model <model>`, so a missing key fails with that backend's own message.
 */
import path from "node:path";

import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog-data.js";
import type { ChatAttachmentRef } from "../chat/attachment-input.js";
import { chatLaunchFlagTakesValue } from "./launch-flag-redirects.js";
import { PASSED_OVER_TOKEN, passedOverFlag } from "./joined-flags.js";
import { CHAT_TUI_VALUE_FLAGS } from "./tui-routing.js";

export interface ChatPromptArgument {
  /** The prompt: the positional tokens joined with single spaces. */
  readonly text: string;
  /** The launch arguments without the prompt tokens. */
  readonly rest: readonly string[];
}

export interface ChatAttachmentArguments {
  /** The launch arguments without attachment flags or their values. */
  readonly rest: readonly string[];
  /** Attachment paths in the order they appeared on the command line. */
  readonly attachments: readonly ChatAttachmentRef[];
}

/**
 * The launch arguments at `--`: the flags before it, and the prompt text after it with the `--` itself. Every reader of a
 * flag reads `flags` only, so that a prompt may hold the words of any flag.
 */
export function splitAtPromptText(args: readonly string[]): {
  readonly flags: readonly string[];
  readonly promptText: readonly string[];
} {
  const end = args.indexOf("--");
  return end < 0
    ? { flags: args, promptText: [] }
    : { flags: args.slice(0, end), promptText: args.slice(end) };
}

/**
 * The launch arguments with each `--flag=value` that counts as the two arguments `--flag value`, the form every reader of
 * them knows. Where 1.9 passed over the flag (joined-flags.ts), {@link PASSED_OVER_TOKEN} keeps its place: without it
 * the prompt after `--continue --project=p` would be read as a title. A value that starts with `-` stays as typed for its
 * own reader or `chatLaunchError` to refuse, since a reader of the two words skips it. `--continue=<title>` is
 * {@link withoutScriptTitle}'s. What follows `--` is prompt text.
 */
/**
 * Normalize short chat launch flags (`-c` / `-c=<title>` -> `--continue` / `--continue=<title>`,
 * `-r` / `-r=<title>` -> `--resume` / `--resume=<title>`) before `--` so `omega chat -c` matches
 * `omega -c` and `omega chat --continue`, while leaving anything after `--` (e.g. `-p -- "-c"`) untouched.
 */
export function normalizeChatShortFlags(args: readonly string[]): readonly string[] {
  const { flags, promptText } = splitAtPromptText(args);
  const normalized = flags.map((token) => {
    if (token === "-c") return "--continue";
    if (token.startsWith("-c=")) return `--continue=${token.slice(3)}`;
    if (token === "-r") return "--resume";
    if (token.startsWith("-r=")) return `--resume=${token.slice(3)}`;
    return token;
  });
  return [...normalized, ...promptText];
}

export function separateFlagValues(args: readonly string[]): readonly string[] {
  const { flags, promptText } = splitAtPromptText(normalizeChatShortFlags(args));
  return [
    ...flags.flatMap((token) => {
      if (passedOverFlag(token) !== undefined || token.trim() === "--continue=") return [PASSED_OVER_TOKEN];
      const [, flag, value] = /^(--[a-z-]+)=(.*\S.*)$/su.exec(token) ?? [];
      if (flag === undefined || value === undefined || !chatLaunchFlagTakesValue(flag, CHAT_TUI_VALUE_FLAGS)) return [token];
      if (!value.startsWith("-") && !flags.includes(flag)) return [flag, value];
      return RAN_WITH_ANY_VALUE.has(flag) ? [PASSED_OVER_TOKEN] : [token];
    }),
    ...promptText,
  ];
}

/** A script's chat ran with any joined value of these, also beside the two-word form: 1.9 read them elsewhere or not at all. */
const RAN_WITH_ANY_VALUE: ReadonlySet<string> = new Set([
  "--backend", "--model", "--org", "--mcp", "--workspace-server", "--workspace-server-url",
  "--workspace-server-api-key-env", "--workspace-api-key-env", "--server-api-key-env",
]);

/**
 * `flags` where a script gave `--continue=<title>`, which 1.9 passed over: only a person who starts the full screen
 * (`opens`), where the shell completes that form, opens the saved chat with it.
 */
export function withoutScriptTitle(flags: readonly string[], opens: boolean): readonly string[] {
  return opens ? flags : flags.map((token) => (token.startsWith("--continue=") ? PASSED_OVER_TOKEN : token));
}

/** Extract repeatable launch-level --image and --attach flags without changing their order. */
export function chatAttachmentArguments(args: readonly string[]): ChatAttachmentArguments {
  const rest: string[] = [];
  const attachments: ChatAttachmentRef[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    const equals = token.indexOf("=");
    const flag = equals < 0 ? token : token.slice(0, equals);
    if (flag !== "--image" && flag !== "--attach") {
      rest.push(token);
      continue;
    }
    const value = equals < 0 ? args[index + 1] : token.slice(equals + 1);
    if (value !== undefined && value.length > 0 && (equals >= 0 || !value.startsWith("--"))) {
      attachments.push({ kind: flag === "--image" ? "image" : "file", path: value });
      if (equals < 0) index += 1;
    }
  }
  return { rest, attachments };
}

/** Whether a token is read as a flag. A dash with white space and a word behind it is not: no flag has that form, and a list in a message has. */
const isFlagToken = (token: string): boolean => token.startsWith("-") && !/^-\s+\S/u.test(token);

/**
 * The positional tokens of a chat launch, joined into one prompt, or `undefined` when there are none.
 * A value flag consumes the next token when that token is not itself a flag, as `unknownChatTuiFlags`
 * and `valueAfter` read it, so `--model gpt-5` keeps its value. `--continue` is a switch; chat-command.ts turns a title after it into `--continue=<title>` first.
 * A token that starts with `-` is never part of the prompt, except one like `- milk and eggs`: {@link isFlagToken}.
 */
export function chatPromptArgument(args: readonly string[]): ChatPromptArgument | undefined {
  const prompt: string[] = [];
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") {
      prompt.push(...args.slice(index + 1));
      break;
    }
    if (isFlagToken(token)) {
      rest.push(token);
      const takesValue = !token.includes("=") && chatLaunchFlagTakesValue(token, CHAT_TUI_VALUE_FLAGS);
      const next = args[index + 1];
      if (takesValue && next !== undefined && !next.startsWith("--")) {
        rest.push(next);
        index += 1;
      }
      continue;
    }
    prompt.push(token);
  }
  const text = prompt.join(" ").trim();
  return text.length > 0 ? { text, rest } : undefined;
}

/** What a chat says that has nothing to answer. */
export const NO_MESSAGE = 'No message. Try: omega chat -p "your question"';
/** What `-p` without words says where no person reads it: a script can know this sentence. */
export const EMPTY_PROMPT = "omega chat did not start: prompt must not be empty.";
export const noMessage = (): string => (process.stderr.isTTY === true ? NO_MESSAGE : EMPTY_PROMPT);

/** `-c` and `-c=<title>`, as `omega -c` accepts them, are `--continue` and `--continue=<title>`. */
export function withContinueFlag(args: readonly string[]): readonly string[] {
  const { flags, promptText } = splitAtPromptText(args);
  const asContinue = (token: string): string =>
    token === "-c" ? "--continue" : token.startsWith("-c=") ? `--continue=${token.slice(3)}` : token;
  return [...flags.map(asContinue), ...promptText];
}

/** `--print` and `--prompt`, as other command-line chats spell it, are `-p`. */
export function withAskWord(args: readonly string[]): readonly string[] {
  const { flags, promptText } = splitAtPromptText(args);
  const asWord = (token: string): readonly string[] => {
    const found = /^--(?:print|prompt)(?:=(?!-)(.*))?$/su.exec(token);
    return found === null ? [token] : ["-p", ...(found[1] === undefined ? [] : [found[1]])];
  };
  return [...flags.flatMap(asWord), ...promptText];
}

/**
 * `-p` without words: the message is what the pipe brings. Empty words (`-p ""`) are a mistake of the caller, and nothing is waited for.
 * `-p -` has always been a chat of lines, a message each.
 */
export function asksForPipe(args: readonly string[]): boolean {
  return splitAtPromptText(args).flags.includes("-p") && chatPromptArgument(args) === undefined && !args.some((token) => token === "-" || token.trim() === "");
}

/**
 * True when the caller explicitly passed a prompt argument that is empty/whitespace
 * (e.g. `omega chat ""` or `omega chat -p ""` or `omega chat -p`), so the CLI rejects it
 * immediately with a usage error instead of falling through into interactive mode.
 */
export function hasEmptyChatPromptArgument(args: readonly string[]): boolean {
  let sawPromptFlag = false;
  const prompt: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") {
      prompt.push(...args.slice(index + 1));
      break;
    }
    if (token === "-p" || token === "--prompt") {
      sawPromptFlag = true;
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) continue; // the words can stand before it
      prompt.push(next);
      index += 1;
      continue;
    }
    if (token.startsWith("--prompt=")) {
      sawPromptFlag = true;
      prompt.push(token.slice("--prompt=".length));
      continue;
    }
    if (isFlagToken(token)) {
      const takesValue = token === "--continue" || (!token.includes("=") && chatLaunchFlagTakesValue(token, CHAT_TUI_VALUE_FLAGS)); // the word after --continue is never the empty prompt
      const next = args[index + 1];
      if (takesValue && next !== undefined && !next.startsWith("--")) {
        index += 1;
      }
      continue;
    }
    prompt.push(token);
  }
  if (prompt.length === 0) return sawPromptFlag;
  return prompt.join(" ").trim().length === 0;
}

/** One turn of input: the prompt, then end of input, so chat answers it and exits. */
export async function* singleTurnInput(text: string): AsyncIterable<string> {
  yield text;
}

/**
 * `--model <backend>:<model>` with no `--backend` becomes `--backend <backend> --model <model>` when
 * `<backend>` is a chat backend (`openai:gpt-4o-mini`, `ollama:qwen2.5:3b`). Anything else is returned
 * unchanged: an explicit `--backend` wins, and a colon inside a bare model id (`qwen2.5:3b`) is not a
 * backend name. Neither is one before a size or `latest` (`mistral:7b`, `qwen:latest`): that is a local model's tag.
 */
/** Session-only plugin directories. Relative paths are anchored to the chat workspace, never written to the registry. */
export function pluginDirectoriesFromChatArgs(args: readonly string[], workspaceRoot: string): readonly string[] {
  const roots: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    const value = token === "--plugin-dir"
      ? args[index + 1]
      : token.startsWith("--plugin-dir=") ? token.slice("--plugin-dir=".length) : undefined;
    if (value !== undefined && value.length > 0 && !value.startsWith("--")) {
      roots.push(path.resolve(workspaceRoot, value));
      if (token === "--plugin-dir") index += 1;
    }
  }
  return [...new Set(roots)];
}

export function expandBackendModelArgument(launchArgs: readonly string[]): readonly string[] {
  const args = splitBackendAndModelFlags(launchArgs);
  if (args.includes("--backend") || args.some((arg) => arg.startsWith("--backend="))) {
    return args;
  }
  const index = args.indexOf("--model");
  const value = index >= 0 ? args[index + 1] : undefined;
  // The echo model needs no backend, so a backend saved in the chat config must not answer (and bill) for it.
  if (value === "echo") return [...args.slice(0, index), "--backend", "echo", ...args.slice(index)];
  const match = value === undefined ? null : /^([A-Za-z0-9._-]+):(\S.*)$/u.exec(value);
  if (match === null || chatProviderCatalogEntryForBackend(match[1]) === undefined || LOCAL_MODEL_TAG.test(match[2]!)) {
    return args;
  }
  return [...args.slice(0, index), "--backend", match[1]!, "--model", match[2]!, ...args.slice(index + 2)];
}

/** `7b`, `10.7b-instruct`, `270m`, `latest`: how Ollama tags a model. No provider's model id is one. */
const LOCAL_MODEL_TAG = /^(?:latest|\d+(?:\.\d+)?[bm](?:-.*)?)$/iu;

/** `--backend=<name>` and `--model=<id>` as two arguments: chat accepted the one-word form at launch and then read neither. */
export function splitBackendAndModelFlags(args: readonly string[]): readonly string[] {
  if (!args.some((arg) => /^--(?:backend|model)=/u.test(arg))) return args;
  const end = args.indexOf("--");
  return args.flatMap((token, index) => {
    const inline = end >= 0 && index >= end ? null : /^(--backend|--model)=(.*\S.*)$/su.exec(token);
    return inline === null ? [token] : [inline[1]!, inline[2]!];
  });
}
