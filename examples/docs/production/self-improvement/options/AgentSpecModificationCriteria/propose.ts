// The helper the AgentSpecModificationCriteria examples share: one support agent's spec, and the
// lines that describe a proposal, one per change: its kind, the spec field and the edit.
import {
  proposeAgentSpecModification,
  type AgentSpec,
  type AgentSpecModificationChange,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationSignals
} from "@omega/core";

export const SPEC: AgentSpec = {
  id: "support-bot",
  name: "Support bot",
  instructions: "Answer order questions from the knowledge base.",
  model: "openai:gpt-4o-mini",
  tools: ["search_kb", "lookup_order"]
};

function edit({ detail }: AgentSpecModificationChange): string {
  switch (detail.kind) {
    case "add_fallback_tool":
      return `add ${detail.fallbackTool} (for ${detail.primaryTool})`;
    case "append_instruction":
      return `append "${detail.sentence}"`;
    case "adjust_model_route":
      return `${detail.fromModel} -> ${detail.toModel}`;
    case "adjust_tool_concurrency":
      return `${detail.from ?? "unset"} -> ${detail.to}`;
    case "tighten_reliability":
      return `${detail.tool} -> ${detail.disposition}`;
  }
}

/** Propose against `spec` (SPEC by default) and describe the proposal, one line per change. */
export function propose(
  label: string,
  signals: AgentSpecModificationSignals,
  criteria: AgentSpecModificationCriteria,
  spec: AgentSpec = SPEC
) {
  const proposal = proposeAgentSpecModification(spec, signals, criteria);
  const changes = proposal.changes.map((c) => `${c.kind} on ${c.field}: ${edit(c)}`);
  const lines = (changes.length === 0 ? ["no change"] : changes).map(
    (text, index) => `${(index === 0 ? label : "").padEnd(26)}${text}`
  );
  return { proposal, lines };
}

/** The lines of one proposal per case, all against SPEC and the same signals. */
export function proposeAll(
  signals: AgentSpecModificationSignals,
  cases: Readonly<Record<string, AgentSpecModificationCriteria>>
): string[] {
  return Object.entries(cases).flatMap(([label, rules]) => propose(label, signals, rules).lines);
}

export function main() {
  return propose;
}
