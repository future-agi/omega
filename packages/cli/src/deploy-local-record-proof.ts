// What this CLI may do with the secret NAMES a local deployment's revision recorded. The record lives in the project directory
// (`.omega/deploy/local/<name>/`), so a repository cloned with a planted one hands this machine names it never chose, on the live
// revision or on any other (a rollback target). Two things act on such a name: reading its value from the environment (env set, scale,
// rollback), and printing it as `--secret NAME` (or in a note) in a command the user may paste. Both wait for the same proof, per
// revision: that revision's entry carries a secretsMac this user's local deploy key verifies (it was written on this machine), and this
// Docker host holds the live revision's container and image labelled as this project's own (revisionNamesProvenHere). Without it nothing
// is read, and no printed command or note carries one of that revision's names.
import { isPrintableSecretName, revisionNamesProvenHere, type LocalDeploymentRecord } from "@omega/agent-server";

/** Whether revision `revision` of `name` in `projectRoot` has names this machine may act on; any failure to find out is "not proven". */
/** `snapshot.missingLiveContainer` (a plain redeploy only) lets a live revision whose container was removed by hand be proven by its image. */
export async function revisionIsThisMachines(projectRoot: string, name: string, revision: number | undefined, snapshot?: { readonly record?: LocalDeploymentRecord | undefined; readonly missingLiveContainer?: boolean }): Promise<boolean> {
  if (typeof revision !== "number" || !Number.isSafeInteger(revision)) return false;
  try { return await revisionNamesProvenHere({ projectRoot, name, revision, ...snapshot }) === true; } catch { return false; }
}

/**
 * A local deployment record as status --json prints it: a copy in which every revision entry that recorded secret names (or a malformed
 * `secrets` field) not proven written on this machine (revisionIsThisMachines, asked only of an entry with names) has
 * `environment.secrets` [] and `secretsWithheld: true`. The record is the project directory's, so its names are the cloned repository's
 * until proven. The deployer's object is not changed; an entry's `secretsMac` stays (a keyed MAC names nothing), and a proven entry is as recorded.
 */
export async function recordWithProvenNames<T extends { readonly revisions: readonly object[] }>(projectRoot: string, name: string, record: T): Promise<T> {
  const own = (value: unknown, key: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  const revisions = await Promise.all(record.revisions.map(async (entry) => {
    const environment = own(entry, "environment"), secrets = own(environment, "secrets");
    if (secrets === undefined || (Array.isArray(secrets) && secrets.length === 0)) return entry;
    const revision = own(entry, "revision");
    if (Array.isArray(secrets) && await revisionIsThisMachines(projectRoot, name, typeof revision === "number" ? revision : undefined)) return entry;
    return { ...entry, environment: { ...environment as object, secrets: [] }, secretsWithheld: true };
  }));
  return { ...record, revisions };
}

/**
 * Process names that are never read from the environment on a record's say-so, even on a proven record: they describe this shell or
 * steer this program and its children rather than hold a secret a deployment recorded, so a name like that in a record is a mistake
 * or an attempt to copy the shell into a container. Given with --secret on the command line they still work (the user typed them).
 *  - the login and shell identity: PATH, HOME, SHELL, USER, LOGNAME, PWD, OLDPWD, SHLVL, TERM, HOSTNAME, TMPDIR, LANG and LC_*;
 *  - the dynamic loader and runtime hooks, which run code: LD_*, DYLD_*, NODE_OPTIONS;
 *  - this tool's own control names: OMEGA_* (OMEGA_DOCKER_BIN and the OMEGA_*_TOKEN names choose what runs and what it trusts);
 *  - the Docker client's control names, which choose the daemon: DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG, DOCKER_CERT_PATH;
 *  - names other programs obey for where they connect, load code or find credentials: BASH_ENV, ENV, IFS, PS4, PROMPT_COMMAND, NODE_PATH,
 *    NODE_EXTRA_CA_CERTS, NODE_TLS_REJECT_UNAUTHORIZED, PYTHONPATH, HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY, SSH_AUTH_SOCK, GIT_SSH_COMMAND,
 *    KUBECONFIG, XDG_CONFIG_HOME, DOCKER_TLS_VERIFY, DOCKER_BUILDKIT, TERM_PROGRAM (a proxy URL or agent socket is the user's, not a deployment's).
 */

/** Whether a recorded secret NAME may be read from the environment at all: a valid variable name that is not one of the process names above. */
export function mayReadFromEnvironment(name: string): boolean {
  // The list itself lives beside isEnvironmentName in @omega/agent-server, so the deployer's own printed commands apply it too.
  return isPrintableSecretName(name);
}

/**
 * Whether a recorded secret NAME (of a proven revision) may be printed as `--secret NAME` in a command or named in a note: the same test
 * as reading it, since a printed `--secret NAME` reads NAME from the environment when it is pasted. A process name never prints.
 */
export function mayBePrinted(name: string): boolean { return mayReadFromEnvironment(name); }

/** The line that says why a printed command carries no recorded secret name. */
export const WITHHELD_NAMES_NOTE = "Recorded secret names are left out of the commands above: this revision's secrets cannot be verified as written on this machine (its record carries no secrets MAC this user's local deploy key verifies, or Docker holds no live container and image of this deployment labelled as this project's).";
