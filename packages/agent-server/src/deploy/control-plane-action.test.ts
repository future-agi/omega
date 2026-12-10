import { describe, expect, it, vi } from "vitest";
import type { ProjectBundle } from "./bundle.js";
import { ControlPlaneError, deployToControlPlane } from "./control-plane.js";

const BASE = "https://control.example/omega";
const VIEW = { id: "dep-123", name: "sample", revision: 2, status: "building", url: null, studioUrl: null, message: null };
const BUNDLE: ProjectBundle = {
  root: "/fixed-fake-project", files: [], excluded: [], archive: Buffer.from("fixed-fake-bundle"),
  sha256: "a".repeat(64), contentSha256: "b".repeat(64)
};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("CLI20 control-plane refusal belongs to the attempted action", () => {
  it.each([401, 403, 503])("a status poll after acceptance is not a refused deploy (%s)", async (status) => {
    const statuses: string[] = [];
    const fetch = vi.fn(async (_url: string, init: RequestInit) => init.method === "POST"
      ? response(VIEW, 202) : response({ error: { message: "fixture-status-refusal" } }, status));
    let caught: unknown;
    try {
      await deployToControlPlane({ baseUrl: BASE, token: "fixed-fake-control-bearer", name: "sample", bundle: BUNDLE,
        pollMs: 0, fetch, onStatus: (view) => { statuses.push(view.status); } });
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ControlPlaneError);
    expect((caught as ControlPlaneError).status).toBe(status);
    expect((caught as Error).message).toMatch(/status/i);
    expect((caught as Error).message).not.toContain("refused the deploy");
    expect((caught as Error).message).toContain(`(${status})`);
    if (status === 401 || status === 403) expect((caught as Error).message).toContain("--token-file");
    expect(statuses).toEqual(["building"]);
    expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
      [`${BASE}/workspace/deployments`, "POST"], [`${BASE}/workspace/deployments/dep-123`, "GET"]
    ]);
  });

  it("still calls an actual create refusal a refused deploy and never polls", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => response({ error: { message: "fixture-create-refusal" } }, 403));
    await expect(deployToControlPlane({ baseUrl: BASE, token: "fixed-fake-control-bearer", name: "sample", bundle: BUNDLE, fetch }))
      .rejects.toThrow(/refused the deploy \(403\)/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1].method).toBe("POST");
  });

  it("keeps the successful create-and-poll sequence unchanged", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => response({ ...VIEW, status: init.method === "POST" ? "building" : "live" }));
    await expect(deployToControlPlane({ baseUrl: BASE, token: "fixed-fake-control-bearer", name: "sample", bundle: BUNDLE, pollMs: 0, fetch }))
      .resolves.toMatchObject({ id: VIEW.id, status: "live", revision: 2 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
