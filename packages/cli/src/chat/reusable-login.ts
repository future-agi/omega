import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { claudeCodeBinaryPresent } from "./claude-code-backend.js";

/**
 * detectReusableLogins — is there already a coding-agent login on THIS machine?
 *
 * The single biggest first-run cost is the login: a new operator with Codex already installed can be
 * answering their first prompt in seconds, but only if we say so. The auth menu used
 * to list "Reuse existing login" LAST, with the hint that we "can't cheaply probe for that here" —
 * which is not true. The store is one known path and the probe is a `stat`.
 *
 * Deliberately narrow, because this runs on the first-run path and touches other tools' state:
 *
 *  - EXISTENCE ONLY. This never opens, reads, parses, copies or refreshes a credential file. Reading
 *    is the job of `connect/foreign-readers.ts`, which is read-only by contract and only runs after
 *    the operator chooses to reuse. A detector that read tokens to draw a menu would put secrets in
 *    memory for a UI decision.
 *  - ADVISORY ONLY. A hit means "a login store exists", not "a valid credential exists". The reuse
 *    flow still validates and still reports its own failure reason; nothing here can approve anything.
 *  - Synchronous and failure-swallowing, so a permission error or an odd filesystem can never block
 *    or crash the startup path — an undetected login just means the previous menu order.
 *
 * Claude Code's credential store is probed by existence only; reading and importing happens only
 * after the operator chooses reuse.
 *
 * GitHub Copilot's editor app file is probed by existence only; the credential reader opens it only
 * after the operator chooses the row.
 */
export type ReusableLoginVendor = "codex" | "claude-code" | "github-copilot";

export interface ReusableLoginEntry {
  readonly vendor: ReusableLoginVendor;
  /** `"file"` when a non-empty credential file exists on disk; `"binary-unchecked"` when only the `claude` CLI is on PATH (keychain is never opened to draw a menu). */
  readonly source: "file" | "binary-unchecked";
}

export interface ReusableLoginProbeOptions {
  /** Test seam: the home directory to probe. Defaults to the real one. */
  readonly home?: string | undefined;
  /** Test seam: the Codex home. */
  readonly codexHome?: string | undefined;
  /** Test seam: Claude Code config directory. Defaults to CLAUDE_CONFIG_DIR then <home>/.claude. */
  readonly claudeConfigDir?: string | undefined;
  /** Test seam: an explicit GitHub Copilot `apps.json` path. */
  readonly copilotAppsPath?: string | undefined;
  /** Environment used when probing PATH for the `claude` binary. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Test seam: override `claude` binary presence check without touching PATH or Keychain. */
  readonly claudeBinaryPresent?: (() => boolean) | undefined;
}

/** Non-empty regular file? Any error (missing, EACCES, a directory) is simply "no". */
function hasFile(file: string): boolean {
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** The credential stores this probe knows about, in the order the menu should offer them. */
export function reusableLoginPaths(options: ReusableLoginProbeOptions = {}): readonly { readonly vendor: ReusableLoginVendor; readonly file: string }[] {
  const home = options.home ?? homedir();
  const ambientCodexHome = options.home === undefined ? process.env.CODEX_HOME?.trim() : undefined;
  // `||`, not `??`: a CODEX_HOME that is SET BUT BLANK must fall through to the default. With `??` the
  // empty string wins and `path.join("", "auth.json")` probes a RELATIVE path in the current
  // directory — so a repo containing a file called `auth.json` would advertise a login that is not
  // there. Matches how `connect/foreign-readers.ts` resolves the same variable.
  const codexHome = options.codexHome || ambientCodexHome || path.join(home, ".codex");
  const ambientClaudeConfigDir = options.home === undefined ? process.env.CLAUDE_CONFIG_DIR?.trim() : undefined;
  const claudeConfigDir = options.claudeConfigDir || ambientClaudeConfigDir || path.join(home, ".claude");
  const localAppData = process.env.LOCALAPPDATA?.trim();
  const copilotConfigHome = process.platform === "win32"
    ? localAppData || path.join(home, "AppData", "Local")
    : path.join(home, ".config");
  const copilotFile = options.copilotAppsPath ?? path.join(copilotConfigHome, "github-copilot", "apps.json");
  return [
    { vendor: "codex", file: path.join(codexHome, "auth.json") },
    { vendor: "claude-code", file: path.join(claudeConfigDir, ".credentials.json") },
    { vendor: "github-copilot", file: copilotFile }
  ];
}

/**
 * Which vendors have a login store on disk right now, plus an unchecked Claude Code entry when the
 * `claude` binary is on PATH (e.g. macOS Keychain-backed Claude Code sign-ins where `.credentials.json`
 * does not exist). Never opens the Keychain or reads credential files.
 */
export function detectReusableLoginEntries(options: ReusableLoginProbeOptions = {}): readonly ReusableLoginEntry[] {
  const entries: ReusableLoginEntry[] = [];
  const shouldCheckClaudeBinary =
    options.claudeBinaryPresent !== undefined ||
    options.env !== undefined ||
    (options.home === undefined && options.claudeConfigDir === undefined);

  for (const candidate of reusableLoginPaths(options)) {
    if (hasFile(candidate.file)) {
      entries.push({ vendor: candidate.vendor, source: "file" });
      continue;
    }
    if (candidate.vendor === "claude-code" && shouldCheckClaudeBinary) {
      let binaryFound = false;
      try {
        binaryFound = options.claudeBinaryPresent
          ? options.claudeBinaryPresent()
          : claudeCodeBinaryPresent(options.env ?? process.env);
      } catch {
        binaryFound = false;
      }
      if (binaryFound) {
        entries.push({ vendor: "claude-code", source: "binary-unchecked" });
      }
    }
  }
  return entries;
}

/** Which vendors have a login store on disk (or an unchecked `claude` CLI on PATH) right now. */
export function detectReusableLogins(options: ReusableLoginProbeOptions = {}): readonly ReusableLoginVendor[] {
  return detectReusableLoginEntries(options).map((entry) => entry.vendor);
}

/** Short menu label for a detected reusable login entry (never claims sign-in for binary-only Claude Code). */
export function reusableLoginEntryLabel(entry: ReusableLoginEntry): string {
  return entry.source === "binary-unchecked"
    ? `Check and reuse ${reusableLoginLabel(entry.vendor)} login`
    : `Continue with your ${reusableLoginLabel(entry.vendor)} login`;
}

/** Terminal notice for a detected reusable login entry (never claims sign-in for binary-only Claude Code). */
export function reusableLoginDetectedNotice(entry: ReusableLoginEntry): string {
  return entry.source === "binary-unchecked"
    ? "Detected Claude Code CLI (sign-in not checked yet)"
    : `Found on this computer: ${reusableLoginLabel(entry.vendor)} sign-in`;
}

/** Short menu hint for a detected reusable login entry. */
export function reusableLoginEntryHint(entry: ReusableLoginEntry): string {
  return entry.source === "binary-unchecked"
    ? "sign-in not checked — press Enter to check and reuse"
    : "found on this machine — no browser, no key, ready in seconds";
}

/** The product name for a vendor, as the operator knows it from the other tool. */
export function reusableLoginLabel(vendor: ReusableLoginVendor): string {
  return vendor === "claude-code" ? "Anthropic Claude Code" : vendor === "github-copilot" ? "GitHub Copilot (editor)" : "ChatGPT (Codex)";
}

/**
 * The one-line offer for a detected set — names the available ChatGPT/Copilot editor login. Returns
 * undefined for an empty set so a caller can fall back to the generic wording.
 */
export function reusableLoginOffer(detected: readonly ReusableLoginVendor[]): string | undefined {
  if (detected.length === 0) {
    return undefined;
  }
  const names = detected.map(reusableLoginLabel);
  const joined = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]!}`;
  return `Continue with your ${joined} login`;
}
