import path from "node:path";
import { augmentArgsWithConfig, loadChatConfig } from "../chat/config.js";
import type { ChatCommandIo } from "../chat/types.js";
import {
  addedEndpointChoice,
  agreedEnvKey,
  chatRouteNamed,
  chatVendorName,
  personAtTerminal,
  personChatChoice,
  readChatModelMemory,
  refuseEnvKey,
  rememberEnvKey,
  storedChatVendors,
  withoutRefusedEnvKeys,
  type EnvKey,
} from "../chat/unnamed-model.js";
import { hasFlag, valueAfter } from "../chat/utils.js";
import type { ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES, vendorEnvApiKey, vendorsByEnvKey } from "../connect/vendor-metadata.js";
import { regExpExec } from "../own-fields.js";
import { stopStartupProgress } from "../startup-progress.js";
import { localOnlyRemoteRefusal } from "../local-only-guard.js";

/**
 * A key that is only in the environment costs money on a provider nobody chose for this chat. So at a terminal the
 * chat asks once, with two lines to choose from: one uses it, the other (and Esc) leads to setup, and either is remembered by the
 * variable's name.
 * Nothing is asked of a script, `--json`, piped input, a prompt argument or a CI run, nor with `--no-onboarding`.
 */
export type EnvKeyAnswer = "yes" | "no" | "leave";

/** The flags that name another place for the chat to run, or ask for no first-run question. */
const NOT_ASKED_FLAGS = [
  "--demo",
  "--no-onboarding",
  "--onboarding",
  "--getstarted",
  "--json",
  "--managed-agent-tui",
] as const;
const NOT_ASKED_ENV = [
  "OMEGA_WORKSPACE_TUI",
  "OMEGA_WORKSPACE_TUI_SERVER_URL",
  "OMEGA_DAEMON_URL",
  "OMEGA_MANAGED_DAEMON_URL",
  "OMEGA_BASE_URL",
] as const;
/** `--workspace-server`, `--workspace-remote`, `--workspace-transport`. */
const NOT_ASKED_PREFIXES = ["--workspace-", "--tui-workspace-"] as const;

/** The key to ask about, or `undefined` when this launch is not asked. */
export async function envKeyToAsk(
  args: readonly string[],
  io: ChatCommandIo,
  terminal?: boolean,
): Promise<EnvKey | undefined> {
  const found = await keyOfLaunch(args, io, terminal);
  return found === undefined || isAgreed(found, io.env ?? process.env) ? undefined : found;
}

const isAgreed = ({ envVar }: EnvKey, env: NodeJS.ProcessEnv): boolean =>
  readChatModelMemory(env).envKeys.includes(envVar);

/** The key that a launch without a place to run could use: one the person has not said no to. */
async function keyOfLaunch(
  args: readonly string[],
  io: ChatCommandIo,
  terminal = process.stdin.isTTY === true && process.stdout.isTTY === true,
): Promise<EnvKey | undefined> {
  const env = io.env ?? process.env;
  if (io.provider !== undefined || !personAtTerminal(io, false, terminal)) return undefined;
  if (
    NOT_ASKED_FLAGS.some((flag) => hasFlag(args, flag)) ||
    NOT_ASKED_ENV.some((name) => Boolean(env[name]?.trim()))
  )
    return undefined;
  const { refusedEnvKeys } = readChatModelMemory(env);
  const launch = savedLaunchArgs(args, io);
  const model = modelWithoutPlace(launch);
  const has = model === undefined ? () => true : await whoHas(model);
  const key = vendorsByEnvKey(env).filter(has).flatMap((vendor): EnvKey[] => {
    if (localOnlyRemoteRefusal({ env, provider: vendor }) !== undefined) return [];
    const envVar =
      VENDOR_PROFILES[vendor].keyless === true ? undefined : vendorEnvApiKey(vendor, env)?.envVar;
    return envVar === undefined || refusedEnvKeys.includes(envVar) ? [] : [{ vendor, envVar }];
  })[0];
  if (key === undefined || (model === undefined && agreedEnvKey(env) !== undefined)) return undefined;
  if (args.some((arg) => NOT_ASKED_PREFIXES.some((prefix) => arg.startsWith(prefix))))
    return undefined;
  if (chatRouteNamed(model === undefined ? launch : [], env) || (await storedChatVendors(env)).size > 0)
    return undefined;
  // An endpoint the person added answers this chat: no other provider's key is needed for it.
  if ((await addedEndpointChoice(launch, env)) !== undefined) return undefined;
  return (await savedKeysCanBeRead(key.vendor, env)) ? key : undefined;
}

/**
 * The model of `--model claude-opus-5-5`, which says what to ask and not where. The key of a company that has this model is what
 * the start lacks, so the question is about that one; without it the chat could only say that the model has no place to run.
 */
function modelWithoutPlace(launch: readonly string[]): string | undefined {
  const model = valueAfter(launch, "--model")?.trim();
  const isPlaced = valueAfter(launch, "--backend") !== undefined || launch.some((arg) => arg.startsWith("--backend="));
  return model === "" || isPlaced ? undefined : model;
}

/** Whether a company's list has `model`, also by its short name. The lists are read only for a launch that names one. */
async function whoHas(model: string): Promise<(vendor: ConnectVendor) => boolean> {
  const [{ canonicalizeModelAlias }, { catalogModelIdsForVendor }] = await Promise.all([
    import("../connect/model-aliases.js"),
    import("../connect/models-dev.js"),
  ]);
  return (vendor) => catalogModelIdsForVendor(vendor).includes(canonicalizeModelAlias(vendor, model));
}

/** `Found a key for OpenAI on this computer (OPENAI_API_KEY).`, with the host when a base URL sends the key elsewhere. */
export function envKeyQuestion(key: EnvKey, env: NodeJS.ProcessEnv): string {
  const host = customHost(key.vendor, env);
  return `Found a key for ${chatVendorName(key.vendor)}${host === undefined ? "" : ` at ${host}`} on this computer (${key.envVar}).`;
}

function customHost(vendor: ConnectVendor, env: NodeJS.ProcessEnv): string | undefined {
  const url =
    vendor === "openai"
      ? env["OPENAI_BASE_URL"]
      : vendor === "anthropic"
        ? env["ANTHROPIC_BASE_URL"]
        : undefined;
  return url !== undefined && URL.canParse(url.trim()) ? new URL(url.trim()).host : undefined;
}

/** The terminal the question is read from; `process.stdin` and `process.stdout` in the CLI. */
export interface EnvKeyTerminal {
  readonly stdin: NodeJS.EventEmitter & {
    isRaw?: boolean;
    setRawMode?(raw: boolean): unknown;
    resume(): unknown;
    pause(): unknown;
  };
  readonly write: (text: string) => unknown;
  /** Gets what a person typed for the chat meanwhile. None of it answers the question. */
  readonly typed?: (words: TypedWords) => void;
}

/** What a person typed before the chat was there. `message`: one line that ended with Enter, so it is sent. `draft`: it waits in the box. */
export interface TypedWords {
  readonly message?: string;
  readonly draft?: string;
}

/** A word that was meant for the question. */
const LONE_ANSWER = /^\s*(?:y|yes|n|no|1|2)\s*$/iu;
const PASTE_MARK = /\u001b\[20[01]~/u;
/** The sequences for arrows, Home and their like, for the marks of a paste, and a lone Esc. */
const KEY_SEQUENCES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|O[A-Za-z]|[^[O]?)/gu;

/** What stands in a line editor behind these keys: Backspace and Ctrl+U take signs away. */
function textOf(keys: string): string {
  let text = "";
  for (const sign of Array.from(keys.replace(KEY_SEQUENCES, "").replace(/\r\n?/gu, "\n"))) {
    if (sign === "\u007f" || sign === "\b") text = Array.from(text).slice(0, text.endsWith("\n") ? undefined : -1).join("");
    else if (sign === "\u0015") text = text.slice(0, text.lastIndexOf("\n") + 1);
    else if (sign === "\n" || sign === "\t" || !/\p{Cc}/u.test(sign)) text += sign;
  }
  return text;
}

/**
 * The words among the keys that came before the question and over it. Only one line that a hand ended with Enter before the question goes out
 * by itself: more lines, a paste, and what was typed over the question wait in the box. A key is never kept.
 */
export function wordsTyped(before: string, over: string): TypedWords {
  const first = textOf(before);
  const then = LONE_ANSWER.test(textOf(over)) ? "" : textOf(over);
  if (holdsKey(first) || holdsKey(then) || holdsKey(first + then)) return {};
  const lines = first.split("\n").filter((line) => line.trim() !== "");
  const isSent = lines.length === 1 && first.endsWith("\n") && !PASTE_MARK.test(before);
  const draft = (isSent ? then : first + then).trim();
  return { ...(isSent ? { message: lines[0]!.trim() } : {}), ...(draft === "" ? {} : { draft }) };
}

/** Quiet before the question is shown, and how long after it a key still counts as typed before it was seen. */
export const ENV_KEY_QUIET_MS = 150;
export const ENV_KEY_UNSEEN_MS = 300;
/** The pause after any other key: letters mean a message is being typed, and the Enter that ends it is no answer. */
export const ENV_KEY_TYPING_MS = 1_000;

/** What can be chosen, the first one marked. Up and Down move the mark, Enter takes the marked line, Esc is the second one. */
export const ENV_KEY_CHOICES = ["Use it", "Choose something else"] as const;
const choiceRows = (marked: number): string =>
  ENV_KEY_CHOICES.map((words, index) => `${index === marked ? "❯" : " "} ${words}\n`).join("");
/** An arrow in one piece. */
const ARROW = /^\u001b[[O]([AB])$/u;

/**
 * Asks and reads one answer. What was typed before the question could be read never answers it: keys are dropped until the
 * terminal has been quiet, and for a moment after the question appears. A letter and a paste are not
 * answers, and Enter or Esc counts again only once the typing has stopped.
 */
export async function askEnvKeyQuestion(
  question: string,
  terminal: EnvKeyTerminal,
): Promise<EnvKeyAnswer> {
  const { stdin, write } = terminal;
  let before = "", over = "";
  const wasRaw = stdin.isRaw === true;
  return await new Promise<EnvKeyAnswer>((resolve) => {
    let shown = false;
    let typedBefore = false;
    let marked = 0;
    const mark = (line: number): void => {
      if (line === marked) return;
      marked = line;
      write(`\u001b[${ENV_KEY_CHOICES.length}A\r\u001b[J${choiceRows(marked)}`);
    };
    let seen = false;
    let timer: NodeJS.Timeout;
    let escape: NodeJS.Timeout | undefined;
    const settle = (answer: EnvKeyAnswer): void => {
      clearTimeout(timer);
      clearTimeout(escape);
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      if (!wasRaw) stdin.setRawMode?.(false);
      stdin.pause();
      if (shown && answer !== "leave") mark(answer === "yes" ? 0 : 1); // what stays on the screen says what was chosen
      if (answer !== "leave") terminal.typed?.(wordsTyped(before, over));
      resolve(answer);
    };
    // Each key that is no answer starts the pause again.
    const typing = (): void => {
      seen = false;
      clearTimeout(timer);
      timer = setTimeout(() => {
        seen = true;
      }, ENV_KEY_TYPING_MS);
    };
    const onData = (chunk: Buffer | string): void => {
      const keys = chunk.toString();
      if (keys.includes("\u0003")) return settle("leave");
      if (!shown) {
        before += keys;
        typedBefore = true;
        clearTimeout(timer);
        timer = setTimeout(show, ENV_KEY_QUIET_MS);
        return;
      }
      const isUnseen = !seen || escape !== undefined;
      if (isUnseen) over += keys;
      if (!seen) return typing();
      // Over a slow line an arrow key can arrive as Esc and then `[A`: a lone Esc counts once nothing follows it.
      if (escape !== undefined) {
        clearTimeout(escape);
        escape = undefined;
        return typing();
      }
      if (keys === "\r" || keys === "\n" || keys === "\r\n") return settle(marked === 0 ? "yes" : "no");
      const arrow = regExpExec(ARROW, keys)?.[1];
      if (arrow !== undefined) return mark(arrow === "A" ? 0 : 1);
      over += keys;
      if (keys === "\u001b") escape = setTimeout(() => settle("no"), 60);
      else typing();
    };
    const onEnd = (): void => settle("leave");
    const show = (): void => {
      shown = true;
      write(`${question}\n${choiceRows(marked)}`);
      const unseen = typedBefore ? ENV_KEY_TYPING_MS : ENV_KEY_UNSEEN_MS;
      timer = setTimeout(() => {
        seen = true;
      }, unseen);
    };
    stdin.setRawMode?.(true);
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.resume();
    timer = setTimeout(show, ENV_KEY_QUIET_MS);
  });
}

/** What the launch does after the question: go on with these arguments and the words that were typed meanwhile, or stop with an exit code. */
export type EnvKeyLaunch =
  | { readonly args: readonly string[]; readonly firstMessage?: string; readonly draft?: string }
  | { readonly exitCode: number };

/** Asks when {@link envKeyToAsk} finds a key, remembers a yes, and on a no opens setup before the chat goes on. */
export async function launchWithEnvKeyQuestion(
  args: readonly string[],
  io: ChatCommandIo,
  fullScreen: boolean,
): Promise<EnvKeyLaunch> {
  const key = await keyOfLaunch(args, io);
  if (key === undefined) return { args };
  const env = io.env ?? process.env;
  // A model that was named alone goes to the company that has it, now and with every later start.
  const isNamed = modelWithoutPlace(savedLaunchArgs(args, io)) !== undefined;
  const placed = { args: [...args, "--backend", key.vendor] };
  if (isAgreed(key, env)) return isNamed ? placed : { args };
  stopStartupProgress();
  await firstScreen()?.leave();
  let typed: TypedWords = {};
  const answer = await askEnvKeyQuestion(envKeyQuestion(key, env), {
    stdin: process.stdin,
    write: (text) => process.stdout.write(text),
    typed: (words) => void (typed = words),
  });
  if (answer === "leave") return { exitCode: 130 };
  const words = besideFirst(typed, io.firstMessage !== undefined);
  if (answer === "yes") {
    // The shortest way in begins with the newest model of the key, like every other one. A model that was named stays.
    const { beginWithNewest, priceOfNewest, sayOnTheScreen } = await import("../chat/newest-model-of-key.js");
    const value = vendorEnvApiKey(key.vendor, env)?.value;
    const newest = value === undefined || isNamed ? undefined : await beginWithNewest({ vendor: key.vendor, key: value, env, fetch: io.fetch });
    const price = priceOfNewest(key.vendor, newest, env);
    if (price !== undefined) (fullScreen ? sayOnTheScreen : (line: string) => process.stdout.write(`${line}\n`))(price);
    if (!fullScreen) sayNotSent(words.draft);
    if (rememberEnvKey(env, key.envVar)) return { ...(isNamed ? placed : { args }), ...words };
    // A home that can not be written costs the question again next time, not this chat.
    agreeInThisRun(profileHome(env), key.envVar);
    return { ...placed, ...words };
  }
  refuseEnvKey(env, key.envVar);
  if (fullScreen) return { args, ...words }; // nothing is set up then, so the chat opens the ways to connect
  sayNotSent(words.draft);
  if (words.firstMessage !== undefined) return (await setupForHeldMessage(words.firstMessage, args, io)) ? { args, firstMessage: words.firstMessage } : { exitCode: 1 }; // it was shown, as for every held message
  const exitCode = await runTerminalSetup(args, io);
  return exitCode === 130 ? { exitCode } : { args };
}

/** `omega "my question"` has its first message already: then the typed one waits in the box too. */
function besideFirst({ message, draft }: TypedWords, hasFirst: boolean): { readonly firstMessage?: string; readonly draft?: string } {
  const waits = [...(hasFirst && message !== undefined ? [message] : []), ...(draft === undefined ? [] : [draft])].join("\n");
  return { ...(message !== undefined && !hasFirst ? { firstMessage: message } : {}), ...(waits === "" ? {} : { draft: waits }) };
}

/** The line chat has no box in which words can wait, so it shows them. */
function sayNotSent(words: string | undefined): void {
  if (words !== undefined) process.stdout.write(`\n  What you typed before was not sent:\n  ${printableName(words)}\n\n`);
}

function launchWorkspace(args: readonly string[], io: ChatCommandIo): string {
  return path.resolve(io.workspace ?? valueAfter(args, "--workspace") ?? process.cwd());
}

/** The arguments with the saved chat config's backend and model; an unreadable config names none, and the chat's own start reports it. */
function savedLaunchArgs(args: readonly string[], io: ChatCommandIo): readonly string[] {
  try {
    return augmentArgsWithConfig(
      args,
      loadChatConfig(launchWorkspace(args, io), io.env ?? process.env),
    );
  } catch {
    return args;
  }
}

/** `--model auto` names no provider: whether one is there now is decided without it. */
function withoutAutoModel(args: readonly string[]): readonly string[] {
  if (valueAfter(args, "--model")?.trim().toLowerCase() !== "auto") return args;
  const at = args.indexOf("--model");
  return args.filter((arg, index) => !arg.startsWith("--model=") && (at < 0 || (index !== at && index !== at + 1)));
}

/** `omega setup` for line mode, without a key the person said no to. `--add`: it asks even when another one is ready. */
async function runTerminalSetup(args: readonly string[], io: ChatCommandIo): Promise<number> {
  const { setupCommand } = await import("../setup-command.js");
  return await setupCommand(["--add"], {
    stdout: process.stdout,
    env: withoutRefusedEnvKeys(io.env ?? process.env),
    workspaceRoot: launchWorkspace(args, io),
  });
}

/**
 * Line mode's first message with no model: the chat ended with the message kept, setup runs here, and the caller starts
 * the chat again with the message first. False when setup connected nothing; the message is then shown, not lost.
 */
export async function setupForHeldMessage(
  message: string,
  args: readonly string[],
  io: ChatCommandIo,
): Promise<boolean> {
  process.stdout.write(
    "\n  No AI model is connected yet. Your message is kept and sent once one is.\n\n",
  );
  await runTerminalSetup(args, io);
  const env = io.env ?? process.env;
  const saved = withoutAutoModel(savedLaunchArgs(args, io));
  if (
    chatRouteNamed(saved, env) ||
    ((await personChatChoice(saved, env)) ?? (await addedEndpointChoice(saved, env))) !== undefined
  )
    return true;
  process.stdout.write(
    `\n  No model was connected, so this message was not sent:\n  ${message}\n  Connect one with \`omega setup\`, or try the offline demo with \`omega chat --backend echo\`.\n`,
  );
  return false;
}

/** Saved keys that can not be read stop a chat on this provider, so a yes would only end the start. */
async function savedKeysCanBeRead(vendor: ConnectVendor, env: NodeJS.ProcessEnv): Promise<boolean> {
  return await keyStoreFor(vendor, env)
    .load()
    .then(
      () => true,
      () => false,
    );
}

/**
 * For a chat with no model: true when the file with the saved keys can not be read, which stderr then says in one line
 * with the reason and the way out. Setup reads that file first, so it could connect nothing: the message that waited for
 * it would be lost, and the offline echo answers instead.
 */
export async function noteClosedSavedKeys(io: ChatCommandIo): Promise<boolean> {
  const env = io.env ?? process.env;
  const store = savedKeyStore(env);
  try {
    await store.load();
    return false;
  } catch (error) {
    const why =
      omegaHomePermissionLine(error, env) ??
      ((error as NodeJS.ErrnoException).code === "ENOTDIR"
        ? "A file is in the place of a folder in this path: move it away."
        : (error as Error).message);
    const line = `omega chat: your saved keys in ${store.file} cannot be read, so no AI model can be connected. ${why}`;
    (io.stderr ?? process.stderr).write(`${line.replace(/\p{Cc}+/gu, " ")}\n`);
    return true;
  }
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { keyStoreFor, savedKeyStore } from "../chat/key-stores.js";
import { omegaHomePermissionLine } from "../omega-home-permission.js";
import { profileHome } from "../chat/profiles.js";
import { agreeInThisRun } from "../connect/agreed-key.js";
import { firstScreen } from "../chat/first-screen.js";
import { holdsKey } from "../chat/typed-keys.js";
import { printableName } from "../chat/directory-trust-preview.js";
