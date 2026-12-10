import { describe, expect, it } from "vitest";
import type { MemoryRecord, RunOutput } from "@omega/core";
import { renderRecallStrip, OMEGA_RECALL_STRIP_PROTOCOL } from "./chat-recall-strip.js";

// A fixed clock so the recency phrase is deterministic in every test.
const NOW = Date.parse("2026-06-13T12:00:00.000Z");
const plain = { color: false, now: NOW } as const;

/** Build a MemoryRecord with sane defaults; override only the fields a test cares about. */
function mem(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: overrides.id ?? "m-1",
    scope: overrides.scope ?? "session",
    content: overrides.content ?? "tests live in test/",
    tags: overrides.tags ?? [],
    importance: overrides.importance ?? 0.5,
    createdAt: overrides.createdAt ?? "2026-06-13T09:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-06-13T09:00:00.000Z",
    ...(overrides.kind !== undefined ? { kind: overrides.kind } : {})
  };
}

/** Minimal RunOutput carrying only the field this surface reads. */
function run(memoriesRecalled?: MemoryRecord[]): RunOutput {
  return {
    id: "run-1",
    agentId: "agent-1",
    sessionId: "sess-1",
    content: "",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-1",
    ...(memoriesRecalled !== undefined ? { memoriesRecalled } : {})
  };
}

describe("renderRecallStrip — positive: N recalled memories render N provenance lines naming each", () => {
  it("renders exactly one line per recalled memory, each naming the memory content", () => {
    const records = [
      mem({ id: "a", content: "tests live in test/", kind: "procedural", tags: ["repo"] }),
      mem({ id: "b", content: "deploy only on Tuesdays", kind: "preference", tags: ["ops", "cadence"] }),
      mem({ id: "c", content: "the API base is api.example.com", kind: "semantic" })
    ];
    const out = renderRecallStrip(run(records), plain);
    const lines = out.split("\n");

    // FALSIFIABLE: line count is driven by the record count, not a constant.
    expect(lines.length).toBe(records.length);
    // Each line names its own memory's content.
    expect(lines[0]).toContain("tests live in test/");
    expect(lines[1]).toContain("deploy only on Tuesdays");
    expect(lines[2]).toContain("the API base is api.example.com");
  });

  it("each line carries a provenance derived from the record's OWN kind / tags / recency", () => {
    const out = renderRecallStrip(
      run([mem({ content: "deploy only on Tuesdays", kind: "preference", tags: ["ops", "cadence"], createdAt: "2026-06-10T12:00:00.000Z" })]),
      plain
    );
    // kind label (preference), the first MAX_TAGS tags, and a 3-day recency — all from the record.
    expect(out).toContain("(preference · #ops,#cadence · 3d ago)");
    // The whole line is the recall card: glyph + recalled: + content + provenance.
    expect(out).toBe('↺ recalled: "deploy only on Tuesdays" (preference · #ops,#cadence · 3d ago)');
  });

  it("maps each MemoryKind to its own label (and absent kind ⇒ working) — distinct, not hardcoded", () => {
    const kinds = [
      { kind: "working" as const, label: "working" },
      { kind: "episodic" as const, label: "episodic" },
      { kind: "semantic" as const, label: "fact" },
      { kind: "procedural" as const, label: "procedure" },
      { kind: "preference" as const, label: "preference" }
    ];
    for (const { kind, label } of kinds) {
      const out = renderRecallStrip(run([mem({ kind })]), plain);
      expect(out).toContain(`(${label} · `);
    }
    // Absent kind falls back to "working".
    const absent = renderRecallStrip(run([mem()]), plain);
    expect(absent).toContain("(working · ");
  });

  it("clips long content but presents a faithful prefix (never invents words)", () => {
    const long = "this is a very long memory about the build system that goes on and on and on past the clip boundary";
    const out = renderRecallStrip(run([mem({ content: long })]), plain);
    // Clipped with an ellipsis...
    expect(out).toContain("…");
    // ...but every rendered content word is a real prefix word of the original.
    const shown = out.slice(out.indexOf('"') + 1, out.lastIndexOf("…"));
    expect(long.startsWith(shown.trimEnd())).toBe(true);
  });

  it("surfaces at most MAX_TAGS tags (a record with 5 tags shows only the first 2)", () => {
    const out = renderRecallStrip(run([mem({ tags: ["one", "two", "three", "four", "five"] })]), plain);
    expect(out).toContain("#one,#two");
    expect(out).not.toContain("#three");
  });

  it("recency: same-day ⇒ today, future/unparseable ⇒ earlier (asserts the computed phrase)", () => {
    const today = renderRecallStrip(run([mem({ createdAt: "2026-06-13T11:59:00.000Z" })]), plain);
    expect(today).toContain("· today)");

    const future = renderRecallStrip(run([mem({ createdAt: "2099-01-01T00:00:00.000Z" })]), plain);
    expect(future).toContain("· earlier)");

    const garbage = renderRecallStrip(run([mem({ createdAt: "not-a-date" })]), plain);
    expect(garbage).toContain("· earlier)");
  });

  it("threads the [action] affordance into each line when provided", () => {
    const out = renderRecallStrip(run([mem(), mem({ id: "m-2" })]), { ...plain, action: "why" });
    expect(out.split("\n").every((l) => l.endsWith("[why]"))).toBe(true);
    // Without an action, no bracket is emitted.
    const noAction = renderRecallStrip(run([mem()]), plain);
    expect(noAction).not.toContain("[");
  });
});

describe("renderRecallStrip — negative: nothing recalled renders the empty string (no fabricated lines)", () => {
  it("returns empty string when memoriesRecalled is ABSENT", () => {
    expect(renderRecallStrip(run(undefined), plain)).toBe("");
  });

  it("returns empty string when memoriesRecalled is an EMPTY array", () => {
    expect(renderRecallStrip(run([]), plain)).toBe("");
  });

  it("does not fabricate a recall card when nothing was recalled (no glyph, no 'recalled:')", () => {
    const out = renderRecallStrip(run([]), plain);
    expect(out).not.toContain("↺");
    expect(out).not.toContain("recalled:");
    expect(out.length).toBe(0);
  });
});

describe("renderRecallStrip — determinism", () => {
  it("same RunOutput + same injected clock ⇒ byte-identical string", () => {
    const records = [
      mem({ id: "a", content: "alpha", kind: "semantic", tags: ["x"] }),
      mem({ id: "b", content: "beta", kind: "procedural", tags: ["y", "z"] })
    ];
    const a = renderRecallStrip(run(records), plain);
    const b = renderRecallStrip(run(records), plain);
    expect(a).toBe(b);
  });

  it("plain (color:false) emits NO ANSI escape codes", () => {
    const out = renderRecallStrip(run([mem({ kind: "semantic", tags: ["t"] })]), plain);
    expect(out).not.toMatch(/\x1b\[/);
  });

  it("color:true and color:false render the SAME stripped text (presentation-only)", () => {
    const records = [mem({ id: "a", content: "alpha", kind: "preference", tags: ["x", "y"] })];
    const colored = renderRecallStrip(run(records), { color: true, now: NOW }).replace(/\x1b\[[0-9;]*m/g, "");
    const plainOut = renderRecallStrip(run(records), plain);
    expect(colored).toBe(plainOut);
  });
});

describe("protocol constant", () => {
  it("exposes a versioned /vN render-contract constant", () => {
    expect(OMEGA_RECALL_STRIP_PROTOCOL).toBe("omega-recall-strip/v1");
  });
});
