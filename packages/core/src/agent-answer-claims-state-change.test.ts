// The English state-change claim detector, and the record of the earlier turns' tool calls the runtime
// adds to the verifier input of a follow-up turn.
import { describe, expect, it } from "vitest";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifyInput } from "./adversarial-verify.js";
import * as refusal from "./agent-task-refusal.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { AgentSpec, Message, ModelProvider, ModelResponse } from "./types.js";

function claims(answer: string): boolean {
  const detector = (refusal as Record<string, unknown>)["agentAnswerClaimsStateChange"];
  expect(typeof detector).toBe("function");
  return (detector as (text: string) => boolean)(answer);
}

describe("agentAnswerClaimsStateChange", () => {
  it.each([
    "I have changed your flight to the 5th.",
    "I've cancelled reservation ABC123 and the refund is on its way.",
    "Done! I updated the delivery address on order #W123.",
    "Your reservation has been successfully modified to economy.",
    "The two items have been exchanged for the blue variant.",
    "The booking was successfully rebooked on flight HAT045."
  ])("reads an English completion claim as a state change: %s", (answer) => {
    expect(claims(answer)).toBe(true);
  });

  it.each([
    "",
    "   ",
    "Your reservation ABC123 is a basic economy booking with two passengers.",
    "Would you like me to cancel reservation ABC123?",
    "I can cancel reservation ABC123 for you once you confirm.",
    "I am going to update the address after you confirm it.",
    "I have not changed anything on your reservation.",
    "The booking hasn't been cancelled.",
    "He cambiado su vuelo al día 5.",
    "Run this:\n```\nI have updated the config\n```"
  ])("does not read a reply without an English completion claim as one: %j", (answer) => {
    expect(claims(answer)).toBe(false);
  });
});

describe("OmegaRuntime verifier input: tool calls of the earlier turns", () => {
  function makeSetup() {
    const seenInputs: AdversarialVerifyInput[] = [];
    const provider: ModelProvider = {
      id: "prior-calls-model",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: "Your booking is confirmed for the 5th." };
      }
    };
    const tools = new ToolRegistry()
      .register({
        ...defineTool({
          name: "get_booking",
          description: "Read a booking",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnly: true },
          execute: () => ({ status: "ok" })
        }),
        mutating: false
      } as never)
      .register({
        ...defineTool({
          name: "update_booking",
          description: "Change a booking",
          inputSchema: { type: "object", properties: {} },
          execute: () => ({ updated: true })
        }),
        mutating: true
      } as never);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      maxTurns: 4,
      adversarialVerify: {
        maxRetries: 0,
        verifier: {
          async verify(input) {
            seenInputs.push(input);
            return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
          }
        }
      }
    });
    const agent: AgentSpec = {
      id: "agent-prior-calls",
      name: "Agent",
      model: "prior-calls-model",
      instructions: "Help the user.",
      tools: ["get_booking", "update_booking"],
      sandbox: { mode: "none" }
    };
    return { runtime, agent, seenInputs };
  }

  it("records each answered tool call of the history with its declared side-effect class", async () => {
    const f = makeSetup();
    const history: Message[] = [
      { role: "user", content: "Move booking B1 to the 5th." },
      { role: "assistant", content: "", toolCalls: [{ id: "h1", name: "get_booking", arguments: {} }] },
      { role: "tool", toolCallId: "h1", content: "{\"status\":\"ok\"}" },
      { role: "assistant", content: "", toolCalls: [{ id: "h2", name: "update_booking", arguments: {} }] },
      { role: "tool", toolCallId: "h2", content: "{\"updated\":true}" },
      { role: "assistant", content: "", toolCalls: [{ id: "h3", name: "update_booking", arguments: {} }] },
      { role: "assistant", content: "Booking B1 moves to the 5th." }
    ];
    await f.runtime.run(f.agent, { input: "Thanks, is it confirmed?", history });
    expect(f.seenInputs).toHaveLength(1);
    expect(f.seenInputs[0]!.hasPriorHistory).toBe(true);
    expect(f.seenInputs[0]!.priorHistoryToolCalls).toEqual([
      { name: "get_booking", readOnly: true, ok: true, mutating: false },
      { name: "update_booking", readOnly: false, ok: true, mutating: true }
    ]);
  });

  it("records an empty list for a history whose turns made no tool call", async () => {
    const f = makeSetup();
    await f.runtime.run(f.agent, {
      input: "Yes, proceed.",
      history: [
        { role: "user", content: "Move booking B1 to the 5th." },
        { role: "assistant", content: "Please confirm the change." }
      ]
    });
    expect(f.seenInputs).toHaveLength(1);
    expect(f.seenInputs[0]!.priorHistoryToolCalls).toEqual([]);
  });

  it("keeps a single-shot run's verifier input without the field", async () => {
    const f = makeSetup();
    await f.runtime.run(f.agent, { input: "Is booking B1 confirmed?" });
    expect(f.seenInputs).toHaveLength(1);
    expect(f.seenInputs[0]!.hasPriorHistory).toBeUndefined();
    expect("priorHistoryToolCalls" in f.seenInputs[0]!).toBe(false);
  });
});

describe("agentAnswerClaimsStateChange: common customer-service phrasings", () => {
  it.each([
    "I’ve cancelled your reservation.",
    "I've gone ahead and cancelled your reservation ABC123.",
    "I went ahead and processed the refund.",
    "Your reservation was cancelled and the refund goes to your card.",
    "Your booking is now cancelled.",
    "Your refund has been initiated."
  ])("reads the claim: %s", (answer) => {
    expect(claims(answer)).toBe(true);
  });

  it.each([
    "I haven’t cancelled anything.",
    "Your reservation wasn't cancelled.",
    "The booking is not cancelled."
  ])("does not read the negated claim: %s", (answer) => {
    expect(claims(answer)).toBe(false);
  });
});
