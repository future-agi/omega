import { describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioClientOptions } from "./client.js";

const stopped = { stopped: { at: "2026-11-19T12:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: false } };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
function setup() {
  const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response(stopped));
  const client = new StudioClient({ baseUrl: "https://studio.invalid/", token: "fixture", fetch });
  return { client, fetch };
}

describe("StudioClient deployment stop", () => {
  it("reads, stops and resumes the deployment on the exact routes", async () => {
    const { client, fetch } = setup();
    expect(await client.stopDeployment({ reason: "maintenance" })).toEqual(stopped);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/deployment/stop", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ reason: "maintenance" });
    expect(await client.getDeploymentStop()).toEqual(stopped);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/deployment/stop", expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response({ stopped: null }));
    expect(await client.resumeDeployment()).toEqual({ stopped: null });
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/deployment/resume", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(fetch.mock.lastCall?.[1]?.body))).toEqual({});
  });

  it("sends the stop row version a resume names", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ stopped: null }));
    expect(await client.resumeDeployment({ version: 3 })).toEqual({ stopped: null });
    expect(JSON.parse(String(fetch.mock.lastCall?.[1]?.body))).toEqual({ version: 3 });
  });

  it("sends a resume's version and reason, and carries the control record and a stale-version refusal", async () => {
    const { client, fetch } = setup();
    const control = { schema: "omega.run-control/v1", scope: "deployment", target: "local", action: "resume", actor: { kind: "user", display: "you" },
      at: "2026-11-19T12:05:00.000Z", result: { status: "applied" }, version: 2 } as const;
    fetch.mockResolvedValueOnce(response({ stopped: null, control }));
    const resumed = await client.resumeDeployment({ version: 1, reason: "all clear" });
    expect(resumed.control.result.status).toBe("applied");
    expect(resumed).toEqual({ stopped: null, control });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ version: 1, reason: "all clear" });
    const refusal = { kind: "state", code: "RUNCTL_VERSION_STALE", message: "The deployment control changed (version 3); read GET /studio/v1/deployment/stop and resume again." };
    fetch.mockResolvedValueOnce(response({ error: { code: "invalid_request", message: "stale", details: { refusal, version: 3 } } }, 409));
    const stale = await client.resumeDeployment({ version: 2 }).catch((error: unknown) => error);
    expect(stale).toMatchObject({ status: 409, code: "invalid_request", details: { refusal, version: 3 } });
    fetch.mockResolvedValueOnce(response({ stopped: null }));
    await client.resumeDeployment();
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({});
  });

  it("sends an empty stop request by default and surfaces a refusal with the server's message", async () => {
    const { client, fetch } = setup();
    await client.stopDeployment();
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({});
    fetch.mockResolvedValueOnce(response({ error: { code: "forbidden", message: "Not allowed here." } }, 403));
    const refusal = await client.resumeDeployment().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(StudioClientError);
    expect(refusal).toMatchObject({ status: 403, code: "forbidden", message: "Not allowed here." });
  });
});
