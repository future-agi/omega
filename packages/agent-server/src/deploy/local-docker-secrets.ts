// Recovering a missing deployment secret requires its name, not its value, in the printed command.
import { isEnvironmentName, isPrintableSecretName } from "./environment-name.js";
import { DEFAULT_RESOURCE_PREFIX, LocalDeployError } from "./local-record.js";

/** The command a refusal prints, as the deployer knows it: `omega deploy <verb...> --local-docker --name <name> [--prefix] <args>`. */
export interface SecretsNeededCommand {
  /** `["rollback", "3"]`, `["scale"]`, `["env", "set"]`. */
  readonly verb: readonly string[];
  readonly name: string;
  /** Printed only when it is not the default. */
  readonly prefix: string;
  /** The verb's own arguments: `--memory 1g`, `NAME=value`, a NAME to unset. Never a secret value. */
  readonly args?: readonly string[];
}

/** What the CLI invocation adds to the command; the deployer knows none of it. */
export interface SecretsNeededInvocation {
  /** `--project <dir>`: given when it is not the current directory. */
  readonly project?: string;
  /** `--env-file <file>` and the secret names it supplied: those need no `--secret NAME` of their own. */
  readonly envFile?: { readonly path: string; readonly names: readonly string[] };
  /** Proven names with a value in the deployment store, omitted from the retry command. */
  readonly keptNames?: readonly string[];
  readonly timeoutSeconds?: number;
  readonly json?: boolean;
  readonly yes?: boolean;
  /** env set and unset only: the change skips the recorded release command, so the command to run says so too. */
  readonly skipReleaseCommand?: boolean;
  /**
   * The names come from a revision not proven to be written on this machine (its secrets MAC does not verify, local-revision-mac.ts, or
   * Docker does not hold the deployment as this project's, localDeploymentOwnedHere): a planted record could name a secret of the host.
   * The message then lists no recorded name at all; its command carries only the --secret names this invocation itself supplied.
   */
  readonly recordNotProven?: boolean;
}

/** Thrown when a local rollback, scale or `env set`/`env unset` needs recorded secrets this invocation did not supply; its message says how to supply them. */
export class LocalSecretsNeededError extends LocalDeployError {
  constructor(
    /** Whose secrets, and why (`Revision 3 of rux needs its secrets again`): the message's first line, before what was received and what is missing. */
    readonly headline: string,
    /** The recorded secret names not supplied, in record order. */
    readonly missing: readonly string[],
    /** Every recorded secret name the change needs, supplied or not: the command names each one. */
    readonly required: readonly string[],
    readonly command: SecretsNeededCommand,
    readonly invocation: SecretsNeededInvocation = {},
    /** The revision whose recorded names `required` lists: a rollback's target, the live revision for scale and env set/unset. */
    readonly revision?: number
  ) {
    super(secretsNeededMessage(headline, missing, required, command, invocation));
    this.name = "LocalSecretsNeededError";
  }

  /**
   * The same refusal, its command completed with what the invocation added. A refusal the deployer already knew to be unproven (its
   * revision's secrets MAC did not verify) stays unproven whatever the invocation says.
   */
  within(invocation: SecretsNeededInvocation): LocalSecretsNeededError {
    const unproven = this.invocation.recordNotProven === true || invocation.recordNotProven === true;
    return new LocalSecretsNeededError(this.headline, this.missing, this.required, this.command,
      unproven ? { ...invocation, recordNotProven: true } : invocation, this.revision);
  }
}

function secretsNeededMessage(headline: string, missing: readonly string[], required: readonly string[], command: SecretsNeededCommand,
  invocation: SecretsNeededInvocation): string {
  const fromFile = new Set(invocation.envFile?.names ?? []), withheld = invocation.recordNotProven === true;
  // Proven: every recorded name. Not proven: only the names this invocation supplied itself (received), never one the record alone named.
  // A missing name is offered as --secret only for a proven record and only when it is a variable name that is no process name
  // (isPrintableSecretName); a received one was this invocation's own.
  const kept = new Set(withheld ? [] : invocation.keptNames);
  const named = required.filter((key) => !kept.has(key) && !fromFile.has(key) && (!missing.includes(key) || (!withheld && isPrintableSecretName(key))));
  const argv = ["omega", "deploy", ...command.verb, "--local-docker", ...(invocation.project === undefined ? [] : ["--project", invocation.project]),
    "--name", command.name, ...(command.prefix === DEFAULT_RESOURCE_PREFIX ? [] : ["--prefix", command.prefix]), ...(command.args ?? []),
    ...(invocation.envFile === undefined ? [] : ["--env-file", invocation.envFile.path]),
    // env unset --secret NAME drops NAME: an env unset reads the secrets it keeps from the environment, so its command names none.
    ...(command.verb[0] === "env" && command.verb[1] === "unset" ? [] : named.flatMap((key) => ["--secret", key])),
    ...(invocation.timeoutSeconds === undefined ? [] : ["--timeout", String(invocation.timeoutSeconds)]),
    ...(invocation.json === true ? ["--json"] : []), ...(invocation.yes === true ? ["--yes"] : []),
    ...(invocation.skipReleaseCommand === true ? ["--skip-release-command"] : [])];
  // The recorded secrets this invocation did supply (by --secret or --env-file): named apart from the missing ones, never with a value.
  const received = required.filter((key) => !missing.includes(key));
  // A recorded name is free text from a file a clone can carry: one that is not a variable name prints quoted and escaped (one line, no
  // control characters), never as the shell words of a command.
  const shown = (key: string) => isEnvironmentName(key) ? key : JSON.stringify(key);
  const first = `${headline}. Received ${received.length === 0 ? "none" : received.map(shown).join(", ")}; still missing ${missing.map(shown).join(", ")} (no kept value).`;
  const exportable = missing.filter((key) => isPrintableSecretName(key));
  // The command below is the one line to paste, so nothing follows it. Unproven, no recorded name appears anywhere: not as missing, not
  // as received, not as a --secret option, not in an export line. The record may be a clone's, and nothing proves this machine wrote it.
  if (withheld) return [`${headline}. This revision's secrets cannot be verified as written on this machine; deploy again with --secret NAME for each secret it needs.`,
    `  ${argv.map(shellWord).join(" ")}`].join("\n");
  // --secret NAME reads each value from the environment, so the missing ones are exported there before the command runs.
  // Round 11 (S12): the names to export, with no placeholder value in the line.
  const words = exportable.length === 1 ? exportable[0]! : `${exportable.slice(0, -1).join(", ")} and ${exportable.at(-1)!}`;
  return [first, ...(exportable.length === 0 ? [] : [`Export ${words} in this shell first, then run:`]),
    `  ${argv.map(shellWord).join(" ")}`].join("\n");
}

/** One word as a POSIX shell reads it back: bare when it is plain, else single-quoted. */
function shellWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}
