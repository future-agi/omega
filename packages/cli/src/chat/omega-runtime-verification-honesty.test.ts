/**
 * WA-A8-001 — the chat surface must not report "verified" for a turn nothing verified.
 *
 * `createChatModelSkepticVerifier` short-circuits twice: under the offline echo stub (no model, so no
 * judgement is possible) and on a conversational turn (no contract to verify against). Both returned
 * `{verdict:"uncertain", accept:true}` with NO `verificationUnavailable`, and the runtime keys its
 * receipt off exactly that field — so the accepted-verdict branch recorded
 * `adversarialVerification: {status: "verified"}` for a run in which the verifier was never consulted.
 *
 * These tests assert the RECEIPT a consumer reads (`RunOutput.metadata.adversarialVerification`), not
 * the verifier's return shape, because the shape only matters for what the runtime does with it.
 */
import {
  EchoModelProvider,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  adversarialVerificationAbstentionClaim,
  type ToolApprovalHandler,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { createChatOmegaRuntime, OFFLINE_ECHO_PROVIDER_ID } from "./omega-runtime.js";

const approveTool: ToolApprovalHandler = async () => ({ approved: true });

async function runChatTurn(input: string): Promise<Record<string, unknown> | undefined> {
  const provider = new EchoModelProvider();
  const runtime = createChatOmegaRuntime({
    args: [], cfgArgs: [], provider, model: provider.id, tools: [],
    memory: new InMemoryMemoryStore(), approveTool,
    sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(), isTty: true, json: false, io: {},
  });
  const output = await runtime.app.runtime.run(
    { id: "probe", name: "Probe", instructions: "respond briefly", model: provider.id, sandbox: { mode: "none" } },
    { input }
  );
  return output.metadata?.adversarialVerification as Record<string, unknown> | undefined;
}

describe("chat verification honesty", () => {
  it("pins the echo stub as the provider the short-circuit keys on", () => {
    expect(new EchoModelProvider().id).toBe(OFFLINE_ECHO_PROVIDER_ID);
  });

  it("records ABSTAINED, not verified, for an echo-backed task-shaped turn", async () => {
    // Task-shaped on purpose: the conversational short-circuit must NOT be what produces this
    // abstention, or the two causes would be indistinguishable in the receipt.
    const receipt = await runChatTurn("Write the file report.txt containing the release posture summary.");
    expect(receipt).toBeDefined();
    expect(receipt?.status).toBe("abstained");
    expect(receipt?.capability).toBe("verifier_judgement");
    expect(String(receipt?.claim)).toContain("UNVERIFIED");
  }, 30000);

  it("records ABSTAINED for a conversational turn", async () => {
    const receipt = await runChatTurn("what's the weather in Oakland?");
    expect(receipt).toBeDefined();
    expect(receipt?.status).toBe("abstained");
    expect(String(receipt?.claim)).toContain("UNVERIFIED");
  }, 30000);

  it("never leaves an echo chat turn claiming verification happened", async () => {
    for (const input of ["hello there", "Add a retry wrapper to api.ts and run the tests."]) {
      const receipt = await runChatTurn(input);
      expect(receipt?.status).not.toBe("verified");
    }
  }, 60000);

  it("has plain-language wording for the new capability", () => {
    const claim = adversarialVerificationAbstentionClaim("verifiable_contract");
    expect(claim).toContain("ABSTAINED");
    expect(claim).toContain("UNVERIFIED");
    expect(claim).toContain("no contract");
  });
});
