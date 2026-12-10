// Handoffs: when app.run routes, and when it stops. Four desks, each asked the same question; the
// triage model asks to hand off in every case, and the result says what app.run did with it.
import {
  agent,
  createOmega,
  createProviderFromModel,
  type HandoffRoutePolicy,
  type OmegaAppRunOptions
} from "@omega/core";

const model = "openai:gpt-4o-mini";
const desk = (id: string, handoffs: string[], handoffPolicies: HandoffRoutePolicy[] = []) =>
  agent({ id, name: id, instructions: `Desk ${id}.`, model, tools: [], handoffs, handoffPolicies });

export const CASES = {
  "maxHandoffs 0": {
    agents: [desk("triage", ["billing"]), desk("billing", [])],
    options: { maxHandoffs: 0 }
  },
  "route needs approval": {
    agents: [
      desk("triage", ["security"], [{ toAgentId: "security", requireApproval: true }]), // (1)
      desk("security", [])
    ],
    options: { maxHandoffs: 1 }
  },
  "target not registered": {
    agents: [desk("triage", ["billing"])], // (2)
    options: { maxHandoffs: 1 }
  },
  "ping-pong, maxHandoffs not set": {
    agents: [desk("triage", ["billing"]), desk("billing", ["triage"])], // (3)
    options: {}
  }
} satisfies Record<string, { agents: unknown[]; options: OmegaAppRunOptions }>;

export async function route(name: keyof typeof CASES) {
  const { agents, options } = CASES[name];
  const app = createOmega({ providers: [createProviderFromModel(model)], agents });
  const result = await app.run("triage", "My account was taken over.", options);
  const chain = (result.metadata?.handoffChain as string[] | undefined) ?? ["triage"];
  const blocked = result.metadata?.handoffBlocked as { reason: string } | undefined;
  return { chain, requested: result.handoff?.toAgentId, blocked: blocked?.reason };
}
