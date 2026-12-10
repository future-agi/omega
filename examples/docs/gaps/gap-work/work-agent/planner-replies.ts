// The one recorded model turn of the planner example: the plan a model writes for the task. The
// model does not mark the delete as risky; the planner's own risk check does.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export const PLAN_REPLY = {
  rationale: "Write the five largest files to a list, archive the logs, then remove the originals.",
  steps: [
    { command: "/bin/sh", args: ["-c", "ls -S | head -5 > largest.txt"], expectArtifact: "largest.txt" },
    { command: "tar", args: ["-czf", "logs.tgz", "logs"], expectArtifact: "logs.tgz" },
    { command: "rm", args: ["-r", "logs"] }
  ]
};

export function responder(reply: unknown = PLAN_REPLY) {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.system.startsWith("You are the PLANNING module")) return { text: JSON.stringify(reply) };
    throw new Error(`no recorded turn for: ${view.system.slice(0, 60)}`);
  };
}
