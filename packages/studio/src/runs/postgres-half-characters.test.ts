import { describe, expect, it } from "vitest";
import type { Transact } from "./postgres-connection.js";
import { catchUpRunEvents, completeUnsavedRunEvents } from "./postgres-run-events.js";
import { insertQueuedRun, type QueuedRunRow } from "./postgres-run-index.js";
import { insertNotice, PostgresStudioRunNoticeStore } from "./postgres-run-notices.js";
import { textEnd, textStart, wellFormedJson } from "../whole-text.js";

const text = "cut \ud83d here, the letters \\ud83d, whole \u{1F642}";
const inJson = JSON.stringify("cut \ufffd here, the letters \\ud83d, whole \u{1F642}").slice(1, -1);

describe("text with half an emoji in a Studio run", () => {
  it("is cut between whole characters", () => {
    expect(textStart("a\u{1F642}b", 2)).toBe("a");
    expect(textEnd("a\u{1F642}b", 2)).toBe("b");
    expect(wellFormedJson({ text })).toBe(`{"text":"${inJson}"}`);
  });

  it("is stored so that PostgreSQL can read the row as JSON", async () => {
    const written: unknown[] = [];
    // The queries that read a run's events and input as JSON fail for every run when one row holds a lone half.
    const sql: Transact = async (_statement, values = []) => {
      written.push(...values);
      return { rows: [], rowCount: 0 };
    };
    await insertQueuedRun(sql, {
      id: "run",
      workflowId: "w",
      createdAt: "2026-01-01T00:00:00.000Z",
      workflow: { id: "w", name: text, nodes: [], edges: [] },
      input: { input: text },
    } as unknown as QueuedRunRow);
    await catchUpRunEvents(sql, "run", [{ type: "log", text }]);
    await completeUnsavedRunEvents(sql, "run", [{ seq: 1, event: { type: "log", text } }] as never);
    const json = written.filter(
      (value): value is string => typeof value === "string" && value.includes(inJson),
    );
    expect(json).toHaveLength(4);
    expect(
      written.filter(
        (value) => typeof value === "string" && /(?<!\\)(?:\\\\)*\\ud[89a-f]/.test(value),
      ),
    ).toEqual([]);
  });

  it("is stored in a run's notices so that PostgreSQL can read them as JSON", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const checkpoint = { id: "c1", superstep: 1, state: { log: text } };
    const run = {
      workflow_id: "w",
      status: "waiting",
      attempt: 1,
      created_at: at,
      started_at: at,
      steps_json: "[]",
      checkpoints_json: JSON.stringify([checkpoint]),
      webhook: "https://example.com/hook",
    };
    const written: unknown[] = [];
    const sql: Transact = async (statement, values = []) => {
      if (statement.startsWith("INSERT")) written.push(...values);
      return { rows: statement.includes("FROM studio_runs") ? [run] : [], rowCount: 0 };
    };
    const notices = new PostgresStudioRunNoticeStore(undefined as never, undefined, {
      environment: "preview",
      revision: 1,
      directOrigins: ["https://example.com"],
    });
    await notices.queueFor(sql, "run", at);
    const body = JSON.stringify({ note: text });
    const notice = { noticeId: "n", attempt: 1, kind: "end", environment: "preview", body, at };
    await insertNotice(sql, "run", notice as never);
    const json = written.filter(
      (value): value is string => typeof value === "string" && value.startsWith("{"),
    );
    expect(json).toHaveLength(2);
    for (const value of json) expect(value).toContain(inJson);
  });
});
