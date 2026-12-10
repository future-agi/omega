// `OMEGA_AGENT_LOOP_ORGANS` is no longer advertised on one surface and dead on another.
//
// THE DEFECT: the name was parsed by the managed daemon and read by NOTHING. The hosted product then removed
// it — correctly, because managed has no lean profile for it to select — but it stayed honoured on
// exactly ONE of the three attesting surfaces (the benchmark arm). A knob that works on a third of
// the product is the same lie in a smaller size.
//
// This file pins both halves of the resolution:
//   1. the chat surface now READS it, and `--organs` with it;
//   2. every invocation that exists today behaves exactly as it did.

import { describe, expect, it } from "vitest";

import { resolveChatFlagshipOrgans, resolveChatOrganPosture } from "./omega-runtime.js";

describe("the chat surface honours the one organ-posture knob", () => {
  it("BEHAVIOUR-PRESERVING: with nothing set, the posture is flagship exactly as before", () => {
    for (const args of [[], ["--json"], ["--forge-tools"]]) {
      const resolution = resolveChatOrganPosture({ args, env: {} });
      expect(resolution.posture).toBe("flagship");
      expect(resolution.source).toBe("surface-default");
      expect(resolveChatFlagshipOrgans({ args, env: {} })).toBe(true);
    }
  });

  it("BEHAVIOUR-PRESERVING: --lean still switches organs off and still names itself", () => {
    const resolution = resolveChatOrganPosture({ args: ["--lean"], env: {} });
    expect(resolution.posture).toBe("lean");
    expect(resolution.source).toBe("flag");
    expect(resolution.reason).toContain("--lean");
    expect(resolveChatFlagshipOrgans({ args: ["--lean"], env: {} })).toBe(false);
  });

  it("BEHAVIOUR-PRESERVING: presentation still does not decide cognition", () => {
    // The `isTty && !json` rule is gone and stays gone: `--json` measured a different agent than the
    // product ships, which is how a benchmark number stopped meaning anything.
    expect(resolveChatFlagshipOrgans({ args: [], isTty: false, json: true, env: {} })).toBe(true);
    expect(resolveChatFlagshipOrgans({ args: [], isTty: true, json: false, env: {} })).toBe(true);
  });

  it("NEW: OMEGA_AGENT_LOOP_ORGANS now actually changes what is built", () => {
    const lean = resolveChatOrganPosture({
      args: [],
      env: { OMEGA_AGENT_LOOP_ORGANS: "lean" }
    });
    expect(lean.posture).toBe("lean");
    expect(lean.source).toBe("env");
    expect(lean.reason).toContain("OMEGA_AGENT_LOOP_ORGANS=lean");
    expect(resolveChatFlagshipOrgans({ args: [], env: { OMEGA_AGENT_LOOP_ORGANS: "off" } })).toBe(false);
    expect(resolveChatFlagshipOrgans({ args: [], env: { OMEGA_AGENT_LOOP_ORGANS: "1" } })).toBe(true);
  });

  it("NEW: --organs is honoured, and an explicit flag outranks the env", () => {
    const resolution = resolveChatOrganPosture({
      args: ["--organs=flagship"],
      env: { OMEGA_AGENT_LOOP_ORGANS: "lean" }
    });
    expect(resolution.posture).toBe("flagship");
    expect(resolution.source).toBe("flag");
    expect(resolution.requested).toBe("flagship");
  });

  it("an UNSET or EMPTY variable is 'nobody asked', never 'lean'", () => {
    // Reading blank as lean is precisely how a live knob would silently disarm every surface the
    // moment it went live.
    for (const env of [{}, { OMEGA_AGENT_LOOP_ORGANS: "" }, { OMEGA_AGENT_LOOP_ORGANS: "   " }]) {
      expect(resolveChatOrganPosture({ args: [], env }).posture).toBe("flagship");
      expect(resolveChatOrganPosture({ args: [], env }).source).toBe("surface-default");
    }
  });

  it("REFUSES an unparseable value instead of substituting a posture nobody asked for", () => {
    expect(() =>
      resolveChatOrganPosture({ args: [], env: { OMEGA_AGENT_LOOP_ORGANS: "maybe" } })
    ).toThrow(/not a recognized organ posture/u);
  });
});
