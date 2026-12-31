// A run's input that nests too deep is refused as the run is asked for, over the real routes, runner and SQLite dev store: it used to
// be started, and nobody could open the run afterwards.
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { startW5, type W5Server, w5Project } from "../../e2e/run-protocol-project.js";

const servers: W5Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});
const nested = (levels: number) => `${"[".repeat(levels)}"bottom"${"]".repeat(levels)}`;

describe("an input that nests very deep", { timeout: 60_000 }, () => {
  it.each(["/studio/v1/runs", "/studio/v1/runs/batch", "a chat"])(
    "is refused with one sentence, and starts nothing (%s)",
    async (way) => {
      const w5 = await startW5({ project: w5Project(tmpdir()).project });
      servers.push(w5);
      const path =
        way === "a chat"
          ? `/studio/v1/threads/${(await w5.client.createThread({ entryId: "talk" })).id}/runs`
          : way;
      const run = `{"entry":"talk","input":{"deep":${nested(4_000)}}}`;
      const answer = await fetch(w5.server.url + path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${w5.server.token}`,
          "content-type": "application/json",
          prefer: "respond-async",
        },
        body: way === "/studio/v1/runs/batch" ? `{"runs":[${run}]}` : run,
      });
      expect(answer.status).toBe(400);
      expect(((await answer.json()) as { error: { message: string } }).error.message).toContain(
        "nesting depth exceeds maximum of 1000",
      );
      expect((await w5.client.listRuns()).runs).toEqual([]);
    },
  );

  it("is run and opened again below the limit", async () => {
    const w5 = await startW5({ project: w5Project(tmpdir()).project });
    servers.push(w5);
    const run = await w5.client.run({ entry: "talk", input: { deep: JSON.parse(nested(900)) } });
    const read = await w5.client.getRun(run.id);
    expect(read.status).toBe("succeeded");
    expect(JSON.stringify(read.steps[0])).toContain("bottom");
  });
});
