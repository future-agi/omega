/**
 * Lead ruling 214 (port round 4b, N2): an unattended surface's reduced-trust refusal carries ONE way-out field, `hint`,
 * whose value is one of two codes. With no `hint`, every refusal names REDUCED_TRUST_WAY_OUT (the trust-directory
 * command at a terminal, or `omega chat`); a caller that passes RE_DECIDE_WITH_OMEGA_CHAT gets that code in every
 * refusal instead: the non-read refusal, the network-read refusal and the "own read-only claim does not count" one.
 */
import { describe, expect, it } from "vitest";
import { withBuiltInToolIdentity, type ToolAnnotations, type ToolApprovalRequest } from "@omega/core";
import { RE_DECIDE_WITH_OMEGA_CHAT, REDUCED_TRUST_WAY_OUT, unattendedReducedTrustDecision } from "./unattended-trust-gate.js";
import { createWebApprovalHandler } from "../web-approval-gate.js";

const request = (toolName: string, annotations: ToolAnnotations): ToolApprovalRequest =>
  ({ id: "a1", toolName, callId: "c1", arguments: {}, reason: "test", annotations }) as ToolApprovalRequest;

const cases: ReadonlyArray<{ readonly what: string; readonly call: ToolApprovalRequest }> = [
  { what: "a tool that is not a read", call: request("file_write", withBuiltInToolIdentity("file_write", { readOnly: false, risk: "high" })) },
  { what: "a read that reaches the network", call: request("fetch_url", withBuiltInToolIdentity("fetch_url", { readOnly: true, openWorld: true, risk: "high" })) },
  { what: "an MCP tool's own read-only claim", call: request("lookup", { readOnly: true, risk: "low", provenance: { kind: "mcp", source: "srv" } }) }
];

describe("each reduced-trust refusal carries the way-out code its surface passed", () => {
  it("the two codes are different texts, each naming a remedy", () => {
    expect(REDUCED_TRUST_WAY_OUT).not.toBe(RE_DECIDE_WITH_OMEGA_CHAT);
    expect(REDUCED_TRUST_WAY_OUT).toContain("omega permissions trust-directory trusted");
    expect(RE_DECIDE_WITH_OMEGA_CHAT).toContain("omega chat");
  });

  for (const { what, call } of cases) {
    it(`${what}: no hint names REDUCED_TRUST_WAY_OUT`, () => {
      const decision = unattendedReducedTrustDecision({ request: call, trustAllowsAutoApprovals: false });
      expect(decision?.approved).toBe(false);
      expect(decision?.reason?.endsWith(REDUCED_TRUST_WAY_OUT)).toBe(true);
      expect(decision?.reason ?? "").not.toContain(RE_DECIDE_WITH_OMEGA_CHAT);
    });
    it(`${what}: hint RE_DECIDE_WITH_OMEGA_CHAT names that code, never the other`, () => {
      const decision = unattendedReducedTrustDecision({ request: call, trustAllowsAutoApprovals: false, hint: RE_DECIDE_WITH_OMEGA_CHAT });
      expect(decision?.approved).toBe(false);
      expect(decision?.reason?.endsWith(RE_DECIDE_WITH_OMEGA_CHAT)).toBe(true);
      expect(decision?.reason ?? "").not.toContain(REDUCED_TRUST_WAY_OUT);
    });
  }

  it("omega web's refusal in a reduced directory names REDUCED_TRUST_WAY_OUT", async () => {
    const gate = createWebApprovalHandler({ trustAllowsAutoApprovals: () => false });
    const decision = await gate(cases[0]!.call);
    expect(decision.approved).toBe(false);
    expect(decision.reason?.endsWith(REDUCED_TRUST_WAY_OUT)).toBe(true);
  });

  it("a trusted directory withholds nothing, whatever the hint", () => {
    expect(unattendedReducedTrustDecision({ request: cases[0]!.call, trustAllowsAutoApprovals: true, hint: RE_DECIDE_WITH_OMEGA_CHAT })).toBeUndefined();
  });
});
