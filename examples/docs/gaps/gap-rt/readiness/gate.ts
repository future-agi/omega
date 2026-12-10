// Realtime readiness: the production-readiness gate. It reads one piece of evidence per
// dimension and says ready only when every required dimension is present and passed.
import {
  evaluateTransportReadiness,
  omegaTransportReadinessVerdictToJson,
  summarizeOmegaTransportReadinessVerdict
} from "@omega/core";

export async function main() {
  const at = "2026-09-27T12:00:00.000Z";
  const nothing = evaluateTransportReadiness({}, { transportRef: "voice-ws", at }); // (1)
  console.log(nothing.summary);
  for (const blocker of nothing.blockers) console.log(`  ${blocker}`);

  const verdict = evaluateTransportReadiness( // (2)
    {
      conformance: {
        status: "passed",
        reasons: ["10 of 10 scenarios"],
        evidenceRef: "conformance.json"
      },
      slo: { status: "failed", reasons: ["round-trip p95 320 ms above 250 ms"] },
      security: { status: "passed", reasons: ["wss with a bearer token"] },
      interop: { present: false }
    },
    { transportRef: "voice-ws", at, policy: { interop: { required: false } } } // (3)
  );
  console.log(JSON.stringify(summarizeOmegaTransportReadinessVerdict(verdict)));
  const json = omegaTransportReadinessVerdictToJson(verdict); // (4)
  const { slo, interop } = verdict.byDimension;
  const shown = { ready: json.ready, blockers: json.blockers, slo, interop };
  console.log(JSON.stringify(shown, null, 2));
  return { nothing, verdict };
}

if (process.argv[1] === import.meta.filename) await main();
