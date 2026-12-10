import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";

test("project middleware wraps exact routes, Fetch mounts and admitted Studio requests", async () => {
  assert.ok(
    existsSync(new URL("./add-custom-routes.ts", import.meta.url)),
    "the runnable custom routes example must exist"
  );
  const { main } = await import("./add-custom-routes.ts");
  const { result, requests } = await withReplay({ exchanges: [] }, () => main());

  assert.deepEqual(result.route, {
    status: 200, body: { status: "ok", path: "/custom/status" }
  });
  assert.deepEqual(result.mount, {
    status: 201,
    body: { path: "/apps/echo/items", query: "?q=hello%20world&tag=a%2Fb" }
  });
  assert.equal(result.studio.status, 200);
  assert.deepEqual(result.studio.body.runs, [], "next() dispatches the real Studio handler");
  assert.equal(result.notFound.status, 404);
  assert.ok(result.notFound.body.error, "the admitted request reaches Studio's missing-run reply");
  assert.deepEqual(result.refused, { status: 406, body: { error: "accept_json_required" } }, "requireJson answers without calling next()");
  // A routes-only project has no runnable entry, so health reports it unavailable; it is never wrapped.
  // `stopped` is null while the deployment runs ({ at, reason? } only after POST /deployment/stop).
  assert.deepEqual(result.health, {
    status: 503,
    body: {
      status: "unavailable",
      worker: "ready",
      deployment: null,
      ok: false,
      reason: "no_agents",
      agents: 0,
      hint: "Run omega init <dir> to add an agent",
      stopped: null
    }
  });
  assert.deepEqual(result.events, [
    { path: "/custom/status", phase: "before" },
    { path: "/custom/status", phase: "after", status: 200 },
    { path: "/apps/echo/items", phase: "before" },
    { path: "/apps/echo/items", phase: "after", status: 201 },
    { path: "/studio/v1/runs", phase: "before" },
    { path: "/studio/v1/runs", phase: "after", status: 200 },
    { path: "/studio/v1/runs/missing", phase: "before" },
    { path: "/studio/v1/runs/missing", phase: "after", status: 404 },
    { path: "/custom/status", phase: "before" },
    { path: "/custom/status", phase: "after", status: 406 }
  ], "each handler is wrapped once, next() exposes its real status, and health stays unwrapped");
  assert.equal(requests.length, 0, "this example never calls a model");
});
