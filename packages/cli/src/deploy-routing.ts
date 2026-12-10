export const ACTIONS = new Set(["bundle", "status", "teardown", "list", "logs", "revisions", "metrics", "open", "rollback", "rotate-token", "restart", "redeploy", "env", "scale", "sizes", "sbom", "vulnerabilities", "events", "run-history", "stop", "start"]);

/**
 * The host of a --control-plane URL that is the Future AGI platform (futureagi.com or a name under it), else
 * undefined. The platform authenticates with the workspace key pair (or a per-request assertion) rather than a
 * deployment bearer token, so a futureagi.com control plane is adopted as --platform for create, list and status (deploy-platform.ts) and every
 * other verb refuses it with a pointer to those commands (futureAgiPlatformPointer); a control plane anywhere else,
 * local or on your own servers, is deployed to with its bearer token as before.
 */
export function futureAgiPlatformHost(value: string): string | undefined {
  let hostname: string;
  try { hostname = new URL(value).hostname.toLowerCase().replace(/\.$/, ""); } catch { return undefined; }
  return hostname === "futureagi.com" || hostname.endsWith(".futureagi.com") ? hostname : undefined;
}
