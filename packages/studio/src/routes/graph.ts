// `GET /studio/v1/entries/{entryId}/graph?xray=N`: the declared graph, projected on every request.

import { projectStudioGraph, parseXray } from "../graph/projection.js";
import { entryFromRoute, loadedEntryFromRoute } from "./entry-lookup.js";
import type { StudioRoute } from "./route.js";

export const graphRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/entries/{entryId}/graph", group: "api", operationId: "getEntryGraph",
    handle: (context) => {
      entryFromRoute(context);
      const xray = parseXray(context.url.searchParams.get("xray"));
      const { entry, body } = loadedEntryFromRoute(context);
      context.reply.json(200, projectStudioGraph(entry, body, xray));
    }
  }
];
