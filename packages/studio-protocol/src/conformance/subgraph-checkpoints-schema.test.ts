import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseStudioForkRequest, parseStudioSubgraphCheckpoints } from "../fork.js";
import { validateStudioJsonSchema, type StudioJsonSchema } from "./json-schema.js";
import { studioOpenApiDocument } from "./openapi.js";

const request = { $ref: "#/components/schemas/StudioForkRequest" };
const list = { $ref: "#/components/schemas/StudioSubgraphCheckpoints" };
const item = { checkpointId: "1f0-a", checkpointNs: "review:7c1", ns: ["review[0]"], group: "review", nodeId: "review",
  createdAt: "2026-11-20T00:00:00.000Z", next: ["grade"] };
const published = JSON.parse(readFileSync(new URL("../../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as StudioJsonSchema;

describe.each([["conformance components", studioOpenApiDocument()], ["published OpenAPI", published]] as const)(
  "subgraph checkpoints contract: %s", (_name, document) => {
    it("SUBGRAPH-FORK-NS: a fork request may carry checkpointNs, parser == schema", () => {
      for (const [value, ok] of [["review:7c1", true], ["", false], [7, false], ["x".repeat(1025), false]] as const) {
        const body = { checkpointId: "cp", checkpointNs: value };
        expect(validateStudioJsonSchema(request, body, document).length === 0, JSON.stringify(value).slice(0, 20)).toBe(ok);
        if (ok) expect(parseStudioForkRequest(body).checkpointNs).toBe(value);
        else expect(() => parseStudioForkRequest(body)).toThrow();
      }
    });

    it("SUBGRAPH-LIST-SHAPE: the list body is exactly {items, truncated}, parser == schema", () => {
      const good = { items: [item], truncated: false };
      expect(validateStudioJsonSchema(list, good, document)).toEqual([]);
      expect(parseStudioSubgraphCheckpoints(good)).toEqual(good);
      for (const bad of [{ items: [], truncated: "no" }, { items: [{ ...item, extra: 1 }], truncated: false }, { items: [{ ...item, next: "grade" }], truncated: false },
        { items: [{ ...item, ns: [] }], truncated: false }, { items: [item] }, { items: [item], truncated: false, more: 1 }, []]) {
        expect(validateStudioJsonSchema(list, bad, document).length, JSON.stringify(bad).slice(0, 40)).toBeGreaterThan(0);
        expect(() => parseStudioSubgraphCheckpoints(bad)).toThrow();
      }
    });

    it("SUBGRAPH-LIST-ROUTE: GET /studio/v1/threads/{threadId}/checkpoints/{checkpointId}/subgraphs is documented", () => {
      const paths = (document as { paths: Record<string, Record<string, { operationId?: string }>> }).paths;
      expect(paths["/studio/v1/threads/{threadId}/checkpoints/{checkpointId}/subgraphs"]?.get?.operationId).toBe("listThreadSubgraphCheckpoints");
    });
  });
