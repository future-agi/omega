import { describe, expect, it } from "vitest";
import {
  buildChatRouteCommandPolicy,
  formatChatRouteCommandPolicy
} from "./route-command-policy.js";

describe("route command policy", () => {
  it("separates literal commands from parameterized route-map examples", () => {
    const policy = buildChatRouteCommandPolicy([
      "/setup bootstrap --json",
      "/code <task>",
      "/test [command]",
      "/realtime attach <sessionId> --server <url>"
    ]);

    expect(policy).toEqual({
      protocol: "omega-chat-route-command-policy/v0",
      mode: "mixed",
      literalCommands: ["/setup bootstrap --json"],
      parameterizedCommands: [
        "/code <task>",
        "/test [command]",
        "/realtime attach <sessionId> --server <url>"
      ],
      parameterTokens: ["<task>", "[command]", "<sessionId>", "<url>"],
      runsCommands: false,
      guidance: "fill parameter tokens before running parameterized commands; route maps do not execute commands"
    });
    expect(formatChatRouteCommandPolicy(policy)).toContain("mixed · 1 literal · 3 parameterized · not executed");
  });
});
