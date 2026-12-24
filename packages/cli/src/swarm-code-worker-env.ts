import { OMEGA_SECRET_VARIABLES } from "./connect/project-provider-boundary.js";

/** Omega's own secrets, and the keys and tokens its commands sign in to Omega servers with. Claude Code reads none of them. */
const NOT_FOR_CLAUDE_CODE: ReadonlySet<string> = new Set([
  ...OMEGA_SECRET_VARIABLES,
  "OMEGA_API_KEY",
  "OMEGA_OS_API_KEY",
  "OMEGA_SERVER_API_KEY",
  "OMEGA_SERVER_TOKEN",
]);

/**
 * `env` for the Claude Code that runs a member of a swarm: without {@link NOT_FOR_CLAUDE_CODE}, and without the swarm's
 * token under any other name. Provider keys and every other variable stay.
 */
export function swarmCodeWorkerEnv(env: NodeJS.ProcessEnv, swarmToken: string): NodeJS.ProcessEnv {
  const token = swarmToken.trim();
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) => !NOT_FOR_CLAUDE_CODE.has(name.toUpperCase()) && value?.trim() !== token,
    ),
  );
}
