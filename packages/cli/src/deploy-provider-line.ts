import { localDockerLogs } from "@omega/agent-server";

const LINE = /omega serve: the list of allowed providers in [ -~]{1,600}$/u;
/**
 * What the server that `omega deploy` has just started says about the managed list of providers (`unlistedProviderLine`), so
 * that the person who deploys sees it. That server reads the managed settings of its own container, not the ones of this
 * computer. Undefined when it said nothing.
 */
export async function deployedProviderLine(
  projectRoot: string,
  name: string,
): Promise<string | undefined> {
  try {
    for await (const event of localDockerLogs({ projectRoot, name, tail: 200 })) {
      const found = event.kind === "line" ? LINE.exec(event.line)?.[0] : undefined;
      if (found !== undefined) return found;
    }
  } catch {
    // The deployment is up. Its log can be read later, with `omega deploy logs`.
  }
  return undefined;
}
