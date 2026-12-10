// The run starter (`startedBy`) in the protocol: its OpenAPI component on the run view and the run list item, the client's
// lazy read of the request a run was started with, and the Studio page's Graph start header (allowed across origins).
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { StudioClient, STUDIO_CORS_REQUEST_HEADERS, STUDIO_STARTED_IN_HEADER } from "./client/index.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";

const schemas = () => (studioOpenApiDocument() as { components: { schemas: Record<string, any> } }).components.schemas;

describe("the run starter in the protocol", () => {
  it("is an optional startedBy on the run view and the run list item, with kind required", () => {
    for (const name of ["StudioRunView", "StudioRunListItem"]) {
      expect(schemas()[name].properties.startedBy).toEqual({ $ref: "#/components/schemas/StudioRunStarter" });
      expect(schemas()[name].required).not.toContain("startedBy");
    }
    const starter = schemas().StudioRunStarter;
    expect(starter.required).toEqual(["kind"]);
    expect(starter.additionalProperties).toBe(false);
    expect(starter.properties.kind.enum).toEqual(["person", "api", "schedule", "unknown"]);
    expect(Object.keys(starter.properties.schedule.properties)).toEqual(["id", "entry", "cron", "timezone", "scheduledAt", "runNow", "deleted"]);
  });

  it("is in the checked-in OpenAPI document", () => {
    const written = JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8"));
    expect(written.components.schemas.StudioRunStarter).toBeDefined();
    expect(written.components.schemas.StudioRunStarter).toEqual(schemas().StudioRunStarter);
  });

  it("reads the request a run was started with only when asked, and marks the page's Graph start", async () => {
    const fetch = vi.fn(async (..._args: unknown[]) => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    const client = new StudioClient({ baseUrl: "http://127.0.0.1:4191", token: "t", fetch: fetch as never });
    await client.getRunRequest("run 1");
    expect(String(fetch.mock.calls[0]![0])).toBe("http://127.0.0.1:4191/studio/v1/runs/run%201?include=request");
    await client.run({ input: {} }, { startedIn: "graph" });
    expect(new Headers((fetch.mock.calls[1]![1] as RequestInit).headers).get(STUDIO_STARTED_IN_HEADER)).toBe("graph");
    await client.run({ input: {} });
    expect(new Headers((fetch.mock.calls[2]![1] as RequestInit).headers).get(STUDIO_STARTED_IN_HEADER)).toBeNull();
    expect(STUDIO_STARTED_IN_HEADER).toBe("x-studio-started-in");
    expect(STUDIO_CORS_REQUEST_HEADERS).toContain("x-studio-started-in");
  });
});
