/**
 * What a typed `omega chat` comes to, decided before React and Ink are loaded: the first screen of the full-screen chat
 * (fast-boot.tsx), a refusal that is printed here, or the start of `chatCommand`, which checks and asks more.
 * cli-fast-dispatch.ts asks the terminal for its background only when the first screen follows.
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  chatPromptArgument,
  expandBackendModelArgument,
  normalizeChatShortFlags,
  separateFlagValues,
  splitAtPromptText,
  withContinueFlag,
} from "../../chat-command/launch-args.js";
import { withPlainNames } from "../../chat-command/plain-names.js";
import {
  chatArgsWithResume,
  chatLaunchError,
  shouldRouteToChatTui,
} from "../../chat-command/tui-routing.js";
import { CONNECT_VENDORS, vendorEnvApiKey } from "../../connect/vendor-metadata.js";
import { loopTurn } from "../../loop-turn.js";
import { readPlainJsonSync } from "../../plain-file.js";
import { customProvidersPath } from "../custom-providers/path.js";
import { chatProviderCatalogEntryForBackend } from "../provider-catalog-data.js";

export type ChatStart =
  /** The first screen, with these arguments. With `checked`, the whole `chatCommand` runs behind it. */
  | { readonly kind: "screen"; readonly args: readonly string[]; readonly checked?: CheckedStart }
  /** Said and ended: the refusal is printed and the exit code is set. */
  | { readonly kind: "refused" }
  /** `chatCommand` takes it. */
  | { readonly kind: "other" };

/** What the first screen knows of a start that `chatCommand` checks behind it. */
export interface CheckedStart {
  /** What is said above the box while a saved chat is opened. */
  readonly opening?: string;
  /** The prompt of the command line. The chat sends it first. */
  readonly prompt?: string;
}

const OTHER: ChatStart = { kind: "other" };

export async function chatStart(
  typedArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  stdinIsTty: boolean = process.stdin.isTTY === true,
): Promise<ChatStart> {
  const { flags: rawArgs, promptText } = splitAtPromptText(separateFlagValues(normalizeChatShortFlags(typedArgs)));
  if (promptText.length > 0) return OTHER; // a prompt is one turn, which chatCommand runs
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) return OTHER;
  if (!shouldRouteToChatTui(rawArgs, {}, stdinIsTty)) return OTHER;
  if (!hasOnlyFastBootAllowedArgs(rawArgs)) return await checkedStart(rawArgs, env);

  // Step aside when managed settings apply so the full managed launch preflight can refuse
  // blocked `--model` or `--full-access` before Ink mounts (zero-core fast check).
  if (hasManagedSettingsPresent(env)) {
    return OTHER;
  }

  const refusal = chatLaunchError(rawArgs, env);
  if (refusal !== undefined) {
    if (refusal.exitCode === 2 && refusal.stdout !== true) process.stderr.write(refusal.message);
    else process.stdout.write(refusal.message);
    process.exitCode = refusal.exitCode;
    return { kind: "refused" };
  }

  const expandedArgs = expandBackendModelArgument(rawArgs);
  if (chatPromptArgument(expandedArgs) !== undefined) {
    return OTHER;
  }
  if (!hasFastBootKnownBackend(expandedArgs, env)) {
    return await checkedStart(rawArgs, env);
  }

  if (await asksAboutEnvKey(expandedArgs, env)) return OTHER;
  return { kind: "screen", args: expandedArgs };
}

/** A key only in the environment is asked about once, in one plain line before the full screen (env-key-question.ts). */
async function asksAboutEnvKey(args: readonly string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!CONNECT_VENDORS.some((vendor) => vendorEnvApiKey(vendor, env) !== undefined)) return false;
  const { hasNothingToAsk } = await import("../../chat-command/env-key-settled.js");
  if (await hasNothingToAsk(args, env)) return false;
  await loopTurn();
  await inPortions(PACKED_KEY_QUESTION);
  const { envKeyToAsk } = await import("../../chat-command/env-key-question.js");
  if ((await envKeyToAsk(args, { env })) === undefined) return false;
  await inPortions(PACKED_FULL_START).catch(() => {}); // `chatCommand` asks; what cannot be loaded is told where it is needed
  return true;
}
type Portions = readonly (string | (() => Promise<unknown>))[];
/** One portion after another. Keys are read between two of them. */
async function inPortions(portions: Portions): Promise<void> {
  for (const load of portions)
    if (typeof load === "function") {
      await load();
      await loopTurn();
    }
}
/** In the installed program: the files that the question needs, and those behind it. bundle.mjs writes them in place of these words (bundle-chat-parts.mjs). */
const PACKED_KEY_QUESTION: Portions = ["omega-packed-key-question"];
const PACKED_FULL_START: Portions = ["omega-packed-full-start"];

/**
 * A start for which `chatCommand` checks more than the plain one needs: a saved chat, a prompt for the full screen, or a
 * provider of the person's own. The first screen stands at once and `chatCommand` runs behind it, with all it checks. What
 * is refused by its flags alone, and what asks or tells something first, has no first screen: no picture flashes up there.
 */
async function checkedStart(rawArgs: readonly string[], env: NodeJS.ProcessEnv): Promise<ChatStart> {
  // On Windows a question about the folder comes before anything is looked at in it (chat/far-folder.ts).
  if (process.platform === "win32" || hasManagedSettingsPresent(env)) return OTHER;
  const opens = (args: readonly string[]): boolean =>
    shouldRouteToChatTui(args, {}, true) && chatPromptArgument(args) === undefined;
  const { args } = chatArgsWithResume(withContinueFlag(rawArgs), opens); // `chatCommand` checks the flags in this form too
  if (chatLaunchError(args, env) !== undefined) return OTHER;
  // The word behind a bare `--continue` can be a title or a prompt; only the saved chats say which.
  if (args.some((arg, index) => args[index - 1] === "--continue" && !arg.startsWith("--"))) return OTHER;
  const prompt = chatPromptArgument(args);
  if (prompt !== undefined && !args.includes("--tui")) return OTHER; // one message, without the screen
  const title = args.find((arg) => arg.startsWith(CONTINUE_WITH_TITLE));
  const flags = (prompt?.rest ?? args).filter((arg) => arg !== title);
  if (!hasOnlyFastBootAllowedArgs(flags, CHECKED_VALUE_FLAGS, CHECKED_BOOL_FLAGS)) return OTHER;
  if (!hasFastBootKnownBackend(expandBackendModelArgument(flags), env, ownProviderNames(env))) return OTHER;
  if (await asksAboutEnvKey(flags, env)) return OTHER;
  const opening =
    title !== undefined
      ? "Opening your chat"
      : flags.includes("--continue")
        ? "Opening your last chat"
        : flags.some((arg) => arg === "--session" || arg.startsWith("--session="))
          ? "Getting your chat ready" // an id that is not there begins a new chat
          : undefined;
  return {
    kind: "screen",
    args: rawArgs,
    checked: {
      ...(opening !== undefined ? { opening } : {}),
      ...(prompt !== undefined ? { prompt: prompt.text } : {}),
    },
  };
}

const CONTINUE_WITH_TITLE = "--continue=";

/** The names of the providers the person added: in models.json, and in providers.json. `chatCommand` checks what they say. */
function ownProviderNames(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const added = readJsonSafe(path.join(resolveOmegaDir(env), "models.json"))?.["providers"];
  const own = readJsonSafe(customProvidersPath(env))?.["providers"];
  const names = [
    ...(added !== null && typeof added === "object" ? Object.keys(added) : []),
    ...(Array.isArray(own) ? own.map((entry: unknown) => (entry as { readonly id?: unknown } | null)?.id) : []),
  ];
  return new Set(names.flatMap((name) => (typeof name === "string" ? [name.trim().toLowerCase()] : [])));
}

export function ownFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (tok === flag && i + 1 < args.length && !args[i + 1]!.startsWith("-")) {
      return args[i + 1];
    }
    if (tok.startsWith(`${flag}=`)) {
      const val = tok.slice(flag.length + 1);
      return val.length > 0 ? val : undefined;
    }
  }
  return undefined;
}

export function readJsonSafe(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = readPlainJsonSync(file);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function hasManagedSettingsPresent(env: NodeJS.ProcessEnv): boolean {
  if (
    Object.hasOwn(env, "OMEGA_MANAGED_SETTINGS_PATH") &&
    (env["OMEGA_MANAGED_SETTINGS_PATH"]?.trim().length ?? 0) > 0
  ) {
    return true;
  }
  if (
    Object.hasOwn(env, "OMEGA_MANAGED_POLICY_CACHE_PATH") &&
    (env["OMEGA_MANAGED_POLICY_CACHE_PATH"]?.trim().length ?? 0) > 0
  ) {
    return true;
  }
  const sysPath =
    process.platform === "darwin"
      ? "/Library/Application Support/Omega/managed-settings.json"
      : process.platform === "win32"
        ? path.join(env["ProgramData"] ?? "C:\\ProgramData", "Omega", "managed-settings.json")
        : "/etc/omega/managed-settings.json";
  return existsSync(sysPath);
}

export function resolveOmegaDir(env: NodeJS.ProcessEnv): string {
  const override = env["OMEGA_HOME"]?.trim();
  if (override && override.length > 0) return path.resolve(override);
  const home = env["HOME"]?.trim();
  return path.join(home && home.length > 0 ? home : os.homedir(), ".omega");
}

/** Value flags that fast-boot handles directly; every other value flag steps aside to `chatCommand`. */
export const FAST_BOOT_ALLOWED_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--backend",
  "--model",
  "--workspace",
]);

/** Boolean flags that fast-boot handles directly; every other flag steps aside to `chatCommand`. */
export const FAST_BOOT_ALLOWED_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "--tui",
  "--demo",
  "--fullscreen",
  "--no-fullscreen",
  "--plain",
  "--onboarding",
  "--getstarted",
  "--no-onboarding",
]);

/** Flags of a start that `chatCommand` checks behind the first screen, beside the ones above. */
const CHECKED_VALUE_FLAGS: ReadonlySet<string> = new Set([...FAST_BOOT_ALLOWED_VALUE_FLAGS, "--session"]);
const CHECKED_BOOL_FLAGS: ReadonlySet<string> = new Set([...FAST_BOOT_ALLOWED_BOOL_FLAGS, "--continue"]);

/**
 * Strict flag allowlist for fast-boot: returns `true` only when every argv token is a flag
 * fast-boot explicitly supports (with a non-empty, non-flag value for value flags). Any other
 * flag (such as `--worktree`, `--max-budget-usd`, `--spend-*`, `--verify-*`, `--continue`,
 * `--permission-profile`, unknown typos, positional prompts, or future `chatCommand` flags)
 * returns `false` so `chatCommand` runs its full pre-launch validation and setup before any UI.
 */
export function hasOnlyFastBootAllowedArgs(
  args: readonly string[],
  valueFlags: ReadonlySet<string> = FAST_BOOT_ALLOWED_VALUE_FLAGS,
  boolFlags: ReadonlySet<string> = FAST_BOOT_ALLOWED_BOOL_FLAGS,
): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (!tok.startsWith("--") || tok === "--") {
      return false;
    }
    const eq = tok.indexOf("=");
    if (eq >= 0) {
      const flag = tok.slice(0, eq);
      const val = tok.slice(eq + 1);
      if (!valueFlags.has(flag) || val.length === 0) {
        return false;
      }
      continue;
    }
    if (boolFlags.has(tok)) {
      continue;
    }
    if (valueFlags.has(tok)) {
      const next = args[i + 1];
      if (next === undefined || next.length === 0 || next.startsWith("-")) {
        return false;
      }
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

/** The provider that a chat config names, in either form of the file. */
export function readConfiguredBackend(raw: Record<string, unknown> | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const chatSection =
    Object.hasOwn(raw, "chat") &&
    typeof raw["chat"] === "object" &&
    raw["chat"] !== null &&
    !Array.isArray(raw["chat"])
      ? (raw["chat"] as Record<string, unknown>)
      : undefined;
  const candidate =
    chatSection !== undefined &&
    Object.hasOwn(chatSection, "backend") &&
    typeof chatSection["backend"] === "string"
      ? chatSection["backend"]
      : Object.hasOwn(raw, "backend") && typeof raw["backend"] === "string"
        ? raw["backend"]
        : undefined;
  const trimmed = candidate?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Verify that any explicit `--backend` (or saved chat-config backend) is a built-in catalog
 * backend without loading `@omega/core`. Unknown names (e.g. `--backend nosuchvendor`), custom
 * providers from `OMEGA_PROVIDERS_FILE`, and canonical `<backend>/<model>` forms return `false`
 * so `chatCommand` runs `refuseUnknownChatBackend` before painting any UI. `own`: names that count as known beside them.
 */
function hasFastBootKnownBackend(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  own: ReadonlySet<string> = new Set(),
): boolean {
  const isKnown = (name: string): boolean =>
    chatProviderCatalogEntryForBackend(name) !== undefined || own.has(name.trim().toLowerCase());
  if (args.includes("--demo")) return true;
  if (withPlainNames(args, env).changed.length > 0) return false; // `chatCommand` says which name it changed
  let explicitBackend: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (tok === "--backend") {
      const val = args[i + 1];
      if (val === undefined || val.trim().length === 0 || val.startsWith("-")) return false;
      if (!isKnown(val)) return false;
      explicitBackend = val;
      i += 1;
      continue;
    }
    if (tok.startsWith("--backend=")) {
      const val = tok.slice("--backend=".length);
      if (val.trim().length === 0 || !isKnown(val)) return false;
      explicitBackend = val;
    }
  }
  if (explicitBackend !== undefined) return true;
  const workspaceRoot = path.resolve(ownFlagValue(args, "--workspace") ?? process.cwd());
  const projectCfg = readJsonSafe(path.join(workspaceRoot, ".omega", "chat.config.json"));
  const globalCfg = readJsonSafe(path.join(resolveOmegaDir(env), "config.json"));
  const savedBackend = readConfiguredBackend(projectCfg) ?? readConfiguredBackend(globalCfg);
  return savedBackend === undefined || isKnown(savedBackend);
}
