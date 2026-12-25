import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentMessage } from "./agent-communication.js";
import { PostgresAgentMailboxStore } from "./agent-mailbox-postgres.js";
import { viewCommandOutput } from "./command-output-view.js";
import { windowFileContent } from "./file-read-window.js";
import { createPromotionDecision } from "./harness-os-contracts.js";
import { createAgentProcessKernel } from "./harness-os-process-kernel.js";
import { createSocietyScheduler } from "./harness-os-society-scheduler.js";
import { approvalActionSummary } from "./harness-os/managed/approval-action.js";
import {
  createWorkQueuePostgresEventStore,
  type WorkQueueEventStore,
  type WorkQueueLogEvent,
} from "./harness-os/process-queue/index.js";
import { createAgentProcessKernelPostgresSnapshotStore } from "./harness-os/runtime/durable-process-kernel.js";
import { createPromotionLedgerPostgresStore } from "./harness-os/runtime/promotion-ledger-postgres-store.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { createSocietyPostgresStore } from "./harness-os/runtime/society-postgres-store.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";
import { PostgresThreadStore } from "./postgres-thread-store.js";
import { PostgresWorkflowRunStore } from "./postgres-workflow-run-store.js";
import { PostgresWorkflowStore } from "./postgres-workflow-store.js";
import { wellFormedJson, wellFormedJsonText, wellFormedValue } from "./well-formed-json.js";

const text = "cut \ud83d here, the letters \\ud83d, whole \u{1F642}";
const repaired = "cut \ufffd here, the letters \\ud83d, whole \u{1F642}";
const HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** The escape JSON writes for a lone half, and not the letters of an escaped backslash before it. */
const HALF_ESCAPE = /(?<!\\)(?:\\\\)*\\ud[89a-f]/;

/** Refuses a JSON parameter with a lone half, as PostgreSQL does for `jsonb`, and keeps the others. */
function strictDatabase() {
  const stored: string[] = [];
  const keep = (params: readonly unknown[] = []): [] => {
    for (const param of params) {
      if (typeof param !== "string" || !/^[{"]/.test(param)) continue;
      if (HALF_ESCAPE.test(param)) throw new Error("invalid input syntax for type json");
      stored.push(param);
    }
    return [];
  };
  const client = { query: (_sql: string, params?: readonly unknown[]) => keep(params) };
  const pool = { query: async (_sql: string, params?: unknown[]) => ({ rows: keep(params) }) };
  return { client, pool, stored: () => stored.join("\n") };
}
const inJson = JSON.stringify(repaired).slice(1, -1);

describe("a lone half of an emoji", () => {
  it("is U+FFFD in JSON, and nothing else changes", () => {
    expect(JSON.parse(wellFormedJson({ [text]: [text, 1, null] }))).toEqual({
      [repaired]: [repaired, 1, null],
    });
    for (const whole of [
      "",
      "\u{1F642}\u{1F642}",
      "\\ud83d",
      '\\\\ud83d "\n\u0000',
      { a: ["\ufffd"] },
    ]) {
      expect(wellFormedJson(whole)).toBe(JSON.stringify(whole));
      expect(wellFormedValue(whole)).toBe(whole);
    }
    expect(JSON.parse(wellFormedJson("\ude42\\\ud83d"))).toBe("\ufffd\\\ufffd");
    expect(wellFormedJsonText("{}")).toBe("{}");
    expect(wellFormedValue({ text })).toEqual({ text: repaired });
    expect(wellFormedValue(undefined)).toBeUndefined();
  });

  it("is not left by the cut of a long command, wherever the cut falls", () => {
    for (const lead of ["", "x"]) {
      const command = lead + "\u{1F642}".repeat(220);
      const summary = approvalActionSummary({ command });
      expect(summary).not.toMatch(HALF);
      expect(JSON.stringify({ command }).startsWith(summary.slice(0, 319))).toBe(true);
      expect(summary).toMatch(/\.\.\.\[sha256:[0-9a-f]{64}\]$/);
    }
    expect(approvalActionSummary({ command: "a".repeat(500) })).toMatch(
      /^\{"command":"a{308}\.\.\.\[sha256:/,
    );
  });

  it("is not left at the edge of a page of a long line or of a long output, and nothing is skipped", () => {
    const line = "x" + "\u{1F642}".repeat(300);
    for (const maxChars of [2, 100, 101]) {
      let read = "";
      for (let charOffset: number | undefined = 0; charOffset !== undefined; ) {
        const page = windowFileContent(line, { maxChars, offset: 1, charOffset });
        expect(page.text).not.toMatch(HALF);
        read += page.text;
        charOffset = page.nextCharOffset;
      }
      expect(read).toBe(line);
    }
    const whole = windowFileContent(line, { maxChars: 100, path: "a.txt" });
    expect(whole.text).toHaveLength(99);
    expect(whole.notice).toContain("cut -c100-601");
    for (const budget of [400, 401]) {
      const view = viewCommandOutput(line.repeat(5), budget)!;
      expect(view.head).not.toMatch(HALF);
      expect(view.tail).not.toMatch(HALF);
    }
  });

  it("loses no record in a PostgreSQL store", async () => {
    const thread = strictDatabase();
    await new PostgresThreadStore({ client: thread.pool }).append("session", [
      { role: "user", content: text },
    ]);
    expect(thread.stored()).toContain(inJson);

    const runs = strictDatabase();
    await new PostgresWorkflowRunStore({ client: runs.pool }).save({
      workflow: { id: "w", name: "w", nodes: [], edges: [] },
      input: { input: text },
      run: { id: "r", workflowId: "w", status: "succeeded", checkpoints: [], output: text },
      streamEvents: [],
    } as never);
    expect(runs.stored().split(inJson)).toHaveLength(3);

    const values = strictDatabase();
    const store = new PostgresWorkflowStore({ client: values.pool });
    await store.put(["a"], "k", { note: text });
    await store.search(["a"], { filter: { note: text } });
    expect(values.stored().split(inJson)).toHaveLength(3);
    // Two names that differ only in a half would become one, so a name with a half stays refused.
    await expect(store.put(["a"], "k\ud83d", {})).rejects.toThrow(/surrogate/);
    await expect(store.put(["a\ud83d"], "k", {})).rejects.toThrow(/surrogate/);

    const queue = strictDatabase();
    createWorkQueuePostgresEventStore({ client: queue.client }).append({
      v: "omega-work-queue-event/v0",
      type: "enqueued",
      seq: 1,
      at: 1,
      itemId: "i",
      reason: text,
      item: {
        id: "i",
        kind: "k",
        idempotencyKey: "i",
        state: "queued",
        priority: "low",
        payload: { text },
      },
    } as unknown as WorkQueueLogEvent);
    expect(queue.stored()).toContain(inJson);

    const kernelDatabase = strictDatabase();
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "p", identity: { role: "worker", duty: text } });
    createAgentProcessKernelPostgresSnapshotStore({ client: kernelDatabase.client }).saveSnapshot(
      kernel.snapshotKernel(),
    );
    expect(kernelDatabase.stored()).toContain(inJson);

    const societyDatabase = strictDatabase();
    const society = createSocietyScheduler({ societyId: "s" });
    society.scaleUp(1, (index) => ({ process: { id: `m${index}` }, capacity: 1 }));
    society.assign({ id: "w", description: text }, { memberId: "m0" });
    const snapshot = society.snapshot();
    createSocietyPostgresStore({ client: societyDatabase.client }).persist(
      "s",
      snapshot.ledger,
      snapshot,
    );
    expect(societyDatabase.stored()).toContain(inJson);
  });

  it("does not break the hash chain of the promotion ledger, in a database and in a file", () => {
    const decision = createPromotionDecision({
      decision: "reject",
      subject: { kind: "tool", id: "t" },
      reason: text,
    });
    let row = "";
    const database = strictDatabase();
    const client = {
      query: (sql: string, params: readonly unknown[] = []) => {
        database.client.query(sql, params);
        if (/INSERT/.test(sql) && params.length > 0) row = String(params.at(-1));
        return /^\s*SELECT payload_json/.test(sql) && row !== "" ? [{ payload_json: row }] : [];
      },
    };
    createPromotionLedger(() => "2026-01-01T00:00:00.000Z", {
      entryStore: createPromotionLedgerPostgresStore({ client }),
    }).record(decision);
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-half-"));
    try {
      const filePath = path.join(dir, "ledger.jsonl");
      createPromotionLedger(() => "2026-01-01T00:00:00.000Z", { filePath }).record(decision);
      expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual(JSON.parse(row));
      for (const reopened of [
        createPromotionLedger(() => "2026-01-02T00:00:00.000Z", {
          entryStore: createPromotionLedgerPostgresStore({ client }),
        }),
        createPromotionLedger(() => "2026-01-02T00:00:00.000Z", { filePath }),
      ]) {
        expect(reopened.list()[0]?.decision.reason).toBe(repaired);
        expect(reopened.verifyChain()).toMatchObject({ valid: true, checkedEntries: 1 });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not turn a resend of settled mail into other mail", async () => {
    // What a database gives back: the text with U+FFFD.
    const log: WorkQueueLogEvent[] = [];
    const eventStore: WorkQueueEventStore = {
      load: () => log,
      loadAfter: (seq) => log.filter((event) => event.seq > seq),
      append: (event) => void log.push(JSON.parse(wellFormedJson(event)) as WorkQueueLogEvent),
      replace: (events) =>
        void log.splice(
          0,
          log.length,
          ...events.map((event) => JSON.parse(wellFormedJson(event)) as WorkQueueLogEvent),
        ),
    };
    const worker = { id: "worker", kind: "subagent" as const },
      sender = { id: "sender", kind: "agent" as const };
    const send = (store: PostgresAgentMailboxStore, id: string) =>
      store.appendDelivery({
        id,
        sessionId: "s",
        message: createAgentMessage({ from: sender, to: worker, intent: "request", content: text }),
      });
    const first = new PostgresAgentMailboxStore({ eventStore, retainedDeliveries: 0 });
    await first.saveSession({
      id: "s",
      objective: "work",
      participants: [
        { endpoint: sender, role: "main" },
        { endpoint: worker, role: "worker" },
      ],
    });
    await send(first, "half");
    const second = new PostgresAgentMailboxStore({ eventStore, retainedDeliveries: 0 });
    await second.acknowledgeDelivery("half", { status: "handled", by: worker });
    for (let index = 0; (await second.getDelivery("half")) !== undefined; index += 1) {
      await send(second, `next-${index}`);
      await second.acknowledgeDelivery(`next-${index}`, { status: "handled", by: worker });
    }
    expect(await send(second, "half")).toMatchObject({ status: "acknowledged" });
  });

  it("does not reach a model or an embedding service", async () => {
    const bodies: string[] = [];
    const provider = new ChatCompletionsCompatibleProvider({
      id: "p",
      model: "m",
      baseUrl: "https://example.test/v1",
      apiKey: "test-key",
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return Response.json({
          id: "1",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
        });
      },
    });
    await provider.generate({
      messages: [
        { role: "user", content: text },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "c", name: "t", arguments: { command: text } }],
        },
        { role: "tool", toolCallId: "c", content: text },
      ],
      tools: [],
    } as never);
    const embedder = createOpenAIEmbedder({
      apiKey: "test-key",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        bodies.push(String(init?.body));
        return Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
      }) as typeof fetch,
    });
    await embedder.embed(text);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).not.toMatch(HALF_ESCAPE);
      expect(body).toContain(inJson);
    }
    const sent = JSON.parse(bodies[0]!) as {
      messages: { tool_calls?: { function: { arguments: string } }[] }[];
    };
    expect(JSON.parse(sent.messages[1]!.tool_calls![0]!.function.arguments)).toEqual({
      command: repaired,
    });
  });
});
