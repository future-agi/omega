// The curl | sh installer a release ships: scripts/install-remote.sh with its one default, the release
// server, written in from release/distribution.json `releaseServer.baseUrl`.
//
// The in-tree script has no default and refuses to run without --base-url or OMEGA_RELEASE_BASE_URL.
// build-release.mjs writes the stamped copy to <out>/release-server/install.sh (what the release server
// serves as B/install.sh, docs/maintainers/RELEASE-SERVER-CONTRACT.md). An unset baseUrl leaves the copy
// unstamped, so it fails closed with the same message. The config validation (coordinates.mjs) keeps
// the value to https on a zone Future AGI holds; this module only refuses what a shell line cannot hold.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { releaseServerBaseUrl } from "./coordinates.mjs";

export const STAMP_LINE = 'DEFAULT_BASE_URL="" # omega-release-stamp: releaseServer.baseUrl';
const SHELL_SAFE_URL = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~/-]*)?$/;

/** The installer text with its default base URL set to `baseUrl`. */
export function stampInstaller(text, baseUrl) {
  const lines = text.split("\n");
  const at = lines.flatMap((line, index) => (line === STAMP_LINE ? [index] : []));
  if (at.length !== 1) throw new Error(`install-remote.sh must hold the stamp line exactly once (found ${at.length}): ${STAMP_LINE}`);
  if (!SHELL_SAFE_URL.test(baseUrl)) throw new Error(`the release server ${JSON.stringify(baseUrl)} is not a plain http(s) URL a shell line can hold`);
  lines[at[0]] = `DEFAULT_BASE_URL="${baseUrl}" # stamped by scripts/release/build-release.mjs from release/distribution.json releaseServer.baseUrl`;
  return lines.join("\n");
}

/** Write the release's installer into `<outDir>/release-server/install.sh`; returns what was written. */
export async function writeReleaseInstaller(dist, { repoRoot, outDir }) {
  const source = await readFile(path.join(repoRoot, "scripts", "install-remote.sh"), "utf8");
  const baseUrl = releaseServerBaseUrl(dist);
  const text = baseUrl === "" ? source : stampInstaller(source, baseUrl);
  const dir = path.join(outDir, "release-server");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "install.sh");
  await writeFile(file, text, { mode: 0o755 });
  return {
    file: path.relative(outDir, file).split(path.sep).join("/"),
    sha256: createHash("sha256").update(text).digest("hex"),
    baseUrl: baseUrl === "" ? null : baseUrl,
    stamped: baseUrl !== ""
  };
}
