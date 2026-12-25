import { readFileSync } from "node:fs";
import { readOnboardingDismissal } from "./chat/onboarding-persistence.js";
import { detectReusableLoginEntries, reusableLoginLabel } from "./chat/reusable-login.js";
import { foundLoginRefusal } from "./chat/tui/found-login-rows.js";
import { savedKeyStore } from "./chat/key-stores.js";
import { CONNECT_VENDORS, vendorEnvApiKey } from "./connect/vendor-metadata.js";

/**
 * The kinds of sign-in that other tools left in `env`'s home folder, for example `ChatGPT (Codex)`. Only whether the
 * files are there is looked at; none is opened, so no address and no token can be named.
 */
export function foundLoginLabels(env: NodeJS.ProcessEnv): readonly string[] {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (home === undefined || home.length === 0) return [];
  return detectReusableLoginEntries({
    home,
    codexHome: env.CODEX_HOME?.trim(),
    claudeConfigDir: env.CLAUDE_CONFIG_DIR?.trim(),
  })
    .filter(
      (entry) => entry.source === "file" && foundLoginRefusal(entry.vendor, env) === undefined,
    )
    .map((entry) => reusableLoginLabel(entry.vendor));
}

/** Whether Omega itself holds a sign-in or a key that is surely meant for it. A file that cannot be read counts as one: `omega doctor` explains it. */
function anythingConnected(env: NodeJS.ProcessEnv): boolean {
  const surely = (key: ReturnType<typeof vendorEnvApiKey>): boolean =>
    key !== undefined && key.shared !== true;
  if (CONNECT_VENDORS.some((vendor) => surely(vendorEnvApiKey(vendor, env)))) return true;
  let raw: string;
  try {
    raw = readFileSync(savedKeyStore(env).file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    const { credentials } = JSON.parse(raw) as { credentials?: unknown };
    return (
      typeof credentials !== "object" || credentials === null || Object.keys(credentials).length > 0
    );
  } catch {
    return true;
  }
}

/**
 * What bare `omega` prints when a found sign-in is all that is needed to chat. Undefined when it is not: something is
 * connected, nothing was found, or setup was closed in this folder, so `omega chat` would not offer the sign-in.
 */
export function foundLoginWelcome(
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
): string | undefined {
  const labels = foundLoginLabels(env);
  if (
    labels.length === 0 ||
    anythingConnected(env) ||
    readOnboardingDismissal(workspaceRoot) !== undefined
  )
    return undefined;
  return `omega — terminal-first agent framework

Found on this machine, not used yet: ${labels.join(", ")}
Get chatting in one step:
  1.  omega chat       choose it on the first screen, then Enter

  omega setup          connect another model (guided)
  omega migrate        bring your setup from Claude Code, Cursor, Codex and others
  omega --help         see all commands
  omega doctor         check your environment
`;
}

/** The line `omega doctor` adds below "none connected", or undefined when no sign-in was found. */
export function foundLoginDoctorLine(env: NodeJS.ProcessEnv): string | undefined {
  const labels = foundLoginLabels(env);
  return labels.length === 0
    ? undefined
    : `      found on this machine, not used yet: ${labels.join(", ")} · omega chat or omega login can use it`;
}
