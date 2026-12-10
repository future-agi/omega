import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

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
 * Claude Code's login is not probed and never offered: Omega does not import a
 * Claude.ai credential, because Anthropic does not permit third-party applications to use Claude plan
 * credentials. A Claude subscription is used through Claude Code itself
 * (`omega code-worker chat --provider claude-code`).
 */
export type ReusableLoginVendor = "codex";

export interface ReusableLoginProbeOptions {
  /** Test seam: the home directory to probe. Defaults to the real one. */
  readonly home?: string;
  /**
   * Test seam: the Codex home. Defaults to `CODEX_HOME` (then `<home>/.codex`) — but ONLY when the
   * caller did not pin `home`, mirroring `readCodexCredential`: an explicit home is an isolation
   * boundary the ambient environment must not redirect.
   */
  readonly codexHome?: string;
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
  return [{ vendor: "codex", file: path.join(codexHome, "auth.json") }];
}

/** Which vendors have a login store on disk right now. Empty when there is nothing to reuse. */
export function detectReusableLogins(options: ReusableLoginProbeOptions = {}): readonly ReusableLoginVendor[] {
  return reusableLoginPaths(options)
    .filter((entry) => hasFile(entry.file))
    .map((entry) => entry.vendor);
}

/** The product name for a vendor, as the operator knows it from the other tool. */
export function reusableLoginLabel(_vendor: ReusableLoginVendor): string {
  return "ChatGPT (Codex)";
}

/**
 * The one-line offer for a detected set — "Continue with your ChatGPT (Codex) login". Returns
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
