import { describe, expect, it } from "vitest";
import { slackAppManifest } from "./slack-manifest.js";

const input = { baseUrl: "https://agents.example.test", entryId: "support.v1", name: "Support agent" };

describe("slackAppManifest", () => {
  it("returns the complete per-agent Slack App Manifest with minimal sorted scopes", () => {
    expect(slackAppManifest({ ...input, description: "Customer support agent" })).toEqual({
      display_information: { name: "Support agent", description: "Customer support agent" },
      features: { bot_user: { display_name: "Support agent", always_online: false } },
      oauth_config: {
        scopes: { bot: ["app_mentions:read", "channels:history", "chat:write", "chat:write.customize", "files:read", "files:write", "im:history", "reactions:write"] }
      },
      settings: {
        event_subscriptions: {
          request_url: "https://agents.example.test/channels/slack/support.v1",
          bot_events: ["app_mention", "message.channels", "message.im"]
        },
        interactivity: {
          is_enabled: true,
          request_url: "https://agents.example.test/channels/slack/support.v1/interactions"
        },
        org_deploy_enabled: false,
        socket_mode_enabled: false,
        token_rotation_enabled: false
      }
    });
  });

  it.each([
    ["https://agents.example.test/", "https://agents.example.test"],
    ["https://agents.example.test/proxy/", "https://agents.example.test/proxy"],
    ["https://agents.example.test/proxy//", "https://agents.example.test/proxy/"]
  ])("trims one trailing slash from %s and preserves a base path", (baseUrl, expected) => {
    expect(slackAppManifest({ ...input, baseUrl })).toMatchObject({
      settings: {
        event_subscriptions: { request_url: `${expected}/channels/slack/support.v1` },
        interactivity: { request_url: `${expected}/channels/slack/support.v1/interactions` }
      }
    });
  });

  it.each([
    "http://agents.example.test",
    "/relative",
    "not a URL",
    "https:agents.example.test",
    "https://agents.example.test?mode=bot",
    "https://agents.example.test?",
    "https://agents.example.test#install",
    "https://agents.example.test#",
    "https://user:pass@agents.example.test",
    "https://user@agents.example.test",
    "https://:pass@agents.example.test"
  ])("rejects invalid baseUrl %s with TypeError", (baseUrl) => {
    expect(() => slackAppManifest({ ...input, baseUrl })).toThrow(TypeError);
  });

  it.each(["", "_agent", "a/b", "agent?x", "agent\nx", "support\n", "support\r", "a".repeat(65)])(
    "rejects invalid entryId %j with TypeError", (entryId) => {
      expect(() => slackAppManifest({ ...input, entryId })).toThrow(TypeError);
    }
  );

  it.each(["Agent_2.v1-live", "a".repeat(64)])("accepts mount-compatible entryId %s", (entryId) => {
    expect(slackAppManifest({ ...input, entryId })).toMatchObject({
      settings: { event_subscriptions: { request_url: `${input.baseUrl}/channels/slack/${entryId}` } }
    });
  });

  it("strips control characters before clipping both names to 35 characters", () => {
    const name = `\u0000\u001f\t\n${"A".repeat(20)}\u007f\u0085\u009f${"B".repeat(20)}`;
    const expected = "A".repeat(20) + "B".repeat(15);
    expect(slackAppManifest({ ...input, name })).toMatchObject({
      display_information: { name: expected },
      features: { bot_user: { display_name: expected, always_online: false } }
    });
  });

  it("clips the optional description to 140 characters", () => {
    expect(slackAppManifest({ ...input, description: "d".repeat(150) })).toMatchObject({
      display_information: { description: "d".repeat(140) }
    });
  });

  it("clips Unicode names and descriptions without splitting characters", () => {
    expect(slackAppManifest({ ...input, name: "\u{1f680}".repeat(36), description: "\u{1f680}".repeat(141) })).toMatchObject({
      display_information: { name: "\u{1f680}".repeat(35), description: "\u{1f680}".repeat(140) },
      features: { bot_user: { display_name: "\u{1f680}".repeat(35) } }
    });
  });

  it.each(["", "   ", "\n\t\u0000", "\u007f\u0085"])("refuses a name that is empty after control stripping (%j)", (name) => {
    expect(() => slackAppManifest({ ...input, name })).toThrow(TypeError);
  });

  it("omits a description when none is supplied", () => {
    expect(slackAppManifest(input).display_information).toEqual({ name: "Support agent" });
  });

  it("removes DM events and scopes when directMessages is false", () => {
    expect(slackAppManifest({ ...input, directMessages: false })).toMatchObject({
      oauth_config: { scopes: { bot: ["app_mentions:read", "channels:history", "chat:write", "chat:write.customize", "files:read", "files:write", "reactions:write"] } },
      settings: {
        event_subscriptions: { bot_events: ["app_mention", "message.channels"] },
        interactivity: { is_enabled: true, request_url: `${input.baseUrl}/channels/slack/support.v1/interactions` }
      }
    });
  });

  it("disables interactivity without changing events or scopes when approvals is false", () => {
    const manifest = slackAppManifest({ ...input, approvals: false });
    expect(manifest).toMatchObject({
      oauth_config: { scopes: { bot: ["app_mentions:read", "channels:history", "chat:write", "chat:write.customize", "files:read", "files:write", "im:history", "reactions:write"] } },
      settings: { event_subscriptions: { bot_events: ["app_mention", "message.channels", "message.im"] } }
    });
    expect((manifest.settings as Record<string, unknown>).interactivity).toEqual({ is_enabled: false });
  });

  it("leaves reactions:write out when indicators is false", () => {
    expect(slackAppManifest({ ...input, indicators: false })).toMatchObject({
      oauth_config: { scopes: { bot: ["app_mentions:read", "channels:history", "chat:write", "chat:write.customize", "files:read", "files:write", "im:history"] } }
    });
  });

  it("treats explicit true options like their enabled defaults", () => {
    expect(slackAppManifest({ ...input, approvals: true, directMessages: true, indicators: true })).toEqual(slackAppManifest(input));
  });

  it("serializes no credential-like string values while allowing setting key names", () => {
    const values: string[] = [];
    const json = JSON.stringify(slackAppManifest(input), (_key, value: unknown) => {
      if (typeof value === "string") values.push(value);
      return value;
    });
    expect(json).toContain('"token_rotation_enabled":false');
    expect(JSON.stringify(values)).not.toMatch(/xoxb|secret|token/i);
  });
});
