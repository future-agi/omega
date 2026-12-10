import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { listLook } from "./RunMark.js";

const view = (steps: unknown[]) => ({ steps }) as unknown as StudioRunView;
const rejected = view([{ nodeId: "gate", status: "failed", metadata: { failure: "approval_rejected", approvalId: "a1" } }]);

describe("a run's mark in the conversations list", () => {
  it("says Rejected for a run an approval's rejection ended, not Failed", () => {
    expect(listLook("failed", rejected).word).toBe("Rejected");
  });
  it("says Failed for a run that failed for another reason, and keeps every other status's word", () => {
    expect(listLook("failed", view([{ nodeId: "x", status: "failed", metadata: { failure: "error" } }])).word).toBe("Failed");
    expect(listLook("failed", undefined).word).toBe("Failed");
    expect(listLook("succeeded", rejected).word).toBe("Done");
  });
});
