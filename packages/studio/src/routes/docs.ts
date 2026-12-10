// `GET /studio/v1/openapi.json` and `GET /docs`: this server's contract, as JSON and as a local page.

import { studioOpenApiDocument } from "@omega/studio-protocol";
import { renderStudioDocsPage, STUDIO_DOCS_CSP } from "./docs-page.js";
import type { StudioRoute } from "./route.js";

// Worded for the server that answers: omega dev's local token, or omega serve's deployment and bearer token.
export const docsRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/openapi.json", group: "meta", operationId: "getOpenApi",
    handle: ({ reply, state }) => reply.json(200, studioOpenApiDocument(state.identity))
  },
  {
    method: "GET", path: "/docs", group: "meta", operationId: "getDocs",
    handle: ({ reply, state }) => reply.html(200, renderStudioDocsPage(studioOpenApiDocument(state.identity), { langgraph: state.identity.mode === "serve" }), { "content-security-policy": STUDIO_DOCS_CSP })
  }
];
