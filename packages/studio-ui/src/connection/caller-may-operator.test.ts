// Deploying, stopping the deployment, opening an agent's code and trying a call are the server operator's alone: no role may do
// them, so their refusal is worded as the operator's, not the role's, wherever it is said (a control's reason or a 403 on the attempt).
// Sharing, rating, the keyed store and memories are the role's, said as the other refusals are.
import { StudioClientError, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { CALLER_REFUSED_REASON, isRefusalWords, OPERATOR_ONLY_ABILITIES, operatorOnly, refusedOnAttempt } from "./caller-may.js";
import { forgetRefusals } from "./refusals-seen.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
afterEach(() => forgetRefusals());

describe("operator-only abilities", () => {
  it("are the five the operator alone may do", () => {
    expect([...OPERATOR_ONLY_ABILITIES].sort()).toEqual(["calls:try", "deployment:deploy", "deployment:stop", "source:read", "team:add"]);
    expect(operatorOnly("deploy")).toBe("Only the server operator can deploy");
  });
  it("are refused in the operator's words, not the role's", () => {
    expect(CALLER_REFUSED_REASON["deployment:deploy"]).toBe("Only the server operator can deploy");
    expect(CALLER_REFUSED_REASON["deployment:stop"]).toBe("Only the server operator can stop the deployment");
    expect(CALLER_REFUSED_REASON["source:read"]).toBe("Only the server operator can open an agent's code");
    expect(CALLER_REFUSED_REASON["team:add"]).toBe("Only the server operator can add an agent to the team");
    expect(CALLER_REFUSED_REASON["calls:try"]).toBe("Only the server operator can try a call");
  });
  it("a 403 met trying a call is said as the operator's, and reads as a refusal", () => {
    const said = refusedOnAttempt(new StudioClientError(403, "forbidden", "Operator only"), "calls:try", info({ name: "Ada", kind: "user", may: ["run"] }));
    expect(said).toBe("Only the server operator can try a call");
    expect(isRefusalWords(said)).toBe(true);
    expect(isRefusalWords("Only the server operator can deploy. Operator only.")).toBe(true);
  });
});

describe("sharing, rating, the keyed store and memories", () => {
  it("are refused in the role's words", () => {
    expect(CALLER_REFUSED_REASON["shares:create"]).toBe("Your role can't share runs");
    expect(CALLER_REFUSED_REASON["feedback:create"]).toBe("Your role can't rate runs");
    expect(CALLER_REFUSED_REASON["store:write"]).toBe("Your role can't change the keyed store");
    expect(CALLER_REFUSED_REASON["memory:write"]).toBe("Your role can't add or change memories");
  });
});
