import { describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioClientOptions } from "./client.js";
import { STUDIO_RUN_SHARE_PROTOCOL } from "../run-share.js";

const TOKEN = "T".repeat(43);
const share = { id: "share_1", runId: "run/1", expiresAt: "2026-12-22T12:00:00.000Z", createdAt: "2026-11-22T12:00:00.000Z", actor: "local" };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function setup() {
  const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response({}));
  return { fetch, client: new StudioClient({ baseUrl: "https://studio.invalid/", token: "fixture", fetch }) };
}

describe("StudioClient run shares", () => {
  it("creates a link with an encoded run id, the expiry and the rotate flag", async () => {
    const { client, fetch } = setup();
    const base = `https://studio.invalid/studio/v1/runs/${encodeURIComponent("run/1")}/share`;
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...share, url: `/studio/v1/shared/${TOKEN}`, token: TOKEN } }, 201));
    const created = await client.shares.create("run/1", { expiresInDays: 7 });
    expect(created.share.token).toBe(TOKEN);
    expect(fetch).toHaveBeenLastCalledWith(base, expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ expiresInDays: 7 });
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...share, url: `/studio/v1/shared/${TOKEN}`, token: TOKEN } }, 201));
    await client.shares.create("run/1", {}, { rotate: true });
    expect(fetch).toHaveBeenLastCalledWith(`${base}?rotate=true`, expect.objectContaining({ method: "POST" }));
  });

  it("refuses an invalid expiry before sending", async () => {
    const { client, fetch } = setup();
    await expect(client.shares.create("run-1", { expiresInDays: 0 })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads the status, lists a page and revokes", async () => {
    const { client, fetch } = setup();
    const base = `https://studio.invalid/studio/v1/runs/${encodeURIComponent("run/1")}`;
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...share, url: null } }));
    expect((await client.shares.status("run/1")).share?.id).toBe("share_1");
    expect(fetch).toHaveBeenLastCalledWith(`${base}/share`, expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_RUN_SHARE_PROTOCOL, items: [{ ...share, url: null }], nextCursor: null }));
    expect((await client.shares.list("run/1", { limit: 5 })).items).toHaveLength(1);
    expect(fetch).toHaveBeenLastCalledWith(`${base}/shares?limit=5`, expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_RUN_SHARE_PROTOCOL, runId: "run/1", revoked: true }));
    expect((await client.shares.revoke("run/1")).revoked).toBe(true);
    expect(fetch).toHaveBeenLastCalledWith(`${base}/share`, expect.objectContaining({ method: "DELETE" }));
  });
});
