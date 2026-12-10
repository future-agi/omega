// The synopses of `omega deploy domains`, as data with no imports: `fullHelpText` (cli-main) interpolates them, and
// importing deploy-domains.ts for them loaded the deploy client, @omega/agent-server and @omega/studio on every help
// page (#12848, startup slice 2). deploy-domains.ts re-exports all of these, so its importers are unchanged.

export type DeployDomainsVerb = "list" | "add" | "verify" | "remove";
/** Every domains verb; each has a profile choice in DEPLOY_PROFILE_FALLBACK. */
export const VERBS: readonly DeployDomainsVerb[] = ["list", "add", "verify", "remove"];
const TARGET = "--control-plane <url> --token-file <path> --name <name> [--region <name>]";

/** One verb's synopsis, or all four. */
export function domainsUsage(verb?: DeployDomainsVerb): string {
  switch (verb) {
    case "list": return `omega deploy domains list ${TARGET} [--json]`;
    case "add": return `omega deploy domains add <hostname> ${TARGET} [--idempotency-key <key>] [--json]`;
    case "verify": return `omega deploy domains verify <hostname> ${TARGET} [--json]`;
    case "remove": return `omega deploy domains remove <hostname> ${TARGET} --yes [--json]`;
    default: return `omega deploy domains list|add|verify|remove [<hostname>] ${TARGET} [--json]`;
  }
}

/** The four synopses for the complete reference (`fullHelpText`, which `omega help --all` prints), each on its own line after a line break. */
export function deployDomainsReference(): string {
  return VERBS.map((verb) => `\n  ${domainsUsage(verb)}`).join("");
}
