// `omega deploy rollback <revision>`: serve an earlier revision again, one that served before (superseded). The revision
// live when it runs is sent as the fence, so the control plane refuses when another one went live in between. --yes is required before the token is
// read or any request is made, as remote teardown requires it. The Idempotency-Key is made here, so --json can name it.
import { randomUUID } from "node:crypto";
import { createDeployOutputRedactor, PROFILE_REGISTRY_NOTE, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { ownField } from "./own-fields.js";
import { requireDeployConfirmation } from "./deploy-confirmation.js";

export async function deployRollbackCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  requireDeployConfirmation({ action: "rollback", yes: ownField(parsed, "yes") });
  const target = ownField(parsed, "revision");
  if (target === undefined) throw new Error("omega deploy rollback needs the revision to serve again: omega deploy rollback <revision> ...");
  const name = managementName(parsed);
  const session = openManagementSession(parsed, io, output, connect);
  try {
    const found = await session.find(name);
    const before = await session.client.get(found.id);
    const live = before.liveRevision;
    if (live === null) throw new Error(`${name} has no live revision to roll back from; deploy it again.`);
    if (live === target) throw new Error(`Revision ${target} of ${name} is already live; there is nothing to roll back.`);
    const chosen = before.revisions.find((item) => item.revision === target);
    if (before.revisions.length > 0 && chosen === undefined) {
      throw new Error(`${name} has no revision ${target}. List its revisions with omega deploy revisions.`);
    }
    // Only a revision that served before (superseded) can serve again; a status this CLI does not know is left to the
    // control plane to judge.
    if (chosen !== undefined && chosen.status !== "superseded" && chosen.status !== "unknown") {
      throw new Error(`Revision ${target} of ${name} never served (it is ${chosen.status}); only a revision that went live before can be rolled back to.`);
    }
    const idempotencyKey = `omega-rollback-${randomUUID()}`;
    const after = await session.client.rollback(found.id, target, { expectLive: live, idempotencyKey });
    const completed = after.liveRevision === target && after.status === "live";
    const check = session.statusCommand(name);
    const hint = check === undefined ? ` ${PROFILE_REGISTRY_NOTE}` : session.safe(check) === check ? ` Check it with: ${check}` : "";
    session.emit({ deployment: after, idempotencyKey, rollback: { from: live, to: target, completed } }, [completed
      ? `Rolled back ${name}: revision ${target} is live (revision ${live} was).`
      : `Rollback of ${name} to revision ${target} accepted (revision ${live} was live); the control plane is switching.${hint}`]);
    return 0;
  } catch (error) {
    throw managementFailure(error, parsed);
  }
}
