import { describe, expect, it } from "vitest";
import {
  AdversarialVerificationExhaustedError,
  InMemoryTraceSink,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  OMEGA_HANDOFF_TOOL_NAME,
  agent,
  createOmega,
  type AdversarialVerifier,
  type ModelProvider
} from "./index.js";

function mathVerifier(claims: string[]): AdversarialVerifier {
  return {
    async verify({ claimedSolution }) {
      claims.push(claimedSolution);
      return claimedSolution === "4"
        ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }
        : {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: "likely_wrong",
            accept: false,
            refutation: "The answer to 2+2 must be 4."
          };
    }
  };
}

function handoffApp(exhaustion: "fail_closed" | "deliver_refuted", kind: "structural" | "tool") {
  const claims: string[] = [];
  const calledAgents: string[] = [];
  const trace = new InMemoryTraceSink();
  const provider: ModelProvider = {
    id: "handoff-math-model",
    supports: ["text"],
    async generate(request) {
      calledAgents.push(request.agent.id);
      if (request.agent.id === "math") return { content: "4" };
      if (kind === "tool") {
        return {
          content: "Handing off.",
          toolCalls: [{
            id: "handoff-1",
            name: OMEGA_HANDOFF_TOOL_NAME,
            arguments: { agent: "math", reason: "Calculate the answer" }
          }]
        };
      }
      return { content: "Handing off.", handoff: { toAgentId: "math", reason: "Calculate the answer" } };
    }
  };
  const app = createOmega({
    providers: [provider],
    agents: [
      agent({
        id: "triage", name: "Triage", instructions: "Route to math.", model: provider.id,
        handoffs: ["math"], sandbox: { mode: "none" }
      }),
      agent({
        id: "math", name: "Math", instructions: "Calculate the answer.", model: provider.id,
        sandbox: { mode: "none" }
      })
    ],
    trace,
    adversarialVerify: { verifier: mathVerifier(claims), maxRetries: 0, exhaustion }
  });
  return { app, claims, calledAgents, trace };
}

describe("structural handoff adversarial verification", () => {
  it.each(["fail_closed", "deliver_refuted"] as const)(
    "routes a structural handoff without verification or repairs under %s",
    async (exhaustion) => {
      const { app, claims, calledAgents, trace } = handoffApp(exhaustion, "structural");

      const output = await app.run("triage", "What is 2+2?", { maxHandoffs: 1 });

      expect(output.agentId).toBe("math");
      expect(output.content).toBe("4");
      expect(output.metadata.handoffChain).toEqual(["triage", "math"]);
      expect(claims).toEqual(["4"]);
      expect(claims).not.toContain("Handing off.");
      // One provider call per hop: no repair round was spent on routing text.
      expect(calledAgents).toEqual(["triage", "math"]);
      expect(output.metadata.adversarialVerification).toEqual({ status: "verified", mode: "injected" });
      expect(trace.events.filter((event) => event.kind.startsWith("model.adversarial_verify.")))
        .toMatchObject([{ kind: "model.adversarial_verify.accepted", runId: output.id }]);

      // Surface the same handoff without auto-routing so its own receipt is observable.
      const handoff = await app.run("triage", "What is 2+2?", { maxHandoffs: 0 });
      expect(handoff.content).toBe("Handing off.");
      expect(handoff.handoff).toEqual({ toAgentId: "math", reason: "Calculate the answer" });
      expect(handoff.metadata.adversarialVerification).toBeUndefined();
      expect(claims).toEqual(["4"]);
      expect(calledAgents).toEqual(["triage", "math", "triage"]);
      expect(trace.events.filter((event) =>
        event.runId === handoff.id && event.kind.startsWith("model.adversarial_verify.")
      )).toEqual([]);
    }
  );

  it("still fails closed for a wrong non-handoff answer", async () => {
    const claims: string[] = [];
    let providerCalls = 0;
    const provider: ModelProvider = {
      id: "wrong-math-model",
      supports: ["text"],
      async generate() {
        providerCalls += 1;
        return { content: "5" };
      }
    };
    const app = createOmega({
      providers: [provider],
      agents: [agent({
        id: "math", name: "Math", instructions: "Calculate the answer.", model: provider.id,
        sandbox: { mode: "none" }
      })],
      adversarialVerify: { verifier: mathVerifier(claims), maxRetries: 0, exhaustion: "fail_closed" }
    });

    await expect(app.run("math", "What is 2+2?"))
      .rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect(claims).toEqual(["5"]);
    expect(providerCalls).toBe(1);
  });

  it("keeps the reserved omega_handoff tool path unchanged", async () => {
    const { app, claims, calledAgents, trace } = handoffApp("fail_closed", "tool");

    const output = await app.run("triage", "What is 2+2?", { maxHandoffs: 1 });

    expect(output.agentId).toBe("math");
    expect(output.content).toBe("4");
    expect(output.metadata.handoffChain).toEqual(["triage", "math"]);
    expect(output.metadata.adversarialVerification).toEqual({ status: "verified", mode: "injected" });
    expect(claims).toEqual(["4"]);
    expect(calledAgents).toEqual(["triage", "math"]);
    expect(trace.events.filter((event) => event.kind === "tool.finished"))
      .toMatchObject([{ data: { name: OMEGA_HANDOFF_TOOL_NAME, ok: true, handoff: true } }]);
    expect(trace.events.filter((event) => event.kind.startsWith("model.adversarial_verify.")))
      .toMatchObject([{ kind: "model.adversarial_verify.accepted", runId: output.id }]);
  });
});
