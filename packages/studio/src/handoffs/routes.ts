// `GET /studio/v1/entries/{entryId}/handoffs`: the entry's declared handoff routes, projected on every request.

import { loadedEntryFromRoute } from "../routes/entry-lookup.js";
import type { StudioRoute } from "../routes/route.js";
import { projectStudioHandoffs } from "./handoff-graph.js";

export const handoffRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/entries/{entryId}/handoffs", group: "api", operationId: "getEntryHandoffs",
    handle: (context) => {
      const { entry, body } = loadedEntryFromRoute(context);
      context.reply.json(200, projectStudioHandoffs(entry, body));
    }
  }
];
