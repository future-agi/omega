// `omega deploy restart` and `omega deploy redeploy`: serve a revision again without uploading a new bundle.
//   restart                 POST {id}/restart   { expectedRevision }              the live revision starts again in place
//   redeploy [--revision n] POST {id}/redeploy  { revisionId, expectedRevision }  the live one restarts; an older one is a rollback
// The revision live when it runs is sent as the fence, so the control plane refuses when another one went live in between.
// Neither re-reads the deployment's settings. --yes is required before the token is read or any request is made (exit 2
// without it). Each invocation sends one POST, never retried, with an Idempotency-Key: a fresh one, or --idempotency-key
// to retry the same change. --watch then follows `omega deploy status --watch` until the deployment is live or failed.
import { randomUUID } from "node:crypto";
import type { DeploymentDetail } from "@omega/agent-server";
import { createDeployOutputRedactor, PROFILE_REGISTRY_NOTE, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { requireDeployConfirmation } from "./deploy-confirmation.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { deployRemoteCommand } from "./deploy-remote.js";
import { ownField, regExpTest } from "./own-fields.js";

/** The status watch `--watch` hands over to once the change is accepted (a seam for tests). */
export type DeployStatusWatch = (parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor) => Promise<number>;

/** --idempotency-key: 1 to 256 printable ASCII characters without spaces at either end, as the deployments client sends. */
export function restartIdempotencyKey(action: string, value: string): string {
  if (action !== "restart" && action !== "redeploy") throw new Error("--idempotency-key is for omega deploy restart and redeploy.");
  if (value.length > 256 || value.trim() !== value || !regExpTest(/^[\x20-\x7e]+$/, value)) {
    throw new Error("--idempotency-key takes 1 to 256 printable characters without spaces at either end.");
  }
  return value;
}

/** --revision for redeploy: the revision to serve again, a whole number from 1. */
export function redeployRevision(action: string, value: string): number {
  if (action === "restart") throw new Error("omega deploy restart restarts the live revision; to serve another one, use omega deploy redeploy --revision <n>.");
  const number = regExpTest(/^[1-9][0-9]{0,15}$/, value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number)) throw new Error(`--revision must be a whole number from 1 to ${Number.MAX_SAFE_INTEGER}.`);
  return number;
}

export async function deployRestartCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory,
  watch: DeployStatusWatch = deployRemoteCommand
): Promise<number> {
  const action = ownField(parsed, "action") === "redeploy" ? "redeploy" : "restart";
  requireDeployConfirmation({ action, yes: ownField(parsed, "yes") });
  const name = managementName(parsed);
  const given = ownField(parsed, "idempotencyKey");
  const idempotencyKey = given === undefined ? `omega-${action}-${randomUUID()}` : restartIdempotencyKey(action, given);
  const json = ownField(parsed, "json") === true, following = ownField(parsed, "watch") === true;
  const session = openManagementSession(parsed, io, output, connect);
  let id: string, target: number;
  try {
    const found = await session.find(name);
    id = found.id;
    const before = await session.client.get(found.id);
    const live = before.liveRevision;
    if (live === null) throw new Error(`${name} has no live revision to ${action}; deploy it again.`);
    target = action === "redeploy" ? ownField(parsed, "revision") ?? live : live;
    // The detail lists at most 50 revisions: only a complete list can say a revision does not exist.
    if (target !== live && before.revisions.length > 0 && before.revisions.length < REVISIONS_LISTED && !before.revisions.some((item) => item.revision === target)) {
      throw new Error(`${name} has no revision ${target}. List its revisions with omega deploy revisions.`);
    }
    const client = session.client;
    let after: DeploymentDetail;
    if (action === "restart") {
      if (client.restart === undefined) throw new Error("This deployments client cannot restart a deployment.");
      after = await client.restart(found.id, { expectLive: live, idempotencyKey });
    } else {
      if (client.redeploy === undefined) throw new Error("This deployments client cannot redeploy a deployment.");
      after = await client.redeploy(found.id, { revision: target, expectLive: live, idempotencyKey });
    }
    const completed = after.status === "live" && after.liveRevision === target && after.operation?.status === "live";
    const check = session.statusCommand(name);
    const hint = following ? [] : check === undefined ? [PROFILE_REGISTRY_NOTE] : session.safe(check) === check ? [`  Check it with: ${check}`] : [];
    const value = action === "restart"
      ? { deployment: after, idempotencyKey, restart: { revision: live, idempotencyKey, completed } }
      : { deployment: after, idempotencyKey, redeploy: { revision: target, from: live, rollback: target !== live, idempotencyKey, completed } };
    const headline = action === "restart"
      ? `Restart of ${name} accepted: revision ${live} starts again in place, with no new revision.`
      : target === live
        ? `Redeploy of ${name} accepted: revision ${target} (the live one) starts again, as a restart.`
        : `Redeploy of ${name} accepted: revision ${target} is not the live one (revision ${live} is), so the control plane treats it as a rollback.`;
    const lines = [headline, "  Settings        not re-read: the revision keeps the image and settings it was made with",
      `  Idempotency-Key  ${idempotencyKey} (repeat with --idempotency-key to retry this same change)`, ...hint];
    // With --watch --json every object is one line: the accepted change, then each status change the watch prints.
    if (following && json) io.print(session.jsonLine(value));
    else session.emit(value, lines);
    if (!following) return 0;
  } catch (error) {
    throw managementFailure(error, parsed);
  }
  const watched = await watch(statusWatchArgs(parsed), io, output);
  if (watched !== 0) return watched;
  // status --watch stops on a live deployment; the old container keeps serving while its successor is checked, so
  // read once more that the change itself went live: the target revision is live and the operation did not fail.
  try {
    // A deployment can read live while its operation is still running (the old container serves until the new one passes
    // its checks), so keep reading, every 2 s for at most 60 s, until the operation itself reaches live or failed.
    let final = await session.client.get(id);
    for (let waited = 0; final.operation !== null && IN_PROGRESS.has(final.operation.status) && waited < CONFIRM_WAIT_MS; waited += CONFIRM_POLL_MS) {
      await new Promise((resolve) => { setTimeout(resolve, CONFIRM_POLL_MS); });
      final = await session.client.get(id);
    }
    if (final.operation !== null && IN_PROGRESS.has(final.operation.status)) {
      io.printError(session.safe(`The ${action} of ${name} is not confirmed yet: its operation is still ${final.operation.status}; check it with omega deploy status.`));
      return 1;
    }
    if (final.operation?.status === "failed") {
      io.printError(session.safe(`The ${action} of ${name} failed${final.operation.message === null ? "" : `: ${final.operation.message}`}; revision ${final.liveRevision ?? "none"} is serving.`));
      return 1;
    }
    if (final.liveRevision !== target) {
      io.printError(session.safe(`Revision ${target} of ${name} is not live yet (revision ${final.liveRevision ?? "none"} is); check it with omega deploy status.`));
      return 1;
    }
    return 0;
  } catch (error) {
    throw managementFailure(error, parsed);
  }
}

/** Operation states that are not yet an answer; the post-watch read waits these out (bounded). */
const IN_PROGRESS: ReadonlySet<string> = new Set(["queued", "building", "deploying"]);
const CONFIRM_POLL_MS = 2000;
const CONFIRM_WAIT_MS = 60_000;

/** The contract's cap on the revisions a deployment detail lists. */
const REVISIONS_LISTED = 50;

/** The same connection and name, as `omega deploy status --watch` (its --timeout, default 600 s, bounds the whole watch). */
function statusWatchArgs(parsed: DeployArgs): DeployArgs {
  const status: Record<string, unknown> = {};
  for (const field of Object.keys(parsed)) status[field] = ownField(parsed as unknown as Record<string, unknown>, field);
  status.action = "status";
  status.watch = true;
  delete status.yes;
  delete status.idempotencyKey;
  delete status.revision;
  return status as unknown as DeployArgs;
}
