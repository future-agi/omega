import { describe, expect, it, vi } from "vitest";
import type { RunInput } from "./types.js";
import { runtimeSessionId, withInternalWorkflowSession } from "./workflow-session-admission.js";

const sessionId = "workflow_child_session_fixture";
const rejected = (input: RunInput) => expect(() => runtimeSessionId(input)).toThrow(/reserved/i);

describe("opaque workflow session admission", () => {
  it("survives asynchronous forwarding but consumes exactly once across compatible copies", async () => {
    vi.resetModules();
    const receiver = await import("./workflow-session-admission.js");
    expect(receiver.runtimeSessionId).not.toBe(runtimeSessionId);
    const input = { input: "fixture", sessionId };
    await withInternalWorkflowSession(input, sessionId, async () => {
      await Promise.resolve();
      expect(receiver.runtimeSessionId(input)).toBe(sessionId);
      rejected(input);
      expect(() => receiver.runtimeSessionId(input)).toThrow(/reserved/i);
    });
    rejected(input);
  });

  it("admits only the exact input and session, not copied fields, metadata or a flag", async () => {
    const input = { input: "fixture", sessionId };
    await withInternalWorkflowSession(input, sessionId, async () => {
      rejected({ ...input });
      rejected(JSON.parse(JSON.stringify(input)) as RunInput);
      rejected({ ...input, metadata: { internalWorkflowSession: true, sessionId } });
      rejected(Object.assign({ ...input }, { internalWorkflowSession: true }));
      expect(runtimeSessionId(input)).toBe(sessionId);
      rejected(input);
    });
    await withInternalWorkflowSession(input, `${sessionId}_different`, async () => { rejected(input); });
    rejected(input);
  });

  it.each(["resolve", "reject"] as const)("cleans up an unconsumed admission when a wrapper %s settles", async (mode) => {
    const input = { input: "fixture", sessionId };
    const error = new Error("wrapper stopped before forwarding");
    const result = withInternalWorkflowSession(input, sessionId, async () => {
      await Promise.resolve();
      if (mode === "reject") throw error;
      return "no forwarding";
    });
    if (mode === "reject") await expect(result).rejects.toBe(error);
    else expect(await result).toBe("no forwarding");
    rejected(input);
  });
});
