// The one plain run-summary line for core's verification verdict (`RunOutput.verificationVerdict`).
const LINES: Readonly<Record<string, string>> = Object.freeze({
  refuted: "Verification: refuted — the run's verifier rejected this answer",
  verified: "Verification: verified — the run's verifier accepted this answer",
  unverified: "Verification: unverified — no verifier judged this answer"
});

/** The summary line for a verdict, or `undefined` when no verifier ran (or the value is not a verdict). */
export function verificationVerdictLine(verdict: unknown): string | undefined {
  return typeof verdict === "string" && Object.hasOwn(LINES, verdict) ? LINES[verdict] : undefined;
}
