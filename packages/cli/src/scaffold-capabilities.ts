import type { AgentSpec, JsonObject } from "@omega/core";
import { PROJECT_CAPABILITIES_PROTOCOL } from "./project-capabilities.js";
import { scaffoldSkillInstructions, scaffoldToolDescriptor } from "./scaffold-tool-descriptors.js";

/**
 * The `omega.capabilities.json` a scaffold ships with.
 *
 * It declares exactly the tools and skills the generated spec references, from the same descriptor
 * table `tools.ts` is generated from, so `omega run --spec omega.agent.json` works on a fresh
 * scaffold the way the generated README says it does (OMEGA-QA-006) — and so a capability the spec
 * does NOT declare still fails the contract.
 */
export function scaffoldCapabilitiesManifest(agent: AgentSpec): JsonObject {
  const toolNames = unique(agent.tools ?? []);
  const skillNames = unique(agent.skills ?? []);
  return {
    protocol: PROJECT_CAPABILITIES_PROTOCOL,
    metadata: {
      source: "omega init",
      agentId: agent.id,
      note:
        "Generated declarations for the capabilities this spec references. The tools are STUBS: they " +
        "return a receipt marked stubbed/replaceBeforeProduction, never real work. Implement them in " +
        "tools.ts (the SDK path, `pnpm start`) and delete the matching entry here before release."
    },
    tools: toolNames.map((name) => {
      const descriptor = scaffoldToolDescriptor(name);
      return {
        name: descriptor.name,
        description: descriptor.description,
        inputSchema: { type: "object", additionalProperties: true },
        annotations: {
          title: descriptor.title,
          readOnly: descriptor.readOnly,
          destructive: false,
          idempotent: descriptor.idempotent,
          risk: descriptor.risk,
          approval: { mode: descriptor.approvalMode, reason: descriptor.approvalReason },
          evidence: { required: true, kinds: ["argument_keys", "content_preview"], maxPreviewChars: 1200 },
          provenance: { kind: "local", source: "omega init" }
        },
        result: { scaffoldStatus: descriptor.stubStatus }
      } satisfies JsonObject;
    }),
    skills: skillNames.map((name) => ({
      name,
      version: "0.0.0-omega-init",
      description: `Generated scaffold skill for ${name}. Replace with a reviewed manifest before release.`,
      instructions: scaffoldSkillInstructions(name),
      metadata: { source: "omega init", preview: true }
    } satisfies JsonObject))
  };
}

function unique(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}
