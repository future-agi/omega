import { describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioClientOptions } from "./client.js";

const ITEM = { name: "alpha", source: "local-docker", status: "stopped", url: "http://127.0.0.1:18761", currentRevision: 2, updatedAt: "2026-11-29T10:00:00.000Z", project: "fixture" };
const DETAIL = { ...ITEM, revisions: [{ id: 2, createdAt: "2026-11-29T10:00:00.000Z", status: "live", image: "omega-deploy-alpha:r2" }] };
const PAGE = { events: [{ at: "2026-11-29T10:00:00.000Z", kind: "deployment.stopped", message: "Deployment stopped at revision 2." }], total: 1, nextOffset: null };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
function setup(value: unknown) {
  const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response(value));
  const client = new StudioClient({ baseUrl: "https://studio.invalid/", token: "fixture", fetch });
  return { client, fetch };
}

describe("StudioClient local deployments", () => {
  it("lists local Docker deployments on the exact route, with the source filter when given", async () => {
    const { client, fetch } = setup([ITEM]);
    expect(await client.listLocalDeployments()).toEqual([ITEM]);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/deployments", expect.objectContaining({ method: "GET" }));
    expect(await client.listLocalDeployments({ source: "local-docker" })).toEqual([ITEM]);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/deployments?source=local-docker", expect.objectContaining({ method: "GET" }));
  });

  it("reads one deployment and a page of its events with the name encoded and the page query", async () => {
    const { client, fetch } = setup(DETAIL);
    expect(await client.getLocalDeployment("alpha")).toEqual(DETAIL);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/deployments/alpha", expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response(PAGE));
    expect(await client.listLocalDeploymentEvents("alpha", { limit: 1, offset: 2 })).toEqual(PAGE);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/deployments/alpha/events?limit=1&offset=2", expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response(PAGE));
    await client.listLocalDeploymentEvents("a/b");
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/deployments/a%2Fb/events", expect.objectContaining({ method: "GET" }));
  });

  it("refuses an answer outside the schema and surfaces a 404 with the server's message", async () => {
    const { client, fetch } = setup([{ ...ITEM, env: { KEY: "value" } }]);
    await expect(client.listLocalDeployments()).rejects.toThrow(/env/);
    fetch.mockResolvedValueOnce(response({ error: { code: "not_found", message: "No local deployment has this name." } }, 404));
    const refusal = await client.getLocalDeployment("missing").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(StudioClientError);
    expect(refusal).toMatchObject({ status: 404, code: "not_found", message: "No local deployment has this name." });
  });
});
