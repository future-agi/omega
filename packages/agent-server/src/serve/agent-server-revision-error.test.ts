import { describe, expect, it } from "vitest";
import { RevisionActivationError } from "./agent-server-revision.js";

// Lens #6697 P2: the activation error must not carry an arbitrary startup failure (its message or stack can hold paths, URLs
// or provider text) to wherever the host prints it. It keeps only a channel's own fixed refusal, as a fresh value-free Error.
describe("RevisionActivationError cause", () => {
  it.each(["Gmail", "Slack", "Teams", "Telegram", "WhatsApp"])("keeps the %s channel's fixed refusal as a fresh error", (kind) => {
    const original = new Error(`${kind} channel operation failed`);
    const error = new RevisionActivationError(undefined, original);
    const cause = Object.getOwnPropertyDescriptor(error, "cause")?.value;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toBe(`${kind} channel operation failed`);
    expect(cause).not.toBe(original);
  });

  it("drops any other failure, so no message or stack from it travels with the activation error", () => {
    const secret = "marker-q7z-not-secret /home/alice/.config/omega";
    for (const original of [new Error(secret), new TypeError(secret), Object.assign(new Error("Slack channel operation failed"), { extra: secret }),
      new Error("Slack channel operation failed: " + secret), "Slack channel operation failed", { message: "Slack channel operation failed" }]) {
      const error = new RevisionActivationError(3, original);
      const cause = Object.getOwnPropertyDescriptor(error, "cause")?.value;
      if (cause !== undefined) expect((cause as Error).message).toBe("Slack channel operation failed");
      expect(JSON.stringify(Object.getOwnPropertyDescriptors(error))).not.toContain("marker-q7z");
      expect(String((cause as Error | undefined)?.stack ?? "")).not.toContain("marker-q7z");
    }
    expect(Object.hasOwn(new RevisionActivationError(3, new Error(secret)), "cause")).toBe(false);
  });
});
