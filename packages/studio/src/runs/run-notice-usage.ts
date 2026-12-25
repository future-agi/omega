// What a run used, for its notice: one concern, one count for both run stores (run-index.ts and postgres-run-notices.ts
// queueFor). It is counted from the model calls the run's own log holds and from the logs of the agents it asked, which
// send no notice of their own. It covers every attempt of the run until this notice, so a later notice of the same run
// takes the place of an earlier number. Only counts leave here, never a model's name or a text.
//
// It is read inside the write that ends the attempt, and must never stop that write. On Postgres the events are read as
// text, a page at a time, and parsed in this process, because its JSON functions refuse some texts a prompt may hold and
// that would undo the whole transaction. SQLite takes them, and a read that fails there undoes nothing; there its JSON
// function does the work, about five times as fast, because the server does nothing else while SQLite reads. What cannot
// be read, or sent as a whole number, is "not known" (null).

import { STUDIO_MODEL_CALL_EVENT_KIND, type StudioRunNoticeUsage } from "@omega/studio-protocol";
import { ownField } from "../own-fields.js";
import type { SqliteConnection } from "../store/sqlite.js";
import type { Transact } from "./postgres-connection.js";

/** Events read from Postgres at a time: one can hold a whole prompt. */
const PAGE = 50;
/** How a stored event names its kind: JSON.stringify wrote it, and no text inside the event can hold this unescaped. */
const KIND_TEXT = `"kind":"${STUDIO_MODEL_CALL_EVENT_KIND}"`;

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
const field = (value: unknown, key: string): unknown =>
  isObject(value) ? ownField(value, key) : undefined;
const whole = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** Counts a run's recorded model calls. */
export class StudioNoticeUsage {
  private readonly sum = { input: 0, output: 0, total: 0, calls: 0 };
  private reported = 0;
  private readable = true;
  private readonly copiedAt: number;

  /** `copiedAt`: when a copy of a thread made this run (its lineage row); the events before it are the original's, which reported them. */
  constructor(
    private readonly started: boolean,
    copiedAt?: unknown,
  ) {
    this.copiedAt = typeof copiedAt === "string" ? Date.parse(copiedAt) : Number.NaN;
  }

  /** One stored event, as text. */
  addEvent(eventJson: unknown): void {
    let event: unknown;
    try {
      event = JSON.parse(String(eventJson));
    } catch {
      this.readable = false;
      return;
    }
    const call = field(field(event, "metadata"), "modelCall");
    this.add(
      field(event, "kind"),
      field(event, "timestamp"),
      field(call, "callId"),
      field(call, "usage"),
    );
  }

  add(kind: unknown, timestamp: unknown, callId: unknown, usage: unknown): void {
    if (kind !== STUDIO_MODEL_CALL_EVENT_KIND || typeof callId !== "string") return;
    if (Date.parse(String(timestamp)) < this.copiedAt) return;
    this.sum.calls += 1;
    const [input, output, reasoning, total] = [
      "inputTokens",
      "outputTokens",
      "reasoningTokens",
      "totalTokens",
    ].map((key) => whole(field(usage, key)));
    if (
      input === undefined &&
      output === undefined &&
      reasoning === undefined &&
      total === undefined
    )
      return;
    this.reported += 1;
    // The notice has no field for thinking, which is generated and billed as output, so its parts explain its total.
    const generated = (output ?? 0) + (reasoning ?? 0);
    this.sum.input += input ?? 0;
    this.sum.output += generated;
    this.sum.total += total ?? (input ?? 0) + generated;
  }

  /**
   * The run's counts until now. Null when they are not known: no recorded call reported tokens, or none was recorded (a
   * Python app's calls and those of an app's own code are not). A run that never started used nothing.
   */
  value(): StudioRunNoticeUsage | null {
    const { input, output, total, calls } = this.sum;
    if (!this.readable || (this.reported === 0 && (this.started || calls > 0))) return null;
    return [input, output, total].every(Number.isSafeInteger)
      ? { input_tokens: input, output_tokens: output, total_tokens: total, model_calls: calls }
      : null;
  }
}

/** The run's counts in the SQLite store, read on the caller's transaction. */
export function sqliteNoticeUsage(
  db: SqliteConnection,
  runId: string,
  started: boolean,
): StudioRunNoticeUsage | null {
  try {
    // The lineage table is made at its first use (lineage/lineage-store.ts).
    const lineage =
      db
        .prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'studio_run_lineage'",
        )
        .get() === undefined
        ? undefined
        : db.prepare("SELECT created_at FROM studio_run_lineage WHERE run_id = ?").get(runId);
    const usage = new StudioNoticeUsage(started, lineage?.created_at);
    const read = (text: string, id: string): void => {
      const rows = db
        .prepare(
          `SELECT json_extract(event_json, '$.kind', '$.timestamp', '$.metadata.modelCall.callId', '$.metadata.modelCall.usage') AS call FROM ${text}`,
        )
        .all(id);
      for (const row of rows)
        usage.add(...(JSON.parse(String(row.call)) as [unknown, unknown, unknown, unknown]));
    };
    read(`studio_run_events WHERE run_id = ? AND kind = '${STUDIO_MODEL_CALL_EVENT_KIND}'`, runId);
    for (const asked of db
      .prepare("SELECT id FROM studio_asked_runs WHERE parent_id = ?")
      .all(runId)) {
      read(
        `studio_asked_run_events WHERE run_id = ? AND instr(event_json, '${KIND_TEXT}') > 0`,
        String(asked.id),
      );
    }
    return usage.value();
  } catch {
    return null;
  } // A read that fails leaves the count unknown, never the run without its end.
}

/** The run's counts in the Postgres store, read on the caller's transaction: the same count as sqliteNoticeUsage. */
export async function postgresNoticeUsage(
  sql: Transact,
  runId: string,
  started: boolean,
): Promise<StudioRunNoticeUsage | null> {
  const lineage = (
    await sql("SELECT created_at FROM studio_run_lineage WHERE run_id = $1", [runId])
  ).rows[0];
  const usage = new StudioNoticeUsage(started, lineage?.created_at);
  const read = async (text: string, id: string): Promise<void> => {
    for (let after = 0, more = true; more; ) {
      const { rows } = await sql(
        `SELECT seq, event_json FROM ${text} AND seq > $2 ORDER BY seq LIMIT ${String(PAGE)}`,
        [id, after],
      );
      for (const row of rows) {
        usage.addEvent(row.event_json);
        after = Number(row.seq);
      }
      more = rows.length === PAGE;
    }
  };
  await read(
    `studio_run_events WHERE run_id = $1 AND kind = '${STUDIO_MODEL_CALL_EVENT_KIND}'`,
    runId,
  );
  for (const asked of (await sql("SELECT id FROM studio_asked_runs WHERE parent_id = $1", [runId]))
    .rows) {
    await read(
      `studio_asked_run_events WHERE run_id = $1 AND strpos(event_json, '${KIND_TEXT}') > 0`,
      String(asked.id),
    );
  }
  return usage.value();
}
