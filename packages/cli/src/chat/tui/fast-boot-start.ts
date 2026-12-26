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
  separateFlagValues,
  splitAtPromptText,
} from "../../chat-command/launch-args.js";
import { withPlainNames } from "../../chat-command/plain-names.js";
import { chatLaunchError, shouldRouteToChatTui } from "../../chat-command/tui-routing.js";
import { CONNECT_VENDORS, vendorEnvApiKey } from "../../connect/vendor-metadata.js";
import { readJsonFileSync } from "../../json-file.js";
import { chatProviderCatalogEntryForBackend } from "../provider-catalog-data.js";

export type ChatStart =
  /** The first screen, with these arguments. */
  | { readonly kind: "screen"; readonly args: readonly string[] }
  /** Said and ended: the refusal is printed and the exit code is set. */
  | { readonly kind: "refused" }
  /** `chatCommand` takes it. */
  | { readonly kind: "other" };

const OTHER: ChatStart = { kind: "other" };

export async function chatStart(
  typedArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  stdinIsTty: boolean = process.stdin.isTTY === true,
): Promise<ChatStart> {
  const { flags: rawArgs, promptText } = splitAtPromptText(separateFlagValues(typedArgs));
  if (promptText.length > 0) return OTHER; // a prompt is one turn, which chatCommand runs
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) return OTHER;
  if (!shouldRouteToChatTui(rawArgs, {}, stdinIsTty)) return OTHER;
  if (!hasOnlyFastBootAllowedArgs(rawArgs)) return OTHER;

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
    return OTHER;
  }

  // A key only in the environment is asked about once, in one plain line before the full screen (env-key-question.ts).
  if (CONNECT_VENDORS.some((vendor) => vendorEnvApiKey(vendor, env) !== undefined)) {
    const { envKeyToAsk } = await import("../../chat-command/env-key-question.js");
    if ((await envKeyToAsk(expandedArgs, { env })) !== undefined) return OTHER;
  }
  return { kind: "screen", args: expandedArgs };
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
    const parsed = readJsonFileSync(file);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function hasManagedSettingsPresent(env: NodeJS.ProcessEnv): boolean {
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
  "--plain",
  "--onboarding",
  "--getstarted",
  "--no-onboarding",
]);

/**
 * Strict flag allowlist for fast-boot: returns `true` only when every argv token is a flag
 * fast-boot explicitly supports (with a non-empty, non-flag value for value flags). Any other
 * flag (such as `--worktree`, `--max-budget-usd`, `--spend-*`, `--verify-*`, `--continue`,
 * `--permission-profile`, unknown typos, positional prompts, or future `chatCommand` flags)
 * returns `false` so `chatCommand` runs its full pre-launch validation and setup before any UI.
 */
export function hasOnlyFastBootAllowedArgs(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (!tok.startsWith("--") || tok === "--") {
      return false;
    }
    const eq = tok.indexOf("=");
    if (eq >= 0) {
      const flag = tok.slice(0, eq);
      const val = tok.slice(eq + 1);
      if (!FAST_BOOT_ALLOWED_VALUE_FLAGS.has(flag) || val.length === 0) {
        return false;
      }
      continue;
    }
    if (FAST_BOOT_ALLOWED_BOOL_FLAGS.has(tok)) {
      continue;
    }
    if (FAST_BOOT_ALLOWED_VALUE_FLAGS.has(tok)) {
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

function readConfiguredBackend(raw: Record<string, unknown> | undefined): string | undefined {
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
 * so `chatCommand` runs `refuseUnknownChatBackend` before painting any UI.
 */
function hasFastBootKnownBackend(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (args.includes("--demo")) return true;
  if (withPlainNames(args, env).changed.length > 0) return false; // `chatCommand` says which name it changed
  let explicitBackend: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (tok === "--backend") {
      const val = args[i + 1];
      if (val === undefined || val.trim().length === 0 || val.startsWith("-")) return false;
      if (chatProviderCatalogEntryForBackend(val) === undefined) return false;
      explicitBackend = val;
      i += 1;
      continue;
    }
    if (tok.startsWith("--backend=")) {
      const val = tok.slice("--backend=".length);
      if (val.trim().length === 0 || chatProviderCatalogEntryForBackend(val) === undefined)
        return false;
      explicitBackend = val;
    }
  }
  if (explicitBackend !== undefined) return true;
  const workspaceRoot = path.resolve(ownFlagValue(args, "--workspace") ?? process.cwd());
  const projectCfg = readJsonSafe(path.join(workspaceRoot, ".omega", "chat.config.json"));
  const globalCfg = readJsonSafe(path.join(resolveOmegaDir(env), "config.json"));
  const savedBackend = readConfiguredBackend(projectCfg) ?? readConfiguredBackend(globalCfg);
  if (
    savedBackend !== undefined &&
    chatProviderCatalogEntryForBackend(savedBackend) === undefined
  ) {
    return false;
  }
  return true;
}
