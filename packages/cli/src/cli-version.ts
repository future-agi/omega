import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * This build's version, read from its own package.json — resolves correctly for both the workspace
 * checkout (dist/../package.json) and the published bundle (whose package.json is release-stamped).
 * Falls back to "0.0.0-dev" if the manifest can't be located. `omega --version` prints it, and the
 * `~/.omega` upgrade labels its receipt, backup folder and notice with it.
 */
export function cliVersion(moduleUrl: string = import.meta.url): string {
  const here = path.dirname(fileURLToPath(moduleUrl));
  for (const candidate of [path.join(here, "..", "package.json"), path.join(here, "package.json")]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.length > 0) {
        return parsed.version;
      }
    } catch {
      // try the next candidate
    }
  }
  return "0.0.0-dev";
}

/** A version as `package.json` writes it, read from a file that anybody may have edited; anything else counts as none. */
export function versionIn(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 40 && RELEASE.test(value) ? value : undefined;
}

const RELEASE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u;

/**
 * True when release `a` is strictly newer than `b` by major.minor.patch. Labels that are not releases
 * (empty, "0.0.0-dev", anything else unparseable) compare as not newer, so they never raise a warning.
 */
export function isNewerRelease(a: string, b: string): boolean {
  if (b === "0.0.0-dev") return false;
  const left = RELEASE.exec(a);
  const right = RELEASE.exec(b);
  if (left === null || right === null) return false;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(left[i]) - Number(right[i]);
    if (diff !== 0) return diff > 0;
  }
  return false;
}
