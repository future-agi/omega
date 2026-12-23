/**
 * @module telemetry/unhandled-rejection
 *
 * The full-screen chat stays open when a promise rejects and nobody listens, so that is not a crash. It is counted as
 * its own event, once per run: a rejection can repeat with every key, and the first one tells what is wrong.
 */
import { getTelemetryClient } from "./client.js";
import { claimRejectionReport, crashHookContext } from "./crash-hook.js";
import { buildScrubbedCrashReport } from "./crash-scrub.js";

export function reportUnhandledRejection(reason: unknown): void {
  try {
    if (!claimRejectionReport(reason)) return;
    const { errorName, errorMessage, stackTrace, crashFingerprint } =
      buildScrubbedCrashReport(reason);
    const telemetry = getTelemetryClient({ env: process.env });
    telemetry.capture("tui_unhandled_rejection", {
      error_name: errorName,
      error_message: errorMessage,
      stack_trace: stackTrace,
      error_fingerprint: crashFingerprint,
      surface: "tui",
      start: crashHookContext().start,
    });
    void telemetry.flushDetached(); // the chat may end in a way that sends nothing
  } catch {
    // Counting must never become the next unhandled failure.
  }
}
