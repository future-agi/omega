// A run's events without the many (runs/event-read.ts): the log leaves them where they are, and the run's record is the same without
// them. On the SQLite store and, when OMEGA_TEST_POSTGRES_URL names a database, on the Postgres one.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import { deriveRunRecord } from "@omega/studio-protocol";
import { AT, owner, started } from "../../fixtures/run-store-contract-support.js";
import { StudioDevStore } from "../store/dev-store.js";
import { BULK_EVENT_KINDS, listWithoutBulk } from "./event-read.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const call = (kind: string, callId: string, more: JsonObject = {}): JsonObject => ({
  kind,
  timestamp: AT,
  metadata: { toolCall: { callId, ...more } },
});
const EVENTS: readonly JsonObject[] = [
  { kind: "workflow.started", timestamp: AT },
  ...Array.from(
    { length: 30 },
    (): JsonObject => ({
      kind: "workflow.model.stream",
      timestamp: AT,
      modelStream: { kind: "model.stream.delta", text: "word" },
    }),
  ),
  { kind: "studio.model.delta", timestamp: AT, metadata: { delta: "word" } },
  {
    kind: "studio.model.called",
    timestamp: AT,
    metadata: {
      modelCall: {
        model: "openai:gpt-6",
        costUsd: 0.25,
        usage: { inputTokens: 10, outputTokens: 30, totalTokens: 40 },
      },
    },
  },
  call("studio.tool.started", "c1"),
  call("studio.tool.finished", "c1", { ok: true }),
  call("studio.tool.started", "c2"),
  { kind: "studio.subagent", timestamp: AT, metadata: { phase: "refused" } },
  {
    kind: "workflow.checkpointed",
    timestamp: AT,
    checkpoint: { id: "c0", state: { steps: ["every step so far"] } },
  },
  { kind: "workflow.finished", timestamp: AT },
];

describe.each(
  (["SQLite", "Postgres"] as const).filter(
    (kind) => kind === "SQLite" || (url !== undefined && url !== ""),
  ),
)("a run's events on %s", (kind) => {
  it("are read without the streamed pieces and the checkpoints, and give the same record", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-event-read-")),
      schema = `omega_event_read_${process.pid}`;
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const external =
      kind === "Postgres" ? await openStudioRunStoreUrl(url!, { schema }) : undefined;
    try {
      const { index, events } = external?.store ?? store.runStore,
        by = owner("a1");
      await index.start(started("run", {}), by);
      for (const event of EVENTS) await events.append("run", by.attempt, event);
      const every = await events.list("run"),
        few = await listWithoutBulk(events, "run");
      expect(every).toHaveLength(EVENTS.length);
      expect(few).toEqual(
        every.filter(({ event }) => !(BULK_EVENT_KINDS as readonly unknown[]).includes(event.kind)),
      );
      expect(few.map(({ event }) => event.kind)).toEqual([
        "workflow.started",
        "studio.model.called",
        "studio.tool.started",
        "studio.tool.finished",
        "studio.tool.started",
        "studio.subagent",
        "workflow.finished",
      ]);
      expect(await events.list("run", 30)).toEqual(every.slice(30));
      const run = {
        id: "run",
        workflowId: "chat",
        status: "succeeded",
        startedAt: AT,
        endedAt: AT,
        updatedAt: AT,
        steps: [],
      };
      const record = deriveRunRecord(run as never, every);
      expect(record.steps).toMatchObject({ total: 3, finished: 1, failed: 2 });
      expect(deriveRunRecord(run as never, few)).toEqual(record);
    } finally {
      await external?.close();
      store.close();
      if (kind === "Postgres") await dropPostgresStudioRunStoreSchema(url!, schema);
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
