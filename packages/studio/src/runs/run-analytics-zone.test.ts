import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";

let w5: W5Server | undefined;
beforeAll(async () => { w5 = await startW5(); }, 40_000);
afterAll(async () => { await w5?.close(); });

const since = "2026-03-07T05:00:00.000Z", until = "2026-03-10T04:00:00.000Z";
const window = { since, until, bucket: "day", by: null } as const;
function get(zone?: string) {
  const { server } = w5!;
  const search = new URLSearchParams({ since, until, bucket: window.bucket, ...(zone === undefined ? {} : { zone }) });
  return fetch(`${server.url}/studio/v1/runs/analytics?${search}`, { headers: { authorization: `Bearer ${server.token}` } });
}

const boundaries = (buckets: readonly { start: string; end: string }[]) => buckets.map(({ start, end }) => [start, end]);

describe("GET /studio/v1/runs/analytics zone", () => {
  it("serves local-midnight buckets across the spring clock change", async () => {
    const zone = "America/New_York";
    const response = await get(zone);
    expect(response.status).toBe(200);
    const answer = await response.json();
    expect(answer.window).toEqual({ ...window, zone });
    expect(boundaries(answer.buckets)).toEqual([
      [since, "2026-03-08T05:00:00.000Z"],
      ["2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"],
      ["2026-03-09T04:00:00.000Z", until]
    ]);
  });

  it("refuses an unknown IANA name with a zone field error", async () => {
    const response = await get("Nowhere/Land");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request",
      message: "Expected an IANA time zone name, such as Europe/Paris.", details: { field: "zone" } } });
  });

  it("keeps the unzoned wire response UTC-aligned without a zone field", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    const wire = await response.text(), answer = JSON.parse(wire);
    expect(wire).not.toContain('"zone"');
    expect(answer.window).toEqual(window);
    expect(boundaries(answer.buckets)).toEqual([
      ["2026-03-07T00:00:00.000Z", "2026-03-08T00:00:00.000Z"],
      ["2026-03-08T00:00:00.000Z", "2026-03-09T00:00:00.000Z"],
      ["2026-03-09T00:00:00.000Z", "2026-03-10T00:00:00.000Z"],
      ["2026-03-10T00:00:00.000Z", "2026-03-11T00:00:00.000Z"]
    ]);
  });
});
