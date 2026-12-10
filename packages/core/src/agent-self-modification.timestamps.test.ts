import { describe, expect, it } from "vitest";
import { proposeAgentSpecModification } from "./agent-self-modification.js";
import type { AgentSpec } from "./types.js";

/**
 * W-064: the module headers used to say "pure / no clock". `proposeAgentSpecModification` reads the
 * clock for `proposedAt` when the caller omits it; the fingerprint never depends on it.
 */
describe("self-modification timestamps (W-064)", () => {
  const spec: AgentSpec = { id: "agent_timestamps", name: "Timestamps", instructions: "Answer.", model: "echo" };

  it("uses a supplied proposedAt verbatim and stamps the current time when it is omitted", () => {
    const supplied = proposeAgentSpecModification(spec, {}, {}, { proposedAt: "2026-01-01T00:00:00.000Z" });
    expect(supplied.proposedAt).toBe("2026-01-01T00:00:00.000Z");

    const before = Date.now();
    const stamped = proposeAgentSpecModification(spec, {}, {});
    const after = Date.now();
    const at = Date.parse(stamped.proposedAt);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(after);

    expect(stamped.fingerprint).toBe(supplied.fingerprint);
  });
});
