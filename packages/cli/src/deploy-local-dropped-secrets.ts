// A local deploy that leaves out a live revision's secret (neither supplied nor carried from its store) asks before it starts.
// An interactive terminal is asked (y/N); without one the deploy refuses (exit 2) unless --yes.
import { noAnswerAfterStop } from "./after-stop.js";
import { createInterface } from "node:readline/promises";
import { localDockerEnv } from "@omega/agent-server";
import { DeployConfirmationRequired } from "./deploy-confirmation.js";
import { mayBePrinted, revisionIsThisMachines } from "./deploy-local-record-proof.js";
import type { DeployCommandIo } from "./deploy-command.js";
import { deployCommandLine, withSecretFlags } from "./deploy-pasteable.js";

/** What a deploy that leaves out recorded secrets drops, for the failure footer. */
export interface DroppedSecrets {
  readonly names: readonly string[]; readonly revision: number;
  /** The revision these names come from is not proven to be this machine's (its secrets MAC does not verify, or Docker does not show the
   * deployment as this project's): no recorded name is printed, in prose or in a --secret flag. */
  readonly withheld?: true;
}

/** The terminal this invocation can ask on: a test's, or the process's own. */
export interface DropTerminal {
  readonly isTty?: boolean | undefined;
  readonly confirm?: ((question: string) => Promise<boolean>) | undefined;
}

/** The recorded secret names of the live revision that `given` leaves out, with that revision; none when nothing records any. */
export async function droppedSecretsOf(projectRoot: string, name: string, given: readonly string[]): Promise<DroppedSecrets | undefined> {
  let live;
  try { live = await localDockerEnv({ projectRoot, name }); } catch { return undefined; }
  if (live === undefined || !live.live || !live.recorded) return undefined;
  const names = live.secrets.filter((key) => !given.includes(key));
  if (names.length === 0) return undefined;
  // A record in the project directory can name anything; a name is printed (and offered as --secret) only once the live revision's
  // secrets MAC verifies under this user's key and this Docker host shows it is this project's own. Short of that the deploy still asks,
  // without naming what the record lists.
  // A plain redeploy in place of a live container removed by hand proves that revision by its image (revisionIsThisMachines).
  return await revisionIsThisMachines(projectRoot, name, live.revision, { missingLiveContainer: true }) ? { names, revision: live.revision } : { names: [], revision: live.revision, withheld: true };
}

/** The reason shared by the secret-only and combined refusals. */
export function droppedSecretsReason(dropped: DroppedSecrets, deployment: string): string {
  const withheld = dropped.withheld === true, one = !withheld && dropped.names.length === 1, list = dropped.names.join(", ");
  return withheld ? `Revision ${dropped.revision} of ${deployment} records secrets this deploy does not pass (their names are withheld: this revision's secrets cannot be verified as written on this machine). The new revision would run without them`
    : `Revision ${dropped.revision} of ${deployment} has ${one ? "a secret" : "secrets"} this deploy does not pass: ${list}. The new revision would run without ${one ? "it" : "them"}`;
}

/** The refusal's and the question's `--secret NAME` list. */
export function keepSecretsFlags(names: readonly string[]): string { return names.filter((key) => mayBePrinted(key)).map((key) => `--secret ${key}`).join(" "); }

/**
 * Before the deploy starts: `undefined` to go ahead, or the exit code of a deploy the user declined (1). With --yes it goes ahead (the
 * deployer's warning names what is dropped); with no terminal and no --yes it refuses with a usage error naming --secret NAME and --yes.
 */
export async function confirmDroppedSecrets(dropped: DroppedSecrets, deployment: string, yes: boolean, terminal: DropTerminal, io: Pick<DeployCommandIo, "printError">,
  /** The invocation's arguments after `omega deploy`, and its redactor's test: the refusal prints one full command per choice from them. */
  args?: readonly string[], same?: (text: string) => boolean): Promise<number | undefined> {
  if (yes) return undefined;
  const withheld = dropped.withheld === true, one = !withheld && dropped.names.length === 1;
  const head = droppedSecretsReason(dropped, deployment);
  const keep = withheld ? "--secret NAME for each secret you want to keep" : `${keepSecretsFlags(dropped.names)} to keep ${one ? "it" : "them"}`;
  const interactive = terminal.isTty ?? (process.stdin.isTTY === true && process.stderr.isTTY === true); // the question is written to stderr
  if (!interactive) {
    // Round 11 (S6): each choice is one full command, the user's own with --secret NAME added, or with --yes added; a withheld name
    // cannot be printed, so keeping those is told, not printed.
    const kept = args === undefined || withheld ? undefined : deployCommandLine(withSecretFlags(args, dropped.names.filter((key) => mayBePrinted(key))), same);
    const without = args === undefined ? undefined : deployCommandLine([...args, "--yes"], same);
    const them = one ? "it" : "them";
    if (without !== undefined && (withheld || kept !== undefined)) {
      throw new DeployConfirmationRequired([`${head}.`, withheld ? "To keep them, run this deploy again with --secret NAME for each secret you want to keep." : `To keep ${them}: ${kept!}`,
        `To deploy without ${them}: ${without}`].join("\n"));
    }
    throw new DeployConfirmationRequired(`${head}.\nPass ${keep}, or --yes to deploy without ${them}.`);
  }
  const ask = terminal.confirm ?? (async (question: string) => {
    const lines = noAnswerAfterStop(createInterface({ input: process.stdin, output: process.stderr }));
    // End of input (Ctrl-D, Ctrl-C) closes the interface: that is a no, never a hang.
    try { return /^\s*y(?:es)?\s*$/i.test(await new Promise<string>((resolve) => { lines.once("close", () => resolve("")); void lines.question(`${question} [y/N] `).then(resolve); })); } finally { lines.close(); }
  });
  if (await ask(`${head} (pass ${keep}). Deploy without ${one ? "it" : "them"}?`)) return undefined;
  io.printError("Nothing was deployed.");
  return 1;
}

/** After a failed deploy's message: the names it dropped, and how to keep them. */
export function droppedSecretsFooter(dropped: DroppedSecrets): string[] {
  if (dropped.withheld === true) return [`Not passed to this deploy: the recorded secrets of revision ${dropped.revision} (their names are withheld: this revision's secrets cannot be verified as written on this machine). Pass --secret NAME for each one to keep.`];
  return [`Not passed to this deploy: ${dropped.names.join(", ")} (${dropped.names.length === 1 ? "a secret" : "secrets"} of revision ${dropped.revision}). Pass ${keepSecretsFlags(dropped.names)} to keep ${dropped.names.length === 1 ? "it" : "them"}.`];
}

/** Whether a progress line is the deployer's own warning that a deploy drops recorded secrets: told once, so the failure footer does not repeat it. */
export function droppedWarningShown(line: string): boolean {
  return /^\s*Warning: .+ (?:was a secret|were secrets) of revision \d+ and (?:is|are) (?:not passed|unset) now;/u.test(line);
}
