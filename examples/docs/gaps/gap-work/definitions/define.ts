// How-to "Define agents in Markdown": a Markdown file is an agent definition. Its frontmatter is
// the agent's settings and its body is the agent's instructions. It compiles to a managed agent
// spec, which the managed-agent validator checks.
import { readFileSync } from "node:fs";
import {
  compileAgentDefinition,
  createManagedAgentSpec,
  parseAgentDefinition,
  renderAgentDefinition
} from "@omega/core";

export async function main() {
  const file = new URL("./agents/support-triage.md", import.meta.url);
  const definition = parseAgentDefinition(readFileSync(file, "utf8"), { source: "file" });
  console.log(`${definition.name}: ${definition.tools?.length} tools, model ${definition.model}`);
  console.log(`kept unknown keys: ${definition.metadata.unknownKeys}`);

  const input = compileAgentDefinition(definition, { accountId: "acme", ownerId: "ana" });
  const spec = createManagedAgentSpec(input);
  console.log(`purpose: ${spec.purpose}`);
  console.log(`memory: ${spec.memoryScope.scope}/${spec.memoryScope.id}`);
  console.log(`approvals: ${spec.approvalPolicy.riskyActions} by ${spec.approvalPolicy.approvers}`);
  const { perTask, monthly } = spec.budget ?? {};
  console.log(`budget: $${perTask?.maxCostUsd} a task, $${monthly?.maxCostUsd} a month`);
  console.log(`schedule: ${spec.schedule}, channel ${spec.channels[0]?.id}`);
  console.log(`model route: ${spec.metadata?.modelRoute}`);

  const markdown = renderAgentDefinition(definition);
  const again = parseAgentDefinition(markdown);
  console.log(`round trip is stable: ${renderAgentDefinition(again) === markdown}`);
  return { definition, spec, again };
}

if (process.argv[1] === import.meta.filename) await main();
