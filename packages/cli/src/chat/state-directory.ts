import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

/** The state directory used by chat stores when state is not kept in the project. */
export const CHAT_STATE_DIR_ENV = "OMEGA_STATE_DIR";
/** Kept for compatibility with the short-lived pre-release state-dir switch. */
export const LEGACY_CHAT_STATE_DIR_ENV = "OMEGA_CHAT_STATE_DIR";

export interface ChatStateLocation {
  readonly directory: string;
  readonly source: "workspace" | "legacy-env" | "env" | "config";
  readonly projectKey?: string;
  /** Set when a configured directory was refused (for example a relative path) and another source won. */
  readonly warning?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function projectKey(workspaceRoot: string): string {
  // A non-cryptographic identifier digest, not a security boundary: it names the project's state directory.
  return createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 16);
}

/**
 * A configured state directory as an absolute path: a leading `~` is the home directory. A relative
 * value would land under whatever directory omega started in (often the repository, outside the
 * ignored `.omega`), so it is refused rather than resolved.
 */
function absoluteStateDirectory(value: string): string | undefined {
  const expanded =
    value === "~"
      ? homedir()
      : /^~[\\/]/u.test(value)
        ? path.join(homedir(), value.slice(2))
        : value;
  return path.isAbsolute(expanded) ? path.resolve(expanded) : undefined;
}

/**
 * Resolve the directory containing the chat's per-project stores, in this order: `OMEGA_CHAT_STATE_DIR`
 * (a direct directory, kept for backwards compatibility), `OMEGA_STATE_DIR`, then the user config's
 * `chat.stateDir`; both of the last two are roots and get a stable project key so two projects never
 * share a transcript. With none of them, state stays in the workspace `.omega`. XDG_STATE_HOME alone
 * never moves it: many setups export it, and moving state there would hide existing history.
 */
export function resolveChatStateLocation(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  configuredStateDir?: string,
): ChatStateLocation {
  const refused: string[] = [];
  const choose = (label: string, value: string | undefined): string | undefined => {
    const raw = nonEmpty(value);
    if (raw === undefined) return undefined;
    const directory = absoluteStateDirectory(raw);
    if (directory === undefined) refused.push(`${label} "${raw}"`);
    return directory;
  };
  const withWarning = (location: ChatStateLocation): ChatStateLocation =>
    refused.length === 0
      ? location
      : {
          ...location,
          warning: `ignored relative state directory ${refused.join(", ")}; use an absolute path or ~/…`,
        };
  const legacy = choose(LEGACY_CHAT_STATE_DIR_ENV, env[LEGACY_CHAT_STATE_DIR_ENV]);
  if (legacy !== undefined) return withWarning({ directory: legacy, source: "legacy-env" });
  const fromEnv = choose(CHAT_STATE_DIR_ENV, env[CHAT_STATE_DIR_ENV]);
  const root = fromEnv ?? choose("chat.stateDir", configuredStateDir);
  if (root !== undefined) {
    const key = projectKey(workspaceRoot);
    const source = fromEnv !== undefined ? "env" : "config";
    return withWarning({ directory: path.join(root, "projects", key), source, projectKey: key });
  }
  return withWarning({
    directory: path.join(path.resolve(workspaceRoot), ".omega"),
    source: "workspace",
  });
}

export function resolveChatStateDirectory(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  configuredStateDir?: string,
): string {
  return resolveChatStateLocation(workspaceRoot, env, configuredStateDir).directory;
}

/**
 * Make a user-configured state directory visible to old path consumers that only accept an env. It goes
 * through {@link resolveChatStateLocation}, so the stores and `/status` or `/state` agree on one path.
 * The returned object is safe for injected test IO and never mutates process.env.
 */
export function withConfiguredChatStateDirectory<T extends { readonly env?: NodeJS.ProcessEnv }>(
  io: T,
  workspaceRoot: string,
  configuredStateDir?: string,
): T {
  const baseEnv = io.env ?? process.env;
  const location = resolveChatStateLocation(workspaceRoot, baseEnv, configuredStateDir);
  if (location.source !== "config") return io;
  return { ...io, env: { ...baseEnv, [LEGACY_CHAT_STATE_DIR_ENV]: location.directory } };
}
