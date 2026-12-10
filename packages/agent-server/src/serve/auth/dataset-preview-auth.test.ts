// The row Keep as a test would keep (previewDatasetRow, GET /studio/v1/runs/{runId}/test-row) reads a run: its input and
// answer. Under omega serve it is a runs read, and like every run-scoped read it reaches an ownership policy with the run
// it names (resourceContext), never as an unsupported request a policy lets through.
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { decideServeRequest, serveActionOf, type ServeAuthRequest } from "./actions.js";
import { bindThreadResourceAuth } from "./thread-resources.js";

type Request = ServeAuthRequest & { resourceContext?: unknown };
const cleanups: Array<() => unknown> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const at = "2026-01-01T00:00:00.000Z";

it("previewDatasetRow is a runs read that reaches the policy with the run's owner", async () => {
  const store = await StudioDevStore.open({ location: ":memory:" });
  cleanups.push(() => store.close());
  store.threads.create({ id: "thread", name: "fixture", entryId: "greet", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  store.threads.link({ runId: "run", threadId: "thread", entryId: "greet", createdAt: at });
  expect(serveActionOf("previewDatasetRow")).toMatchObject({ resource: "runs", action: "read" });
  const seen: unknown[] = [];
  const auth = bindThreadResourceAuth({ "*": (request: Request) => { seen.push(request.resourceContext); return { allow: false, status: 404, reason: "not yours" }; } }, store)!;
  const request: Request = {
    ...serveActionOf("previewDatasetRow")!, operationId: "previewDatasetRow", method: "GET", pathname: "/studio/v1/runs/run/test-row",
    principal: { kind: "user", id: "bob" }
  };
  expect(await decideServeRequest(auth, request)).toMatchObject({ allow: false, status: 404 });
  expect(seen).toEqual([{ kind: "run", state: "linked", runId: "run", threadId: "thread", metadata: { owner: "alice" } }]);
});
