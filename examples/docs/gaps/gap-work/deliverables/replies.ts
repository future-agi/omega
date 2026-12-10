// The one recorded model turn of the doc engine example: the structured document a model writes.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export const DOC_REPLY = {
  title: "From cron to durable runs",
  subtitle: "Why the job queue should checkpoint, and what it costs",
  metadata: { docType: "Brief", audience: "platform team" },
  blocks: [
    { kind: "heading", level: 1, text: "The problem" },
    { kind: "paragraph", text: "Cron jobs that die mid-run start again from the top." },
    { kind: "heading", level: 1, text: "The proposal" },
    { kind: "list", items: [{ text: "Checkpoint after every step" }, { text: "Lease work to workers" }] },
    { kind: "callout", tone: "warn", title: "Cost", text: "One state file per queue." }
  ]
};

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.system.startsWith("You are Omega's document architect")) {
      return { text: JSON.stringify(DOC_REPLY) };
    }
    throw new Error(`no recorded turn for: ${view.system.slice(0, 60)}`);
  };
}
