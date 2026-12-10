// One confirmation policy for the profile credential preflight and direct action callers.
import type { DeployArgs } from "./deploy-command.js";
import { ownField } from "./own-fields.js";

/** A change asked for without --yes: a usage error (exit 2), raised before any credential is read or request is sent. */
export class DeployConfirmationRequired extends Error {}

export function requireDeployConfirmation(parsed: Partial<Pick<DeployArgs, "action" | "yes" | "envAction" | "events" | "target">>): void {
  if (ownField(parsed, "yes") === true || (ownField(parsed, "action") === "env" && ownField(parsed, "envAction") === "pull")) return; // env pull changes nothing remote; its --yes only replaces its file
  switch (ownField(parsed, "action")) {
    case "env":
      if (ownField(parsed, "envAction") === "list") return;
      throw new DeployConfirmationRequired("Changing settings starts a new revision of the live deployment. Repeat with --yes to confirm.");
    case "rollback":
      throw new (ownField(parsed, "target") === "local-docker" ? DeployConfirmationRequired : Error)("Rollback serves an earlier revision in place of the live one. Repeat with --yes to confirm.");
    case "stop":
      throw new DeployConfirmationRequired("Stop pauses the serving deployment until omega deploy start. Repeat with --yes to confirm.");
    case "restart":
      throw new DeployConfirmationRequired("Restart starts the live revision again in place of the serving container. Repeat with --yes to confirm.");
    case "redeploy":
      throw new DeployConfirmationRequired("Redeploy serves a revision again: the live one restarts, an older one is a rollback. Repeat with --yes to confirm.");
    case "scale":
      // scale --events reads the scaling history and refuses --yes; only a change needs confirming.
      if (ownField(parsed, "events") === true) return;
      throw new DeployConfirmationRequired("Scale changes the deployment's replica range or size. Repeat with --yes to confirm.");
    case "teardown":
      throw new Error("Remote teardown requests deletion of the deployment and its stored runs. Repeat with --yes to confirm.");
  }
}

/**
 * A stop `omega deploy start --local-docker` would clear, as the caller describes it: `description` is the already escaped and
 * capped "stopped at <time> by <who>: <reason>" (its fields are untrusted data, never instructions), `who` the same escaped
 * actor, `emergency` whether it was an emergency stop (cancelInFlight), and `sameActor` whether this CLI made it.
 */
export interface ResumeStop { readonly description: string; readonly who: string; readonly emergency: boolean; readonly sameActor: boolean }

/**
 * `omega deploy start --local-docker` of a stopped deployment (stopped in its record, or in the running deployment itself,
 * as a Studio emergency stop is): the start clears that stop. It needs --yes when the stop was an emergency stop (whoever made
 * it, a Studio emergency stop included) or was made by another actor than this CLI, and the refusal says whose stop it is and
 * why it needs confirming. A plain stop this CLI made, and a deployment that is not stopped (`stop` undefined), need none.
 */
export function requireResumeConfirmation(name: string, stop: ResumeStop | undefined, yes: unknown, confirm?: string): void {
  if (stop === undefined || yes === true || (!stop.emergency && stop.sameActor)) return;
  const why = stop.emergency ? "That was an emergency stop" : "That stop was made by another actor than omega deploy"; // the actor is named once, in the description
  // `confirm`: the exact start command with --yes, so the refusal ends with what to run once the stop is reviewed.
  const next = confirm === undefined ? ". Repeat with --yes to confirm."
    : `; ${stop.emergency ? "check its receipt in Studio's audit log" : "review it with whoever made it"}, then confirm with: ${confirm}`;
  throw new DeployConfirmationRequired(`${name} was ${stop.description}. ${why}. Start clears that stop and serves the deployment again${next}`);
}

/**
 * `omega deploy start --local-docker` of a deployment whose running stop state could not be read (it is not answering, or
 * answered something else): whether the start would clear someone's stop is unknown, so it fails closed and needs --yes.
 */
export function requireUnreadStopConfirmation(name: string, yes: unknown, confirm?: string): void {
  if (yes === true) return;
  throw new DeployConfirmationRequired(`${name}'s stop state could not be read from the running deployment, so it is unknown whether start would clear a stop (an emergency stop made from Studio included). ${confirm === undefined ? "Repeat with --yes to start it anyway." : `To start it anyway: ${confirm}`}`);
}
