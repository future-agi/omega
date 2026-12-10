import { expect, it } from "vitest";
import type { StudioThread, StudioThreadStatus } from "@omega/studio-protocol";
import { queryThreads } from "./thread-views.js";

const thread = (id: string, status: StudioThreadStatus): StudioThread => ({
  id, entryId: "e", name: id, metadata: {}, model: null, status, runs: [], runCount: 0, lastRunId: null, lastRunStatus: null,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
}) as StudioThread;
const ALL = [thread("a", "idle"), thread("b", "interrupted"), thread("c", "paused"), thread("d", "waiting"), thread("e", "error")];
const page = { sort: "name" as const, order: "asc" as const, limit: 50, offset: 0 };

it("a statuses filter lists the threads in any of them, with the total", () => {
  const found = queryThreads(ALL, { statuses: ["interrupted", "paused", "waiting"], ...page });
  expect(found.page.map((item) => item.id)).toEqual(["b", "c", "d"]);
  expect(found.total).toBe(3);
});

it("a single status keeps its meaning: only that status, so interrupted does not match paused", () => {
  expect(queryThreads(ALL, { status: "interrupted", ...page }).page.map((item) => item.id)).toEqual(["b"]);
});
