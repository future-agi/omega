/**
 * The registry set every CLI surface evaluates an agent contract against.
 *
 * `omega run`, `omega contract`, `omega release create` and `omega release
 * promote` must all resolve tools and skills the same way, or a spec the
 * runtime refuses to start reads as "ready" to the release record
 * (OMEGA-QA-017). This module owns the default registries and the one call
 * that turns a spec into a contract-readiness verdict.
 */
import {
  EchoModelProvider,
  ProviderRegistry,
  createProviderFromModel,
  SkillRegistry,
  ToolRegistry,
  defineTool,
  evaluateAgentContractReadiness,
  type AgentContractPolicy,
  type AgentContractReadiness,
  type AgentSpec,
  type ModelProvider
} from "@omega/core";
import { loadProjectCapabilities, registerProjectCapabilities } from "./project-capabilities.js";

/**
 * Tools the CLI registers for every agent run. `omega run` and `omega workflow
 * run` build their runtime with exactly this registry, so contract evaluation
 * must use it too.
 */
export function createDefaultToolRegistry(): ToolRegistry {
  return new ToolRegistry().register(
    defineTool({
      name: "remember",
      description: "Stores a memory for the active agent in the run's configured memory store.",
      inputSchema: {
        type: "object",
        properties: {
          content: { type: "string" },
          tags: { type: "array", items: { type: "string" } }
        },
        required: ["content"]
      },
      async execute(payload, context) {
        const saved = await context.remember({
          scope: "agent",
          agentId: context.agent.id,
          content: String(payload.content),
          tags: Array.isArray(payload.tags) ? payload.tags.map(String) : ["cli"],
          importance: 0.6
        });
        return {
          id: saved.id,
          content: saved.content,
          scope: saved.scope,
          tags: saved.tags
        };
      }
    })
  );
}

/**
 * Skills the CLI registers for every agent run. `OmegaRuntime` defaults
 * `skills` to an empty registry, so a declared skill with nothing registered
 * resolves as `missing` - which is what blocks the run. Contract evaluation
 * mirrors that default exactly.
 */
export function createDefaultSkillRegistry(): SkillRegistry {
  return new SkillRegistry();
}

export interface ContractReadinessInput {
  /**
   * Tool registry to evaluate against. Defaults to the CLI built-ins; pass the
   * result of `projectRuntimeCapabilities` so a project's own declared tools
   * (OMEGA-QA-006) count the same way on every surface.
   */
  readonly tools?: ToolRegistry | undefined;
  /** Skill registry to evaluate against. Defaults to the empty CLI registry. */
  readonly skills?: SkillRegistry | undefined;
  /** Providers used to resolve the declared model. */
  readonly providers?: ProviderRegistry | undefined;
  /** Convenience: a single provider to register. */
  readonly provider?: ModelProvider | undefined;
  readonly contractPolicy?: AgentContractPolicy | undefined;
  readonly requireEvalEvidence?: boolean | undefined;
  readonly passingEvalCount?: number | undefined;
  readonly generatedAt?: string | undefined;
}

/**
 * The providers a release contract check registers for a spec: the echo model
 * plus, for a `vendor:model` spec on a built-in vendor route, the provider
 * `createProviderFromModel` builds for it. The provider is only constructed,
 * never called, and no credentials are read, so a release can be created
 * offline for a vendor-model spec. Any other vendor (such as `vertex:`) stays
 * unregistered and the contract still reports `model.missing_provider`.
 */
export function releaseContractProviders(model: string): ProviderRegistry {
  const registry = new ProviderRegistry().register(new EchoModelProvider());
  if (model.includes(":")) {
    try {
      registry.register(createProviderFromModel(model, { env: {} }));
    } catch {
      // Unknown vendor or malformed spec: leave it unregistered.
    }
  }
  return registry;
}

/**
 * Evaluates a spec against the CLI's standard registry set.
 *
 * Every CLI surface that asks "can this agent run, release or promote?" goes
 * through here, so `contract`, `run`, `release create` and `release promote`
 * cannot reach different answers for the same spec.
 */
export function evaluateSpecContractReadiness(
  agent: AgentSpec,
  input: ContractReadinessInput = {}
): AgentContractReadiness {
  const providers = input.providers
    ?? (input.provider !== undefined ? new ProviderRegistry().register(input.provider) : undefined);
  return evaluateAgentContractReadiness(agent, {
    ...(providers !== undefined ? { providers } : {}),
    tools: input.tools ?? createDefaultToolRegistry(),
    skills: input.skills ?? createDefaultSkillRegistry(),
    ...(input.contractPolicy !== undefined ? { contractPolicy: input.contractPolicy } : {}),
    ...(input.requireEvalEvidence !== undefined ? { requireEvalEvidence: input.requireEvalEvidence } : {}),
    ...(input.passingEvalCount !== undefined ? { passingEvalCount: input.passingEvalCount } : {}),
    ...(input.generatedAt !== undefined ? { generatedAt: input.generatedAt } : {})
  });
}

/**
 * The registries a command runs a user's spec/workflow with: the CLI's built-ins, plus whatever the
 * PROJECT declares in `omega.capabilities.json` (beside the spec, or in the working directory).
 * Built-ins always win; an undeclared capability still fails the contract, so this can never make an
 * arbitrary spec look runnable — it only lets a project own its own capabilities (OMEGA-QA-006).
 * Every surface that evaluates readiness (`contract`, `run`, `release create`, `release promote`)
 * resolves capabilities through this one function (OMEGA-QA-017).
 */
export async function projectRuntimeCapabilities(input: {
  readonly specPath?: string | undefined;
  readonly explicit?: string | undefined;
}): Promise<{ readonly tools: ToolRegistry; readonly skills?: SkillRegistry }> {
  const source = await loadProjectCapabilities({
    specPath: input.specPath,
    explicit: input.explicit
  });
  const registration = registerProjectCapabilities(createDefaultToolRegistry(), source);
  return {
    tools: registration.tools,
    ...(registration.skills !== undefined ? { skills: registration.skills } : {})
  };
}
