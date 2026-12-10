// `/studio/v1/samples`: the samples Studio ships and whether one can be created in this project (`GET`), and creating
// one after the person confirmed it (`POST`, start-sample.ts). omega dev's watcher sees the new files and loads the
// sample's agents, as it does for any edit.

import { parseStudioSampleCreateRequest, type StudioSampleCreated } from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { createStudioSample, studioSampleList } from "./start-sample.js";

async function create(context: StudioRouteContext): Promise<void> {
  const request = parseStudioSampleCreateRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const { project } = context.state;
  const created: StudioSampleCreated = createStudioSample(project.root, request.sample, project.entries.length);
  context.reply.json(201, created);
}

export const sampleRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/samples", group: "api", operationId: "getSamples",
    handle: ({ reply, state }) => reply.json(200, studioSampleList(state.project.root, state.project.entries.length))
  },
  { method: "POST", path: "/studio/v1/samples", group: "api", operationId: "createSample", handle: create }
];
