// A non-conforming server (a JSON null subgraphs body, or a null first subgraph) is a recorded violation, never a crash.
import { expect, it } from "vitest";
import { studioOpenApiDocument } from "./openapi.js";
import { checkResponse, runStudioShapeSuite } from "./shape-suite.js";
import type { StudioJsonSchema } from "./json-schema.js";

function server(subgraphs: unknown): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input)).pathname;
    const json = (body: unknown, status = 200) => Response.json(body, { status });
    if (url === "/studio/v1/info") return json({ capabilities: [] });
    if (url === "/studio/v1/entries") return json({ entries: [{ id: "e", kind: "workflow", label: "e", status: "ready", runnable: false }] });
    if (url === "/studio/v1/entries/e/subgraphs") return json(subgraphs);
    return json({ error: { code: "not_found", message: "x" } }, 404);
  }) as typeof fetch;
}

for (const [name, body] of [["a null body", null], ["a null first subgraph", { subgraphs: [null] }]] as const) {
  it(`SHAPE-SUBGRAPHS-NULL: ${name} does not crash the conformance run`, async () => {
    // The stub is not a full server, so the suite may stop later on its own checks; it must not stop on the null.
    const outcome = await runStudioShapeSuite({ baseUrl: "http://127.0.0.1:1", token: "synthetic-shape-token-0000000000000000000000", fetch: server(body) })
      .then(() => undefined, (error: unknown) => error);
    expect(outcome === undefined ? "" : String((outcome as Error).message)).not.toMatch(/Cannot convert undefined or null|Cannot read properties of null/);
  });

  it(`SHAPE-SUBGRAPHS-NULL: ${name} is reported as a violation of the subgraphs operation, without throwing`, () => {
    const document = studioOpenApiDocument() as StudioJsonSchema;
    for (const url of ["/studio/v1/entries/e/subgraphs", "/studio/v1/entries/e/subgraphs?recurse=true"]) {
      let check: ReturnType<typeof checkResponse> | undefined;
      expect(() => { check = checkResponse(document, "get", url, 200, "application/json", JSON.stringify(body)); }, url).not.toThrow();
      expect(check?.operationId, url).toBe("getEntrySubgraphs");
      expect(check?.ok, url).toBe(false);
      expect(check?.violations?.length, url).toBeGreaterThan(0);
    }
  });
}
