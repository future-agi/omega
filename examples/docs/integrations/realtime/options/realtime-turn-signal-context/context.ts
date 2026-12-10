// RealtimeTurnSignalContext: what evaluateRealtimeTurnSignal knows about the session.
import { evaluateRealtimeTurnSignal, type RealtimeTurnSignalContext } from "@omega/core";

export function main() {
  const turnHandling = { turnDetection: { mode: "vad" } } as const;
  const first = evaluateRealtimeTurnSignal({ kind: "speech", timestampMs: 0 }, { turnHandling });
  const spoke = evaluateRealtimeTurnSignal(
    { kind: "speech", timestampMs: 300 },
    { turnHandling, state: first.state } // (1)
  );
  const context: RealtimeTurnSignalContext = {
    turnHandling,
    state: spoke.state,
    pendingInputCount: 1 // (2)
  };
  const silence = { kind: "silence", timestampMs: 900 } as const;
  const actions = (extra: RealtimeTurnSignalContext) =>
    evaluateRealtimeTurnSignal(silence, { ...context, ...extra }).actions.map((a) => a.kind);
  return {
    commits: actions({}), // (3)
    nothingPending: actions({ pendingInputCount: 0 }),
    noState: evaluateRealtimeTurnSignal(silence, { turnHandling, pendingInputCount: 1 }).actions,
    manual: actions({ turnHandling: {} }), // (4)
    responding: actions({ status: "responding" }), // (5)
    interrupts: evaluateRealtimeTurnSignal(
      { kind: "speech", probability: 0.8 },
      { turnHandling, status: "responding" }
    ).actions.map((a) => a.kind)
  };
}
