import { describe, expect, it } from "vitest";
import { connect } from "./index.js";

const BASE = "https://agent.example/team";
const page = {
  runs: ["r7", "r6"].map(id => ({ id, workflowId: "echo", status: "failed", threadId: "t/1", entryId: "echo",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", lastCheckpointId: null })),
  total: 23, nextOffset: 9
};

function setup(answer: unknown = page) {
  const calls: URL[] = [];
  const client = connect(BASE, { token: "fixture-only", fetch: async url => {
    calls.push(new URL(url));
    return new Response(JSON.stringify(answer));
  } });
  return { client, calls };
}

describe("runs.list server paging", () => {
  for (const [scope, path] of [[{}, "/studio/v1/runs"], [{ threadId: "t/1" }, "/studio/v1/threads/t%2F1/runs"]] as const) {
    it(`requests and returns the server page from ${path}`, async () => {
      const { client, calls } = setup();
      const result = await client.runs.list({ ...scope, status: "failed", limit: 2, offset: 7 });
      expect(calls).toHaveLength(1);
      const [url] = calls;
      expect(url!.pathname).toBe(`/team${path}`);
      expect.soft([...url!.searchParams].sort()).toEqual([["limit", "2"], ["offset", "7"], ["status", "failed"]]);
      expect(result).toEqual(page);
    });

    it(`omits query parameters for the full list from ${path}`, async () => {
      const full = { runs: page.runs, total: 2, nextOffset: null };
      const { client, calls } = setup(full);
      expect(await client.runs.list(scope)).toEqual(full);
      expect(calls.map(String)).toEqual([BASE + path]);
    });
  }

  it("sends a default limit of ten and offset of zero for a status filter", async () => {
    const { client, calls } = setup();
    await client.runs.list({ status: "failed" });
    expect(calls.map(url => Object.fromEntries(url.searchParams))).toEqual([{ status: "failed", limit: "10", offset: "0" }]);
  });

  it("refuses multiple statuses before making a request", async () => {
    const { client, calls } = setup();
    await expect(client.runs.list({ status: "failed,paused" as "failed" })).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(0);
  });
});
