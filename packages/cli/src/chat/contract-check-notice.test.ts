import { describe, expect, it } from "vitest";
import { contractCheckLaunchNotice, createContractCheckWatch } from "./contract-check-notice.js";

const done = (data: Record<string, unknown>) => ({ kind: "model.contract_verify.completed", data });

describe("what a run says about the contract check that was asked for", () => {
  it("names why the check did not check the work, and never repeats what the provider said", () => {
    const watch = createContractCheckWatch({ gateOff: false });
    watch.observe(
      done({
        verdict: "abstain",
        abstainReason: "provider_error",
        summary: "what the vendor said",
      }),
    );
    expect(watch.notice()).toBe(
      "omega chat: the contract check did not check this work: its model call failed. The answer stands as the model gave it.\n",
    );
    const unknown = createContractCheckWatch({ gateOff: false });
    unknown.observe(done({ verdict: "abstain", abstainReason: "constructor" }));
    expect(unknown.notice()).toContain("it could not finish");
  });

  it("says nothing after a verdict, a stop by the person, or a run without a check", () => {
    for (const events of [
      [],
      [{ kind: "model.requested" }],
      [done({ verdict: "pass" })],
      [done({ verdict: "fail" })],
      [done({ verdict: "abstain", abstainReason: "aborted" })],
      [done({ verdict: "abstain", abstainReason: "timeout" }), done({ verdict: "pass" })],
      [done({ verdict: "fail" }), done({ verdict: "abstain", abstainReason: "provider_error" })],
    ]) {
      const watch = createContractCheckWatch({ gateOff: false });
      for (const event of events) watch.observe(event);
      expect(watch.notice()).toBeUndefined();
    }
  });

  it("says that the check did not run when the verify gate is off, from the flag or the saved settings", () => {
    expect(createContractCheckWatch({ gateOff: true }).notice()).toBe(
      "omega chat: the contract check did not run, because the verify gate is off and turns every check off.\n",
    );
  });

  it("says at launch that the flag has no effect in a chat that keeps reading messages", () => {
    expect(contractCheckLaunchNotice({ setting: "on", oneShot: false })).toContain(
      "has no effect in this chat",
    );
    for (const [setting, oneShot] of [
      ["on", true],
      ["off", false],
      [undefined, false],
    ] as const)
      expect(contractCheckLaunchNotice({ setting, oneShot })).toBeUndefined();
  });
});
