// The trace of week 1's first question, as the runtime recorded it: one line per event, without the
// stream, checkpoint and contract events and the per-turn context assembly. Plumbing: the page
// shows the output.
import type { TraceEvent } from "@omega/core";
import type { main as scenario } from "./scenario.ts";

type Scenario = Awaited<ReturnType<typeof scenario>>;

const HIDDEN = /^(model\.stream|model\.responded|run\.checkpointed|agent\.contract|context\.assembled|tool\.started)/;

function detail({ kind, data }: TraceEvent): string {
  switch (kind) {
    case "model.requested":
      return `turn ${data.turn}, ${data.toolCount} tools offered`;
    case "tool_skill.recalled":
      return data.hadHint ? `caution about ${(data.recalledFor as string[]).join(", ")}` : "nothing yet";
    case "tool.started":
      return String(data.name);
    case "tool.finished":
      return `${data.name} ${data.ok ? "ok" : "failed"}`;
    case "context.reviewed":
      return `${data.action}, confidence ${Number(data.fok).toFixed(3)} from ${data.fokSource}`;
    case "context.fresh_start":
      return `attempt ${data.attempt}`;
    case "curiosity.observed":
      return data.hadHint ? "hint for the next request" : "no hint";
    case "pressure.observed":
      return String(data.regime);
    case "tool.approval.requested":
      return `${data.toolName}, risk ${data.risk}`;
    case "tool.approval.resolved":
      return `${data.approved ? "approved" : "refused"} by ${data.reviewerId}`;
    case "tool_forge.adopted":
      return String(data.tool);
    case "model.adversarial_verify.accepted":
      return String(data.verificationStatus);
    case "run.finished":
      return `${data.toolResults} tool results`;
    default:
      return "";
  }
}

export function traceLines(result: Scenario) {
  const first = result.week1.runs[0]!.result;
  const events = result.week1.trace.events.filter(
    (event) => event.traceId === first.traceId && !HIDDEN.test(event.kind)
  );
  return events.map((event) => `${event.kind.padEnd(34)}${detail(event)}`.trimEnd());
}
