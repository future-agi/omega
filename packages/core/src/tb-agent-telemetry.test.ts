import { describe, expect, it } from "vitest";
import type { TraceEvent, TraceEventKind } from "./types.js";
import {
  OMEGA_TB_AGENT_TELEMETRY_PROTOCOL,
  TB_COMPONENTS,
  analyzeTbTrajectory,
  createTbComponentEventSink,
  recordTbComponentEvent,
  tbComponentForTraceKind,
  tbEventsFromTrace,
  type TbComponent,
  type TbComponentEvent
} from "./tb-agent-telemetry.js";

function ev(
  component: TbComponent,
  phase: string,
  outcome: TbComponentEvent["outcome"],
  atMs: number,
  taskId = "task-1"
): TbComponentEvent {
  return { component, phase, outcome, taskId, atMs };
}

function trace(kind: TraceEventKind, data: TraceEvent["data"], index: number): TraceEvent {
  return {
    id: `evt-${index}`,
    traceId: "trace-1",
    runId: "run-1",
    kind,
    timestamp: new Date(1_700_000_000_000 + index * 1000).toISOString(),
    data
  };
}

describe("recordTbComponentEvent", () => {
  it("appends to the injected in-memory sink in order", () => {
    const sink = createTbComponentEventSink();
    recordTbComponentEvent(sink, ev("env_bootstrap", "done", "ok", 0));
    recordTbComponentEvent(sink, ev("decomposition", "done", "ok", 1));

    expect(sink.events.map((e) => e.component)).toEqual(["env_bootstrap", "decomposition"]);
  });

  it("returns the same sink for chaining", () => {
    const sink = createTbComponentEventSink();
    expect(recordTbComponentEvent(sink, ev("final", "done", "ok", 0))).toBe(sink);
  });
});

describe("analyzeTbTrajectory — attribution", () => {
  it("FALSIFIABLE: verification failure -> blames verification at the exact verification index", () => {
    const events: TbComponentEvent[] = [
      ev("env_bootstrap", "done", "ok", 0),
      ev("decomposition", "done", "ok", 1),
      ev("subtask", "done", "ok", 2),
      ev("verification", "error", "fail", 3)
    ];

    const diag = analyzeTbTrajectory(events, false);

    expect(diag.resolved).toBe(false);
    expect(diag.failedComponent).toBe("verification");
    expect(diag.failedPhase).toBe("error");
    // exact index of the verification event in the array
    expect(diag.firstFailureStep).toBe(3);
    expect(diag.trajectory).toEqual(["env_bootstrap", "decomposition", "subtask", "verification"]);
    // negative: it is NOT attributed to any other touched component
    expect(diag.failedComponent).not.toBe("subtask");
    expect(diag.failedComponent).not.toBe("decomposition");
  });

  it("FALSIFIABLE (negative): a decomposition failure blames decomposition, NOT verification", () => {
    const events: TbComponentEvent[] = [
      ev("env_bootstrap", "done", "ok", 0),
      ev("decomposition", "error", "fail", 1),
      // a later verification event also fails, but decomposition failed FIRST
      ev("verification", "error", "fail", 2)
    ];

    const diag = analyzeTbTrajectory(events, false);

    expect(diag.failedComponent).toBe("decomposition");
    expect(diag.failedComponent).not.toBe("verification");
    expect(diag.firstFailureStep).toBe(1);
  });

  it("a fully-ok resolved trajectory -> failedComponent/Phase/Step undefined", () => {
    const events: TbComponentEvent[] = [
      ev("env_bootstrap", "done", "ok", 0),
      ev("decomposition", "done", "ok", 1),
      ev("subtask", "done", "ok", 2),
      ev("verification", "done", "ok", 3),
      ev("final", "done", "ok", 4)
    ];

    const diag = analyzeTbTrajectory(events, true);

    expect(diag.resolved).toBe(true);
    expect(diag.failedComponent).toBeUndefined();
    expect(diag.failedPhase).toBeUndefined();
    expect(diag.firstFailureStep).toBeUndefined();
    expect(diag.trajectory).toEqual([
      "env_bootstrap",
      "decomposition",
      "subtask",
      "verification",
      "final"
    ]);
  });

  it("stall (no explicit fail, unresolved) -> blames the LAST component reached", () => {
    const events: TbComponentEvent[] = [
      ev("env_bootstrap", "done", "ok", 0),
      ev("decomposition", "done", "ok", 1),
      ev("agent_loop", "start", "ok", 2) // ran out of steps here, never failed explicitly
    ];

    const diag = analyzeTbTrajectory(events, false);

    expect(diag.failedComponent).toBe("agent_loop");
    expect(diag.firstFailureStep).toBe(2);
    expect(diag.failedPhase).toBe("start");
  });

  it("explicit fail wins over a later 'last component' (first fail is the attribution)", () => {
    const events: TbComponentEvent[] = [
      ev("env_bootstrap", "done", "ok", 0),
      ev("tool_call", "error", "fail", 1),
      ev("reflection", "done", "ok", 2) // recovery attempt after the fail, still unresolved
    ];

    const diag = analyzeTbTrajectory(events, false);

    expect(diag.failedComponent).toBe("tool_call");
    expect(diag.firstFailureStep).toBe(1);
  });

  it("unresolved with no events -> honest empty diagnosis", () => {
    const diag = analyzeTbTrajectory([], false);
    expect(diag.resolved).toBe(false);
    expect(diag.failedComponent).toBeUndefined();
    expect(diag.firstFailureStep).toBeUndefined();
    expect(diag.trajectory).toEqual([]);
    expect(diag.taskId).toBe("");
  });

  it("trajectory preserves order and de-duplicates repeated components", () => {
    const events: TbComponentEvent[] = [
      ev("agent_loop", "start", "ok", 0),
      ev("tool_call", "started", "ok", 1),
      ev("agent_loop", "continue", "ok", 2), // repeat
      ev("tool_call", "finished", "ok", 3), // repeat
      ev("final", "done", "ok", 4)
    ];

    const diag = analyzeTbTrajectory(events, true);
    expect(diag.trajectory).toEqual(["agent_loop", "tool_call", "final"]);
  });

  it("carries the protocol constant and taskId from the last event", () => {
    const events: TbComponentEvent[] = [
      ev("env_bootstrap", "done", "ok", 0, "abc"),
      ev("final", "done", "ok", 1, "abc")
    ];
    const diag = analyzeTbTrajectory(events, true);
    expect(diag.protocol).toBe(OMEGA_TB_AGENT_TELEMETRY_PROTOCOL);
    expect(diag.taskId).toBe("abc");
  });

  // --- rootCauseComponent: the gate is a symptom, the solving is the real lever ---

  it("FALSIFIABLE: a verification break with prior solving work blames the SOLVING (root), gate is symptom", () => {
    // This is the make-mips/schemelike shape: real agent_loop work, then the proof gate fails.
    // failedComponent stays at the literal break (verification) but the rootCause is agent_loop —
    // because the proof gate can never make a correct solution score 0; the solution was wrong.
    const events: TbComponentEvent[] = [
      ev("env_bootstrap", "done", "ok", 0),
      ev("decomposition", "done", "ok", 1),
      ev("agent_loop", "done", "ok", 2),
      ev("verification", "done", "fail", 3)
    ];
    const diag = analyzeTbTrajectory(events, false);
    expect(diag.failedComponent).toBe("verification"); // symptom preserved
    expect(diag.rootCauseComponent).toBe("agent_loop"); // real lever
    expect(diag.rootCauseComponent).not.toBe("verification");
    expect(diag.summary).toContain("root cause: agent_loop");
  });

  it("FALSIFIABLE: gate PASSED but task unresolved (extract-elf shape) -> rootCause is the solving, not final", () => {
    // extract-elf actually passed our internal proof gate yet harbor scored 0.0 — proof that the
    // gate is uncorrelated with the real grade. The honest attribution is the solving component.
    const events: TbComponentEvent[] = [
      ev("env_bootstrap", "done", "ok", 0),
      ev("agent_loop", "done", "ok", 1),
      ev("verification", "done", "ok", 2),
      ev("final", "done", "ok", 3)
    ];
    const diag = analyzeTbTrajectory(events, false); // finalResolved=false from real harbor reward
    expect(diag.failedComponent).toBe("final"); // last stage reached (no explicit fail event)
    expect(diag.rootCauseComponent).toBe("agent_loop"); // re-attributed off the terminal symptom
  });

  it("a substantive break keeps rootCause === failedComponent (no spurious re-attribution)", () => {
    const events: TbComponentEvent[] = [
      ev("env_bootstrap", "done", "ok", 0),
      ev("decomposition", "error", "fail", 1)
    ];
    const diag = analyzeTbTrajectory(events, false);
    expect(diag.failedComponent).toBe("decomposition");
    expect(diag.rootCauseComponent).toBe("decomposition");
  });

  it("symptom break with NO prior solving component falls back to the symptom (honest, no invention)", () => {
    const events: TbComponentEvent[] = [ev("verification", "done", "fail", 0)];
    const diag = analyzeTbTrajectory(events, false);
    expect(diag.failedComponent).toBe("verification");
    expect(diag.rootCauseComponent).toBe("verification"); // nothing upstream to blame
  });

  it("resolved tasks carry no rootCauseComponent", () => {
    const events: TbComponentEvent[] = [ev("agent_loop", "done", "ok", 0), ev("final", "done", "ok", 1)];
    const diag = analyzeTbTrajectory(events, true);
    expect(diag.rootCauseComponent).toBeUndefined();
  });

  it("is deterministic: equal inputs -> toEqual outputs", () => {
    const build = (): TbComponentEvent[] => [
      ev("env_bootstrap", "done", "ok", 0),
      ev("decomposition", "done", "ok", 1),
      ev("verification", "error", "fail", 2)
    ];
    expect(analyzeTbTrajectory(build(), false)).toEqual(analyzeTbTrajectory(build(), false));
  });
});

describe("tbComponentForTraceKind", () => {
  it("maps known runtime kinds to components", () => {
    expect(tbComponentForTraceKind("run.started")).toBe("env_bootstrap");
    expect(tbComponentForTraceKind("run.finished")).toBe("final");
    expect(tbComponentForTraceKind("run.failed")).toBe("final");
    expect(tbComponentForTraceKind("tool.started")).toBe("tool_call");
    expect(tbComponentForTraceKind("tool.finished")).toBe("tool_call");
    expect(tbComponentForTraceKind("memory.recalled")).toBe("memory");
    expect(tbComponentForTraceKind("eval.suite.started")).toBe("verification");
    expect(tbComponentForTraceKind("learning.captured")).toBe("reflection");
    expect(tbComponentForTraceKind("subagent.started")).toBe("subtask");
    expect(tbComponentForTraceKind("model.requested")).toBe("agent_loop");
  });

  it("returns undefined for unmappable kinds", () => {
    expect(tbComponentForTraceKind("voice.latency.governed")).toBeUndefined();
  });
});

describe("tbEventsFromTrace — adapter over the real TraceEvent shape", () => {
  it("derives component events, preserves order, and skips unmapped kinds", () => {
    const traceEvents: TraceEvent[] = [
      trace("run.started", { taskId: "t-9" }, 0),
      trace("voice.latency.governed", {}, 1), // unmapped -> skipped
      trace("tool.started", { taskId: "t-9", name: "bash" }, 2),
      trace("tool.finished", { taskId: "t-9", ok: false, error: "exit 1" }, 3),
      trace("run.failed", { taskId: "t-9", error: "unresolved" }, 4)
    ];

    const derived = tbEventsFromTrace(traceEvents);

    expect(derived.map((e) => e.component)).toEqual([
      "env_bootstrap",
      "tool_call",
      "tool_call",
      "final"
    ]);
    // the failing tool.finished is classified as a fail with its error carried as detail
    const failing = derived.find((e) => e.phase === "finished")!;
    expect(failing.outcome).toBe("fail");
    expect(failing.detail).toBe("exit 1");
    expect(failing.taskId).toBe("t-9");
  });

  it("falls back to runId for taskId when no task field is present", () => {
    const derived = tbEventsFromTrace([trace("tool.started", { name: "bash" }, 0)]);
    expect(derived[0]!.taskId).toBe("run-1");
  });

  it("FALSIFIABLE end-to-end: a real trace failing at the tool maps to a tool_call diagnosis", () => {
    const traceEvents: TraceEvent[] = [
      trace("run.started", { taskId: "t-1" }, 0),
      trace("tool.started", { taskId: "t-1" }, 1),
      trace("tool.finished", { taskId: "t-1", ok: false }, 2)
    ];

    const diag = analyzeTbTrajectory(tbEventsFromTrace(traceEvents), false);

    expect(diag.failedComponent).toBe("tool_call");
    expect(diag.firstFailureStep).toBe(2);
    // negative: not blamed on bootstrap
    expect(diag.failedComponent).not.toBe("env_bootstrap");
  });

  it("is deterministic over a trace (toEqual)", () => {
    const traceEvents: TraceEvent[] = [
      trace("run.started", { taskId: "t" }, 0),
      trace("tool.finished", { taskId: "t", ok: false }, 1)
    ];
    expect(tbEventsFromTrace(traceEvents)).toEqual(tbEventsFromTrace(traceEvents));
  });

  it("FALSIFIABLE: tool.finished with ok===false and NO error field derives outcome:fail (proves the ok===false branch, not just the error-field branch)", () => {
    // Construct a tool.finished event where ok is explicitly false but there is
    // no error string. The ok===false branch in outcomeForTraceEvent must fire.
    const traceEvents: TraceEvent[] = [
      trace("tool.finished", { taskId: "t-ok-false", ok: false }, 0)
    ];

    const derived = tbEventsFromTrace(traceEvents);

    expect(derived).toHaveLength(1);
    expect(derived[0]!.component).toBe("tool_call");
    expect(derived[0]!.phase).toBe("finished");
    expect(derived[0]!.outcome).toBe("fail");
    // No error field → no detail attached.
    expect(derived[0]!.detail).toBeUndefined();
    // Negative: this is NOT an ok outcome despite having no error string.
    expect(derived[0]!.outcome).not.toBe("ok");
  });
});

describe("vocabulary constants", () => {
  it("TB_COMPONENTS lists all 11 components in canonical order", () => {
    expect(TB_COMPONENTS).toEqual([
      "env_bootstrap",
      "decomposition",
      "subtask",
      "agent_loop",
      "tool_call",
      "verification",
      "reflection",
      "tool_forge",
      "memory",
      "curiosity",
      "final"
    ]);
  });

  it("protocol constant is versioned v0", () => {
    expect(OMEGA_TB_AGENT_TELEMETRY_PROTOCOL).toBe("omega-tb-agent-telemetry/v0");
  });
});
