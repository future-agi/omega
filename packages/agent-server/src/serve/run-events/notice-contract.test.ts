// The run notice against the run events contract's own files (vendored byte for byte in ./contract): the copies
// match their canonical sums, the stand-in route check answers every contract fixture as the fixture says, the
// notice builder reproduces the contract's two byte-exact examples, every notice the builder makes for a final
// status passes, and the run request accepts exactly the webhook values the notice can carry.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildStudioRunNotice, parseStudioRunWebhook, serializeStudioRunNotice, studioRunNoticeId, StudioProtocolError,
  type StudioRunNoticeFacts, type StudioRunNoticeStatus
} from "@omega/studio-protocol";
import { checkNoticeBytes, contractFile, contractFixtures, contractSums, NOTICE_SCHEMA_PATH } from "./notice-contract.fixture.js";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytesOf = (text: string) => new TextEncoder().encode(text);

describe("the vendored run events contract", () => {
  it("holds the schema, the fixture manifest and every fixture, each with its canonical sha256", () => {
    const sums = contractSums();
    expect(sums.has(NOTICE_SCHEMA_PATH)).toBe(true);
    expect(sums.has("b8/fixtures.json")).toBe(true);
    for (const fixture of contractFixtures()) expect(sums.has(fixture.file), fixture.file).toBe(true);
    for (const [file, sum] of sums) expect(sha256(contractFile(file)), file).toBe(sum);
  });

  it("the stand-in route check answers every contract fixture as the contract says", () => {
    const fixtures = contractFixtures();
    expect(fixtures.length).toBeGreaterThanOrEqual(30);
    for (const fixture of fixtures) {
      const answer = checkNoticeBytes(contractFile(fixture.file));
      expect(answer.status, fixture.file).toBe(fixture.expect.status);
      if (fixture.kind === "invalid") {
        expect(answer.step, fixture.file).toBe(fixture.step);
        if ("code" in answer) expect(answer.code, fixture.file).toBe(fixture.expect.code);
        if (fixture.expect.field !== undefined && "field" in answer) expect(answer.field, fixture.file).toBe(fixture.expect.field);
      }
    }
  });
});

// The contract's two byte-exact examples predate the run's `preset` (id and version, null without one). The schema
// allows unknown fields, so a notice stays valid; the examples are the builder's bytes with `"preset":null` added after
// `assistant_id`, and nothing else differs.
const withPresetNull = (example: string): string => example.replace('"assistant_id":null,', '"assistant_id":null,"preset":null,');

describe("the notice builder against the contract", () => {
  it("reproduces the contract's completed-run example byte for byte", () => {
    const expected = contractFile("b8/valid/run-completed-api-whep.json");
    const notice = buildStudioRunNotice({
      noticeId: "01a16320-0f9a-7a3b-9c55-2f1e8a0b6d13", runId: "run_01M5HHZX3JB8F0RFCVFWQ4MV41", threadId: "th_01M5HHXJ6C3W72TF2BB9MQH1WP",
      workflowId: "support-agent", revision: 4, environment: "production", status: "succeeded", attempt: 1, trigger: { kind: "api", cronId: null },
      createdAt: "2026-10-22T10:20:01.010Z", startedAt: "2026-10-22T10:20:01.120Z", endedAt: "2026-10-22T10:20:07.950Z", supersteps: 9,
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736", webhook: "whep_01M5FFQV9R5CY4TQKFE20S58XM", webhookContext: { ticket: "48213", queue: "refunds" },
      usage: { input_tokens: 1834, output_tokens: 402, total_tokens: 2236, model_calls: 3 }
    });
    expect(serializeStudioRunNotice(notice)).toBe(withPresetNull(expected.toString("utf8")));
    expect(serializeStudioRunNotice(notice).replace('"preset":null,', "")).toBe(expected.toString("utf8"));
    expect(sha256(bytesOf(serializeStudioRunNotice(notice).replace('"preset":null,', "")))).toBe("040256445075186f045ed16266ef7cc2b4a3678ce8b2be6892060dfd4be0f0f1");
  });

  it("reproduces the contract's run-cancelled-while-queued example byte for byte", () => {
    const expected = contractFile("b8/valid/run-cancelled-queued-cron.json");
    const notice = buildStudioRunNotice({
      noticeId: "01a16324-f999-70b2-bd4e-5f60718293a4", runId: "run_01M5HJ90KCDSEMRESA344FFSPN", threadId: null, workflowId: "nightly-digest",
      revision: 4, environment: "production", status: "cancelled", attempt: 1, trigger: { kind: "cron", cronId: "cron_nightly-digest" },
      createdAt: "2026-10-22T10:24:59.500Z", startedAt: null, endedAt: "2026-10-22T10:25:30.004Z", supersteps: 0, traceId: null,
      webhook: null, webhookContext: null
    });
    expect(serializeStudioRunNotice(notice)).toBe(withPresetNull(expected.toString("utf8")));
  });

  it("every notice it makes for a final status passes the route, with the longest webhook and the largest context", () => {
    const longestUrl = `https://hooks.example.com/${"a".repeat(2048 - "https://hooks.example.com/".length)}`;
    const largestContext = Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`k${index}`, "é".repeat(118)]));
    expect(bytesOf(JSON.stringify(largestContext)).length).toBeLessThanOrEqual(1024);
    const statuses: StudioRunNoticeStatus[] = ["succeeded", "failed", "cancelled", "interrupted"];
    for (const status of statuses) {
      for (const interruptCode of ["interrupted", "shutdown"] as const) {
        for (const webhook of [null, "whep_01M5FFQV9R5CY4TQKFE20S58XM", longestUrl]) {
          const facts: StudioRunNoticeFacts = {
            noticeId: studioRunNoticeId(), runId: `workflow_run_${"a".repeat(100)}`, threadId: "thread_0f0e2a", workflowId: "w".repeat(200),
            revision: 12, environment: "preview", status, attempt: 3, trigger: { kind: "api", cronId: null }, interruptCode,
            createdAt: "2026-10-22T10:20:01.010Z", startedAt: "2026-10-22T10:20:01.120Z", endedAt: "2026-10-22T10:20:07.950Z", supersteps: 4,
            traceId: "trace_not_hex", webhook, webhookContext: webhook === null ? null : largestContext
          };
          const bytes = bytesOf(serializeStudioRunNotice(buildStudioRunNotice(facts)));
          expect(bytes.length).toBeLessThanOrEqual(16 * 1024);
          expect(checkNoticeBytes(bytes), `${status} ${interruptCode} ${String(webhook).slice(0, 30)}`).toEqual({ status: 202, step: "accepted" });
        }
      }
    }
  });
});

describe("the run request accepts exactly the webhook values a notice can carry", () => {
  const accepted = (body: Record<string, unknown>) => {
    try { parseStudioRunWebhook(body); return true; } catch (error) {
      if (error instanceof StudioProtocolError && error.code === "invalid_run") return false;
      throw error;
    }
  };

  it("accepts the webhook and context of every valid contract fixture", () => {
    for (const fixture of contractFixtures().filter((item) => item.kind === "valid")) {
      const run = (JSON.parse(contractFile(fixture.file).toString("utf8")) as { run: { webhook: unknown; webhook_context: unknown } }).run;
      expect(accepted({ webhook: run.webhook, webhookContext: run.webhook_context }), fixture.file).toBe(true);
    }
  });

  it("refuses the webhook or context of every fixture the route refuses for those fields", () => {
    const fields = new Set(["run.webhook", "run.webhook_context"]);
    const refused = contractFixtures().filter((item) => item.kind === "invalid" && fields.has(item.expect.field ?? ""));
    expect(refused.length).toBeGreaterThanOrEqual(6);
    for (const fixture of refused) {
      const run = (JSON.parse(contractFile(fixture.file).toString("utf8")) as { run: { webhook: unknown; webhook_context: unknown } }).run;
      expect(accepted({ webhook: run.webhook, webhookContext: run.webhook_context }), fixture.file).toBe(false);
    }
  });
});
