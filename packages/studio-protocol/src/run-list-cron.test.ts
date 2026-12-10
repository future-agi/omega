// The run list's `cron` filter (GET /studio/v1/runs?cron=<id>): the runs a schedule started, its firings and its Run nows.
// It is in the OpenAPI document and in the client's listRuns.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { StudioClient } from "./client/index.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";

type Parameter = { readonly name: string; readonly in: string; readonly schema: Record<string, unknown> };
const listRunsParameters = (document: unknown): readonly Parameter[] =>
  (document as { paths: Record<string, { get: { parameters: Parameter[] } }> }).paths["/studio/v1/runs"]!.get.parameters;

describe("the run list's cron filter", () => {
  it("is a query parameter of listRuns, in the generated and the checked-in document", () => {
    const cron = listRunsParameters(studioOpenApiDocument()).find((parameter) => parameter.name === "cron");
    expect(cron).toMatchObject({ in: "query", schema: { type: "string", minLength: 1, maxLength: 128 } });
    const written = JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8"));
    expect(listRunsParameters(written).find((parameter) => parameter.name === "cron")).toEqual(cron);
  });

  it("is sent by the client's listRuns", async () => {
    const fetch = vi.fn(async (..._args: unknown[]) => new Response(JSON.stringify({ runs: [], total: 0, nextOffset: null }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new StudioClient({ baseUrl: "http://127.0.0.1:4191", token: "t", fetch: fetch as never });
    await client.listRuns({ cron: "cron_1", limit: 5 });
    expect(String(fetch.mock.calls[0]![0])).toBe("http://127.0.0.1:4191/studio/v1/runs?limit=5&cron=cron_1");
  });
});
