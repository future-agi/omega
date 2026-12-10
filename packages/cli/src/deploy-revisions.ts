// `omega deploy revisions`: a deployment's revisions from its control plane, newest first (the client's order, whatever
// the control plane sent), with the live one marked. Settings and secret names are not shown; the JSON form is newest
// first too.
import type { DeploymentRevisions } from "@omega/agent-server";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";

export async function deployRevisionsCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const name = managementName(parsed);
  const session = openManagementSession(parsed, io, output, connect);
  let result: DeploymentRevisions;
  try {
    const found = await session.find(name);
    result = await session.client.revisions(found.id);
  } catch (error) {
    throw managementFailure(error, parsed);
  }
  session.emit({ deployment: { id: result.id, name: result.name }, liveRevision: result.liveRevision, revisions: result.revisions }, revisionLines(result));
  return 0;
}

function revisionLines(result: DeploymentRevisions): string[] {
  const count = result.revisions.length;
  const live = result.liveRevision === null ? "no revision is live" : `revision ${result.liveRevision} is live (*)`;
  return [
    `${result.name}: ${count} revision${count === 1 ? "" : "s"}, newest first; ${live}.`,
    ...result.revisions.map((item) => {
      const parts = [`  ${item.live ? "*" : " "} r${item.revision}`, item.status.padEnd(10), item.createdAt ?? "-"];
      if (item.bundle !== null) parts.push(`sha256 ${item.bundle.sha256.slice(0, 12)}`);
      const note = item.changeMessage ?? item.message;
      if (note !== null && note !== "") parts.push(note);
      return parts.join("  ");
    })
  ];
}
