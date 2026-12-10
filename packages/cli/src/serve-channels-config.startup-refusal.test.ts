import { describe, expect, it } from "vitest";
import { serveChannelStartupRefusal, type ServeChannelsConfig } from "./serve-channels-config.js";

// Lens #6699 P2: only a channel's own fixed refusal, for a kind the file holds, maps to the exit-2 config hint; any other
// startup failure (plain or inside a managed revision's activation error) maps to nothing, so it keeps exit 1 and no hint.
// The managed path recognises its error by class name (agent-server does not export the class), so a local class stands in.
class RevisionActivationError extends Error {
  constructor(cause?: unknown) { super("Activation failed before admission commit", cause === undefined ? undefined : { cause }); }
}
const config = (...kinds: string[]) => Object.fromEntries(kinds.map((kind) => [kind, [{}]])) as unknown as ServeChannelsConfig;

describe("serveChannelStartupRefusal", () => {
  it("maps a channel's fixed refusal, plain or as the activation error's cause, for a kind the file holds", () => {
    for (const error of [new Error("Slack channel operation failed"), new RevisionActivationError(new Error("Slack channel operation failed"))]) {
      expect(serveChannelStartupRefusal(config("slack", "gmail"), error)).toMatch(/^--channels-config: the Slack channel refused an entry: check that/);
    }
    expect(serveChannelStartupRefusal(config("gmail", "slack"), new Error("Gmail channel operation failed"))).toMatch(/^--channels-config: the Gmail channel/);
  });

  it("maps nothing for any other startup failure, so the caller keeps exit 1 and prints no config hint", () => {
    const others: unknown[] = [
      new Error("listen EADDRINUSE: address already in use 127.0.0.1:8080"),
      new RevisionActivationError(new Error("listen EADDRINUSE: address already in use 127.0.0.1:8080")),
      new RevisionActivationError(),
      new Error("Slack channel operation failed: extra"),
      new TypeError("Slack channel operation failed "),
      "Slack channel operation failed",
      { message: "Slack channel operation failed" },
      undefined
    ];
    for (const error of others) expect(serveChannelStartupRefusal(config("slack"), error)).toBeUndefined();
  });

  it("maps nothing when the refusing kind is not in the file", () => {
    expect(serveChannelStartupRefusal(config("gmail"), new Error("Slack channel operation failed"))).toBeUndefined();
    expect(serveChannelStartupRefusal(config("gmail"), new RevisionActivationError(new Error("Slack channel operation failed")))).toBeUndefined();
  });

  it("maps nothing for an error that only carries the refusal deeper than one level", () => {
    const nested = new RevisionActivationError(new Error("wrapper", { cause: new Error("Slack channel operation failed") }));
    expect(serveChannelStartupRefusal(config("slack"), nested)).toBeUndefined();
  });
});
