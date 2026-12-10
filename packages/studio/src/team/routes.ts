// `POST /studio/v1/entries/{entryId}/team`: put an agent the entry carries on its team. The membership is stored once per
// entry and agent; every later run of the entry says it in `metadata.studioTeam` (threads/run-model.ts) and the process that
// holds the code registers each member before the run starts (team/register.ts).

import {
  parseStudioTeamAddRequest, StudioProtocolError, studioTeamAgentNotFoundMessage, studioTeamReceipt, type StudioTeamAddResult
} from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import { loadedEntryFromRoute } from "../routes/entry-lookup.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { studioCarriedAgents } from "./carried.js";

async function addTeamMember(context: StudioRouteContext): Promise<void> {
  const { entry, body } = loadedEntryFromRoute(context);
  let request;
  try { request = parseStudioTeamAddRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes))); }
  catch (error) {
    if (error instanceof TypeError) throw new StudioProtocolError("invalid_request", error.message, 400);
    throw error;
  }
  const agent = studioCarriedAgents(body).find((carried) => carried.id === request.agentId);
  if (agent === undefined) {
    throw new StudioProtocolError("agent_not_found", studioTeamAgentNotFoundMessage(entry.label, request.agentId, entry.id), 404, { entryId: entry.id, agentId: request.agentId });
  }
  // Only an agent that waits for a person is stored: one whose code lets the entry's agents ask it is on the team already.
  const added = agent.waits && context.state.devStore.team.add(entry.id, agent.id, new Date().toISOString());
  const result: StudioTeamAddResult = {
    entryId: entry.id, agent: { id: agent.id, name: agent.name }, added, receipt: studioTeamReceipt(agent.name, entry.label, added)
  };
  context.reply.json(200, result);
}

export const teamRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/entries/{entryId}/team", group: "api", operationId: "addTeamMember", handle: addTeamMember }
];
