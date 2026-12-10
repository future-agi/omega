// `omega deploy events --local-docker`: the local record's events, in the control plane command's table and --json shape;
// --limit keeps the newest n. The page is built by agent-server's localDockerEvents (see local-docker-events.ts).
import { localDockerEvents } from "@omega/agent-server";
import { eventLines } from "./deploy-audit-events.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import type { DeployOutputRedactor } from "./deploy-connection-output.js";
import { location, notFoundLine } from "./deploy-local-management.js";
import { ownField } from "./own-fields.js";

export function localEventsCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): number {
  const { projectRoot, name } = location(parsed), limit = ownField(parsed, "limit");
  const result = localDockerEvents({ projectRoot, name });
  if (result === undefined) {
    io.printError(output.text(notFoundLine(name, projectRoot)));
    return 1;
  }
  const shown = limit === undefined || limit >= result.events.length ? result.events : result.events.slice(result.events.length - limit);
  const { deploymentId, name: recorded, ...rest } = result;
  if (ownField(parsed, "json") === true) io.print(JSON.stringify(output.value({ deployment: { id: deploymentId, name: recorded ?? name }, ...rest, events: shown }), null, 2));
  else for (const line of eventLines(result, shown, name)) io.print(output.text(line));
  return 0;
}
