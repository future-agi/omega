import { describe, expect, it } from "vitest";
import { describeApprovalFactor } from "./approval-risk-gloss.js";
import {
  applyPendingConfirmationFraming,
  auditMutatingToolForApproval,
  createDefaultChatPreMutationVerifier,
  handleFallbackSlashCommand,
  handleTribunalSlashCommand,
  parseTribunalLaunchArgs,
} from "./prewrite-tribunal-wiring.js";
import { statusTribunalTag } from "./tui/components/StatusBar.js";

describe("CLI PolicyPreMutationVerifier, --tribunal, and --fallback-model wiring", () => {
  it("surfaces pre-write invariant violations for mutating tools before approval", async () => {
    const verifier = createDefaultChatPreMutationVerifier();

    const rootViolation = await auditMutatingToolForApproval(verifier, "file_write", {
      path: "/",
      content: "bad",
    });
    expect(rootViolation?.allowed).toBe(false);
    expect(rootViolation?.reason).toContain("non-empty-target-path");

    const okWrite = await auditMutatingToolForApproval(verifier, "file_write", {
      path: "src/app.ts",
      content: "export const ok = true;\n",
    });
    expect(okWrite?.allowed).toBe(true);

    const readOnly = await auditMutatingToolForApproval(verifier, "file_read", { path: "/" });
    expect(readOnly).toBeUndefined();

    expect(describeApprovalFactor("policy_prewrite_invariant")).toContain("pre-mutation");
  });

  it("applies pending-execution framing to confirmation-gated replies without mutating benign replies", () => {
    const proposal =
      "Here are the proposed changes for order #W420 ($19.99). Would you like me to proceed?";
    const framed = applyPendingConfirmationFraming(proposal, { hasToolEvidence: true });
    expect(framed).toContain("No change has been submitted yet");

    const benign = "Your order #W420 is currently in transit.";
    expect(applyPendingConfirmationFraming(benign, { hasToolEvidence: true })).toBe(benign);
  });

  it("parses 2-lead and 3-lead --tribunal and --fallback-model launch flags cleanly", () => {
    const twoLead = parseTribunalLaunchArgs([
      "--tribunal",
      "claude-opus-5-5,gpt-6.3-astra,claude-opus-5-6",
      "--fallback-model",
      "gpt-6.3-astra",
      "hello",
    ]);
    expect(twoLead.error).toBeUndefined();
    expect(twoLead.tribunalLeads).toEqual(["claude-opus-5-5", "gpt-6.3-astra"]);
    expect(twoLead.tribunalAdjudicator).toBe("claude-opus-5-6");
    expect(twoLead.fallbackModel).toBe("gpt-6.3-astra");
    expect(twoLead.strippedArgs).toEqual(["hello"]);

    const threeLead = parseTribunalLaunchArgs([
      "--tribunal=claude-opus-5-5,gpt-6.3-astra,gemini-4-hydrogen,claude-opus-5-6",
    ]);
    expect(threeLead.error).toBeUndefined();
    expect(threeLead.tribunalLeads).toEqual([
      "claude-opus-5-5",
      "gpt-6.3-astra",
      "gemini-4-hydrogen",
    ]);
    expect(threeLead.tribunalAdjudicator).toBe("claude-opus-5-6");

    const invalid = parseTribunalLaunchArgs(["--tribunal", "only-one-model"]);
    expect(invalid.error).toContain("2 to 4 comma-separated models");
  });

  it("toggles /tribunal and /fallback mid-session and renders the StatusBar tribunal chip", () => {
    const on = handleTribunalSlashCommand("claude,gpt,gemini,claude-judge", {});
    expect(on.nextState.tribunalSpec).toBe("claude,gpt,gemini,claude-judge");
    expect(on.message).toContain("Tribunal ON");

    expect(statusTribunalTag({ tribunal: on.nextState.tribunalSpec })).toBe("⚖ tribunal");
    expect(statusTribunalTag({ tribunal: undefined })).toBeUndefined();

    const off = handleTribunalSlashCommand("off", on.nextState);
    expect(off.nextState.tribunalSpec).toBeUndefined();
    expect(off.message).toContain("Tribunal OFF");

    const fbOn = handleFallbackSlashCommand("gpt-6.3-astra", {});
    expect(fbOn.nextState.fallbackModel).toBe("gpt-6.3-astra");
    const fbOff = handleFallbackSlashCommand("off", fbOn.nextState);
    expect(fbOff.nextState.fallbackModel).toBeUndefined();
  });
});
