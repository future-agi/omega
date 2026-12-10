/**
 * Single source of truth for published Omega documentation URLs printed by the CLI.
 *
 * All public Omega docs live on the unified Future AGI docs site under `/docs/omega/<path>`
 * with clean extensionless routes (no `.html` suffix).
 */
export const OMEGA_DOCS_ORIGIN = "https://docs.futureagi.com";
export const OMEGA_DOCS_BASE_URL = `${OMEGA_DOCS_ORIGIN}/docs/omega`;

export function omegaDocsUrl(pathAndHash = ""): string {
  const trimmed = pathAndHash.trim().replace(/^\/+/, "").replace(/^docs\/omega\//, "");
  const hashIndex = trimmed.indexOf("#");
  const rawPath = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const hash = hashIndex >= 0 ? trimmed.slice(hashIndex) : "";
  const cleanPath = rawPath.replace(/\.(?:html|mdx|md)$/i, "").replace(/\/+$/, "");
  return cleanPath.length === 0
    ? `${OMEGA_DOCS_BASE_URL}${hash}`
    : `${OMEGA_DOCS_BASE_URL}/${cleanPath}${hash}`;
}
