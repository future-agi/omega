// Every step kind of the portable-replay driver against a REAL OmegaRealtimeSession: the steps run in order, the
// counts in the run metadata come from what the session really did, and a step after close is refused.

import { describe, expect, it } from "vitest";
import { createOmegaTransportBinding, createOmegaWireContract, type AgentSpec, type RealtimeEvent } from "@omega/core";
import { createOmegaRealtimeSessionPortableReplayDriver } from "./index.js";

const agent: AgentSpec = { id: "steps-agent", name: "Steps", instructions: "x", model: "unused", modalities: ["text"], sandbox: { mode: "none" } };
const wireContract = createOmegaWireContract({
  id: "steps-wire", primitiveKinds: ["agent_message", "proof_receipt"], requiredCapabilities: ["agent_message", "trace_export", "proof_receipt"],
  requiredModalities: ["text"], supportedEncodings: ["json"], evidenceRefs: ["schema:steps"]
});
const transportBinding = createOmegaTransportBinding({
  id: "steps-binding", family: "continuous_duplex", transportProtocol: "webrtc",
  capabilities: ["agent_message", "trace_export", "proof_receipt", "ordered_delivery"], modalities: ["text"], supportedEncodings: ["json"], evidenceRefs: ["binding:steps"]
});

async function drive(steps: unknown[], extra: Record<string, unknown> = {}) {
  const driver = createOmegaRealtimeSessionPortableReplayDriver({
    id: "steps-driver", agent, steps: steps as never, autoStart: false, closeOnComplete: false, recordingMode: "content", ...extra
  });
  const run = await driver.run({ sessionId: "rt_steps", wireContract, transportBinding } as never, { caseId: "c1" } as never);
  const kinds = (run.events as readonly RealtimeEvent[]).map((e) => e.kind);
  return { run, kinds };
}

describe("portable replay steps", () => {
  it("runs start, input, transport stats, interrupt, clear and close in order and counts what happened", async () => {
    const { run, kinds } = await drive([
      { kind: "start" },
      { kind: "append_input", source: "user", input: { type: "text", text: "hello" } },
      { kind: "transport_stats", stats: [{ latencyMs: 40, packetLoss: 0.01 }, { latencyMs: 55 }], source: "webrtc", metadata: { probe: 1 } },
      { kind: "interrupt", source: "vad", reason: "barge-in", probability: 0.9 },
      { kind: "clear_input", reason: "user restarted" },
      { kind: "close", reason: "done" }
    ]);
    expect(kinds.indexOf("realtime.session.started")).toBeLessThan(kinds.indexOf("realtime.input.appended"));
    expect(kinds).toContain("realtime.input.cleared");
    expect(kinds.at(-1)).toBe("realtime.session.closed");
    expect(run.metadata).toMatchObject({ stepCount: 6, interruptedCount: 1, committedTurnCount: 0, transportStatsStepCount: 1, closed: true });
    const closed = (run.events as readonly RealtimeEvent[]).find((e) => e.kind === "realtime.session.closed");
    expect(JSON.stringify(closed?.data)).toContain("done");
    expect(JSON.stringify(run.events)).toContain("barge-in");
  });

  it("refuses any step after close, naming the step", async () => {
    await expect(drive([{ kind: "start" }, { kind: "close" }, { kind: "append_input", input: { type: "text", text: "late" } }]))
      .rejects.toThrow(/step append_input cannot run after the session is closed/);
  });

  it("starts the session by itself unless autoStart is off, and closes on complete with the given reason", async () => {
    const { run, kinds } = await drive([{ kind: "append_input", input: { type: "text", text: "hi" } }], { autoStart: true, closeOnComplete: true, closeReason: "wrapped up" });
    expect(kinds[0]).toBe("realtime.session.started");
    expect(kinds.at(-1)).toBe("realtime.session.closed");
    expect(JSON.stringify(run.events)).toContain("wrapped up");
    expect(run.metadata).toMatchObject({ closed: true, stepCount: 1 });
  });
});
