/**
 * Where the Hub registry is, and who you are on it. The registry URL comes from `--registry`, then
 * `OMEGA_HUB_REGISTRY`, then the one `omega hub login` stored, then the Future AGI production
 * registry. A Hub token comes from `--token-file`, then `OMEGA_HUB_TOKEN`, then the file named by
 * `OMEGA_HUB_TOKEN_FILE`, then the login file `$XDG_CONFIG_HOME/omega/hub.json` (mode 0600).
 *
 * Which registry may see a token (resolveToken): a token from the flag or the environment names no
 * registry, so it goes only to the registry the command was pointed at (`--registry`,
 * `OMEGA_HUB_REGISTRY`, the login, or the default); the stored token goes only to the registry it was
 * stored for. A registry named only in a file the command reads (a project's `.omega/hub.lock.json`)
 * gets neither, unless you logged in to that very registry. A token is never printed.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_REGISTRY = "https://api.futureagi.com/omega-hub/v1";
export const DEFAULT_APP = "https://app.futureagi.com/dashboard/hub";
export const DISCORD_URL = "https://discord.com/invite/n2tCUKBkAw";
export const TOKEN_PATTERN = /^ohp_[A-Za-z0-9]{40}$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface StoredLogin {
  readonly registry: string;
  readonly token: string;
  readonly publisher?: string;
}

export interface RegistrySetting {
  readonly url: string;
  /** Where it came from: a flag, the environment, the login file, or the built-in default. */
  readonly from: "flag" | "env" | "login" | "default";
}

const home = (env: NodeJS.ProcessEnv) => env.HOME ?? os.homedir();
export const configDir = (env: NodeJS.ProcessEnv) => (env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, "omega") : path.join(home(env), ".config", "omega"));
export const loginPath = (env: NodeJS.ProcessEnv) => path.join(configDir(env), "hub.json");
/** The verified copies `add hub:` and `run hub:` use: `<cache>/<digest hex>/`. */
export const cacheRoot = (env: NodeJS.ProcessEnv) => (env.XDG_CACHE_HOME ? path.join(env.XDG_CACHE_HOME, "omega", "hub") : path.join(home(env), ".cache", "omega", "hub"));

/** A registry URL without a trailing slash; https, or http on loopback only (a token never crosses a network in clear). */
export function normalizeRegistry(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`the registry must be a URL such as ${DEFAULT_REGISTRY}, not "${value}"`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new Error(`the registry must use https (plain http is allowed on 127.0.0.1 and localhost only): ${value}`);
  }
  if (url.search || url.hash || url.username || url.password) throw new Error(`the registry URL takes no query, fragment or credentials: ${url.origin}${url.pathname}`);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function readLogin(env: NodeJS.ProcessEnv): StoredLogin | null {
  const file = loginPath(env);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredLogin>;
    if (typeof parsed.registry !== "string" || typeof parsed.token !== "string") return null;
    return { registry: parsed.registry, token: parsed.token, ...(typeof parsed.publisher === "string" ? { publisher: parsed.publisher } : {}) };
  } catch {
    return null;
  }
}

/** Write the login file with mode 0600, through a temporary name, so no reader sees half a file. */
export function writeLogin(env: NodeJS.ProcessEnv, login: StoredLogin): string {
  const file = loginPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(login, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  replaceFileSync(temp, file);
  return file;
}

export function removeLogin(env: NodeJS.ProcessEnv): boolean {
  const file = loginPath(env);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

/** The registry to use. `explicit` is false only for the built-in default. */
export function resolveRegistry(flag: string | undefined, env: NodeJS.ProcessEnv, login: StoredLogin | null = readLogin(env)): RegistrySetting {
  if (flag !== undefined) return { url: normalizeRegistry(flag), from: "flag" };
  if (env.OMEGA_HUB_REGISTRY) return { url: normalizeRegistry(env.OMEGA_HUB_REGISTRY), from: "env" };
  if (login) return { url: normalizeRegistry(login.registry), from: "login" };
  return { url: DEFAULT_REGISTRY, from: "default" };
}

/** Whether a flag, the environment or a login names a registry, rather than the built-in default. */
export const registryChosen = (flag: string | undefined, env: NodeJS.ProcessEnv): boolean => flag !== undefined || Boolean(env.OMEGA_HUB_REGISTRY) || readLogin(env) !== null;

/** The app page where Hub tokens are created, for the registry in use. */
export function tokenPage(registry: string, env: NodeJS.ProcessEnv): string {
  const app = env.OMEGA_HUB_APP ?? (registry === DEFAULT_REGISTRY ? DEFAULT_APP : null);
  return app ? `${app.replace(/\/+$/, "")}/settings` : "Hub settings in the Future AGI app that runs this registry (/dashboard/hub/settings)";
}

function readTokenFile(file: string, cwd: string): string {
  const resolved = path.resolve(cwd, file);
  if (!existsSync(resolved)) throw new Error(`the token file ${file} does not exist`);
  return readFileSync(resolved, "utf8").trim();
}

/**
 * The Hub token a request to `registry` may carry, or why there is none. `chosen` is the registry
 * this command was pointed at (resolveRegistry's URL). The flag and environment tokens go only to
 * `chosen`; the stored login goes only to its own registry; any other registry gets no token (see the
 * module comment). Messages name where a token was looked for, never the token.
 */
export function resolveToken(options: { tokenFile?: string; registry: string; chosen: string; env: NodeJS.ProcessEnv; cwd: string; login?: StoredLogin | null }): { token: string; from: string } | { error: string } {
  const { env, registry } = options;
  const login = options.login === undefined ? readLogin(env) : options.login;
  const chosen = registry === options.chosen;
  let found: { token: string; from: string } | null = null;
  try {
    if (chosen && options.tokenFile !== undefined) found = { token: readTokenFile(options.tokenFile, options.cwd), from: `--token-file ${options.tokenFile}` };
    else if (chosen && env.OMEGA_HUB_TOKEN) found = { token: env.OMEGA_HUB_TOKEN.trim(), from: "OMEGA_HUB_TOKEN" };
    else if (chosen && env.OMEGA_HUB_TOKEN_FILE) found = { token: readTokenFile(env.OMEGA_HUB_TOKEN_FILE, options.cwd), from: "OMEGA_HUB_TOKEN_FILE" };
    else if (login && normalizeRegistry(login.registry) === registry) found = { token: login.token, from: loginPath(env) };
  } catch (error) {
    return { error: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error)) };
  }
  if (!found && !chosen) return { error: `no Hub token is shown to ${registry}: it is not the registry this command uses (${options.chosen}), and you have not logged in to it` };
  if (!found) {
    const stored = login ? ` (the login in ${loginPath(env)} is for ${login.registry})` : "";
    return { error: `no Hub token for ${registry}${stored}. Create one at ${tokenPage(registry, env)}, then run omega hub login --registry ${registry}, or set OMEGA_HUB_TOKEN or --token-file.` };
  }
  if (!TOKEN_PATTERN.test(found.token)) return { error: `the Hub token from ${found.from} is not a Hub token (ohp_ followed by 40 letters and digits).` };
  return found;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../../environment-variable-name.js";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { replaceFileSync } from "../../replace-file.js";
