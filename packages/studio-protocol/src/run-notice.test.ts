// The run notice (`omega-deploy-run-event/v1`): what a server that sends run events queues when an attempt of a run
// ends. These tests pin the builder's mapping (status to event and error), the field rules it enforces so the run
// events route never refuses a notice for a value the runtime produced, and the notice id (a UUIDv7). The vendored
// contract schema and fixtures check the same builder in packages/agent-server (serve/run-events).
import { describe, expect, it } from "vitest";
import {
  buildStudioRunNotice, isStudioRunNoticeStatus, serializeStudioRunNotice, studioRunNoticeId, STUDIO_RUN_NOTICE_PROTOCOL,
  type StudioRunNoticeFacts
} from "./index.js";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const facts = (extra: Partial<StudioRunNoticeFacts> = {}): StudioRunNoticeFacts => ({
  noticeId: "01a16320-0f9a-7a3b-9c55-2f1e8a0b6d13",
  runId: "workflow_run_1", threadId: "thread_1", workflowId: "support-agent", revision: 4, environment: "production",
  status: "succeeded", attempt: 1, trigger: { kind: "api", cronId: null },
  createdAt: "2026-10-22T10:20:01.010Z", startedAt: "2026-10-22T10:20:01.120Z", endedAt: "2026-10-22T10:20:07.950Z",
  supersteps: 9, traceId: "4bf92f3577b34da6a3ce929d0e0e4736", webhook: "whep_01M5FFQV9R5CY4TQKFE20S58XM",
  webhookContext: { ticket: "48213" },
  ...extra
});

describe("the run notice", () => {
  it("names its protocol and keeps the contract's key order", () => {
    const notice = buildStudioRunNotice(facts());
    expect(STUDIO_RUN_NOTICE_PROTOCOL).toBe("omega-deploy-run-event/v1");
    expect(Object.keys(notice)).toEqual(["protocol", "notice_id", "event", "run", "usage"]);
    expect(Object.keys(notice.run)).toEqual([
      "id", "thread_id", "assistant_id", "preset", "workflow_id", "revision", "environment", "status", "attempt", "trigger", "created_at",
      "started_at", "ended_at", "supersteps", "error", "trace_id", "webhook", "webhook_context"
    ]);
    expect(Object.keys(notice.run.trigger)).toEqual(["kind", "cron_id"]);
    expect(notice).toMatchObject({
      protocol: "omega-deploy-run-event/v1", notice_id: "01a16320-0f9a-7a3b-9c55-2f1e8a0b6d13", event: "run.completed", usage: null,
      run: {
        id: "workflow_run_1", thread_id: "thread_1", assistant_id: null, workflow_id: "support-agent", revision: 4, environment: "production",
        status: "succeeded", attempt: 1, trigger: { kind: "api", cron_id: null }, supersteps: 9, error: null,
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", webhook: "whep_01M5FFQV9R5CY4TQKFE20S58XM", webhook_context: { ticket: "48213" }
      }
    });
    expect(serializeStudioRunNotice(notice)).toBe(JSON.stringify(notice));
  });

  it("maps each final status to its event and error, and never carries an error message", () => {
    const of = (extra: Partial<StudioRunNoticeFacts>) => {
      const notice = buildStudioRunNotice(facts(extra));
      return { event: notice.event, status: notice.run.status, error: notice.run.error };
    };
    expect(of({ status: "succeeded" })).toEqual({ event: "run.completed", status: "succeeded", error: null });
    expect(of({ status: "failed" })).toEqual({ event: "run.failed", status: "failed", error: { type: "RunFailed", code: "internal" } });
    expect(of({ status: "cancelled" })).toEqual({ event: "run.failed", status: "cancelled", error: { type: "RunCancelled", code: "cancelled" } });
    expect(of({ status: "interrupted" })).toEqual({ event: "run.failed", status: "interrupted", error: { type: "RunInterrupted", code: "interrupted" } });
    expect(of({ status: "interrupted", interruptCode: "shutdown" }))
      .toEqual({ event: "run.failed", status: "interrupted", error: { type: "RunInterrupted", code: "shutdown" } });
  });

  it("knows the four final statuses and nothing else", () => {
    for (const status of ["succeeded", "failed", "cancelled", "interrupted"]) expect(isStudioRunNoticeStatus(status)).toBe(true);
    for (const status of ["running", "paused", "waiting", "queued", ""]) expect(isStudioRunNoticeStatus(status)).toBe(false);
  });

  it("sends a trace id only when it is 32 lowercase hex digits and not all zeros", () => {
    const traceOf = (traceId: string | null) => buildStudioRunNotice(facts({ traceId })).run.trace_id;
    expect(traceOf("4bf92f3577b34da6a3ce929d0e0e4736")).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    for (const traceId of [null, "", "0".repeat(32), "4BF92F3577B34DA6A3CE929D0E0E4736", "trace_4bf92f35-77b3-4da6-a3ce-929d0e0e4736", "abc"]) {
      expect(traceOf(traceId), String(traceId)).toBeNull();
    }
  });

  it("sends a thread id only when it is an id the contract accepts", () => {
    expect(buildStudioRunNotice(facts({ threadId: "thread_x" })).run.thread_id).toBe("thread_x");
    expect(buildStudioRunNotice(facts({ threadId: null })).run.thread_id).toBeNull();
    expect(buildStudioRunNotice(facts({ threadId: "has space" })).run.thread_id).toBeNull();
  });

  it("writes every time with milliseconds and Z, and keeps created <= started <= ended", () => {
    const notice = buildStudioRunNotice(facts({ createdAt: "2026-10-22T10:20:01Z", startedAt: "2026-10-22T10:20:01.5Z", endedAt: "2026-10-22T10:20:07.950Z" }));
    expect(notice.run.created_at).toBe("2026-10-22T10:20:01.000Z");
    expect(notice.run.started_at).toBe("2026-10-22T10:20:01.500Z");
    // A start the clock put before the creation, and an end before the start, are moved up to the earlier time.
    const skewed = buildStudioRunNotice(facts({
      createdAt: "2026-10-22T10:20:02.000Z", startedAt: "2026-10-22T10:20:01.000Z", endedAt: "2026-10-22T10:20:00.000Z"
    }));
    expect(skewed.run.started_at).toBe("2026-10-22T10:20:02.000Z");
    expect(skewed.run.ended_at).toBe("2026-10-22T10:20:02.000Z");
    const queued = buildStudioRunNotice(facts({ status: "cancelled", startedAt: null, supersteps: 0 }));
    expect(queued.run.started_at).toBeNull();
    expect(queued.run.ended_at >= queued.run.created_at).toBe(true);
  });

  it("never sends an attempt below 1 or a negative superstep count", () => {
    const notice = buildStudioRunNotice(facts({ attempt: 0, supersteps: -1 }));
    expect(notice.run.attempt).toBe(1);
    expect(notice.run.supersteps).toBe(0);
  });

  it("carries no identity of the organization, workspace, project or deployment, and no run input or metadata", () => {
    const text = serializeStudioRunNotice(buildStudioRunNotice(facts()));
    for (const key of ["deployment", "organization_id", "workspace_id", "project_id", "relay", "deployment_id", "input", "metadata", "message"]) {
      expect(text).not.toContain(`"${key}"`);
    }
  });
});

describe("the run notice names its preset", () => {
  it("a run with a preset carries { id, version } and assistant_id is the preset's id", () => {
    const { run } = buildStudioRunNotice(facts({ preset: { id: "preset_fast", version: 3 } }));
    expect(run.preset).toEqual({ id: "preset_fast", version: 3 });
    expect(run.assistant_id).toBe("preset_fast");
  });

  it("a run without one carries null for both, and preset sits right after assistant_id", () => {
    for (const none of [undefined, null]) {
      const { run } = buildStudioRunNotice(facts(none === undefined ? {} : { preset: none }));
      expect(run.preset).toBeNull();
      expect(run.assistant_id).toBeNull();
      expect(Object.keys(run).slice(2, 5)).toEqual(["assistant_id", "preset", "workflow_id"]);
    }
  });

  it("carries only id and version: never the preset's name, agents or any other metadata; a preset id the contract refuses is dropped", () => {
    const rich = { id: "preset_fast", version: 3, name: "Secret name", agents: { support: { model: "m" } }, metadata: { k: 1 } };
    const text = serializeStudioRunNotice(buildStudioRunNotice(facts({ preset: rich })));
    expect(text).not.toContain("Secret name");
    expect(text).not.toContain("agents");
    expect(JSON.parse(text).run.preset).toEqual({ id: "preset_fast", version: 3 });
    const refused = buildStudioRunNotice(facts({ preset: { id: "has space", version: 1 } })).run;
    expect(refused.preset).toBeNull();
    expect(refused.assistant_id).toBeNull();
  });
});

describe("a preset version the notice refuses", () => {
  it.each([0, -1, 1.5, 1e21, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY])("version %s gives preset null and assistant_id null", (version) => {
    const { run } = buildStudioRunNotice(facts({ preset: { id: "preset_fast", version } }));
    expect(run.preset).toBeNull();
    expect(run.assistant_id).toBeNull();
  });

  it("the largest safe integer is carried", () => {
    expect(buildStudioRunNotice(facts({ preset: { id: "p", version: Number.MAX_SAFE_INTEGER } })).run.preset).toEqual({ id: "p", version: Number.MAX_SAFE_INTEGER });
  });
});

describe("the notice id", () => {
  it("is a UUIDv7 whose first 48 bits are the time in milliseconds", () => {
    const at = Date.parse("2026-10-22T10:20:07.962Z");
    const id = studioRunNoticeId(at);
    expect(id).toMatch(UUID_V7);
    expect(Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toBe(at);
  });

  it("is new each time", () => {
    const ids = new Set(Array.from({ length: 200 }, () => studioRunNoticeId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(UUID_V7);
  });
});
