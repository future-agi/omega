// How the trace-learning examples print a capture: each item's experience kind, its tool when it
// has one, and its status. Trace and run ids are left out, because they change on every run.
import type { LearningFeedbackCaptureResult } from "@omega/core";

export function describeCapture(capture: LearningFeedbackCaptureResult): string {
  if (capture.items.length === 0) return "no items";
  return capture.items
    .map((item) => {
      const kind = String(item.metadata?.experienceKind);
      const tool = item.metadata?.toolName;
      return `${kind}${typeof tool === "string" ? ` ${tool}` : ""} (${item.status})`;
    })
    .join(", ");
}

export function main() {
  return describeCapture;
}
