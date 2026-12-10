/**
 * GitHub Releases source adapter for bundle updates (pure).
 *
 * When `scripts/install-remote.sh --github` installs Omega, it records:
 *   omega-release-source-v1
 *   base=https://github.com/<owner>/<repo>/releases
 *   channel=github
 *
 * Unlike a self-hosted release server (which serves `{base}/{channel}/latest.json`), GitHub Releases
 * publishes `SHA256SUMS.txt` alongside `omega-cli-<version>.tar.gz` at
 * `{base}/latest/download/SHA256SUMS.txt` (or `{base}/download/v<version>/SHA256SUMS.txt`).
 * This module parses `SHA256SUMS.txt` into the same validated {@link LatestManifest} contract
 * (`release-source.ts`) so SHA-256 verification, semver checks, and atomic swaps stay identical.
 */
import { validateLatestManifest, type ParsedManifest } from "./release-source.js";

const GITHUB_CHANNEL = "github";
const GITHUB_RELEASES_PATH = /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases$/;
const CLI_ASSET_PATTERN = /^omega-cli-(\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?)\.(?:tar\.gz|tgz)$/;
const SHA256_LINE_PATTERN = /^([0-9a-fA-F]{64})\s+[*]?(.+)$/;

/** True when the resolved release source points at GitHub Releases rather than a latest.json server. Pure. */
export function isGitHubReleasesSource(baseUrl: string, channel: string): boolean {
  if (baseUrl.length === 0) {
    return false;
  }
  if (channel === GITHUB_CHANNEL) {
    return true;
  }
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    return (host === "github.com" || host === "www.github.com") && GITHUB_RELEASES_PATH.test(parsed.pathname.replace(/\/+$/, ""));
  } catch {
    return false;
  }
}

/** Base download URL for GitHub Releases assets (`{base}/latest/download` or `{base}/download/v{ver}`). Pure. */
export function githubDownloadBaseUrl(baseUrl: string, version?: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (version !== undefined && version.trim().length > 0) {
    const bare = version.trim().replace(/^v/, "");
    return `${clean}/download/v${bare}`;
  }
  return `${clean}/latest/download`;
}

/** URL of the GitHub Release `SHA256SUMS.txt` file. Pure. */
export function githubChecksumsUrl(baseUrl: string, version?: string): string {
  return `${githubDownloadBaseUrl(baseUrl, version)}/SHA256SUMS.txt`;
}

/**
 * Parse a GitHub Release `SHA256SUMS.txt` payload into a validated {@link LatestManifest} pointing at the
 * matching `omega-cli-<version>.tar.gz` (or `.tgz`) asset under `downloadBaseUrl`. Pure.
 */
export function parseGitHubChecksumsManifest(raw: string, downloadBaseUrl: string): ParsedManifest {
  const cleanBase = downloadBaseUrl.replace(/\/+$/, "");
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const match = SHA256_LINE_PATTERN.exec(line);
    if (match === null) {
      continue;
    }
    const sha256 = match[1]!;
    const rawFile = match[2]!.trim().replace(/^\.\//, "");
    if (rawFile.includes("/") || rawFile.includes("\\") || rawFile.includes("..")) {
      continue;
    }
    const assetMatch = CLI_ASSET_PATTERN.exec(rawFile);
    if (assetMatch === null) {
      continue;
    }
    const version = assetMatch[1]!;
    return validateLatestManifest({
      version,
      url: `${cleanBase}/${rawFile}`,
      sha256
    });
  }
  return { ok: false, reason: "SHA256SUMS.txt contains no valid omega-cli release tarball entry" };
}
