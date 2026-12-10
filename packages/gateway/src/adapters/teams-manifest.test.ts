import { describe, expect, it } from "vitest";
import { teamsAppManifest, teamsMessagingEndpoint } from "./teams-manifest.js";

const APP_ID = "01234567-89ab-cdef-0123-456789abcdef";
const developer = {
  name: "Example Developer",
  websiteUrl: "https://developer.example/",
  privacyUrl: "https://developer.example/privacy",
  termsOfUseUrl: "https://developer.example/terms"
};
const input = {
  appId: APP_ID,
  baseUrl: "https://agents.example/",
  entryId: "support-agent",
  name: "Support Agent",
  description: "Answers support questions.",
  developer,
  version: "2.3.4"
};

describe("teamsAppManifest", () => {
  it("generates the complete Teams v1.17 manifest for one deployed bot", () => {
    expect(teamsAppManifest(input)).toEqual({
      $schema: "https://developer.microsoft.com/en-us/json-schemas/teams/v1.17/MicrosoftTeams.schema.json",
      manifestVersion: "1.17",
      version: "2.3.4",
      id: APP_ID,
      developer,
      name: { short: "Support Agent", full: "Support Agent" },
      description: { short: "Answers support questions.", full: "Answers support questions." },
      icons: { color: "color.png", outline: "outline.png" },
      accentColor: "#FFFFFF",
      bots: [{
        botId: APP_ID,
        scopes: ["personal", "team", "groupChat"],
        supportsFiles: false,
        isNotificationOnly: false
      }],
      permissions: ["identity", "messageTeamMembers"],
      validDomains: ["agents.example"]
    });
  });

  it("defaults the version and uses the agent name when description is omitted", () => {
    const { version: _version, description: _description, ...minimal } = input;
    expect(teamsAppManifest(minimal)).toMatchObject({
      version: "1.0.0",
      description: { short: input.name, full: input.name }
    });
  });

  it("accepts case-insensitive GUIDs and preserves the bot registration app ID", () => {
    const appId = APP_ID.toUpperCase();
    expect(teamsAppManifest({ ...input, appId })).toMatchObject({ id: appId, bots: [{ botId: appId }] });
  });

  it("refuses non-GUID app IDs with TypeError", () => {
    for (const appId of ["", "fixture-app", "0123456789abcdef0123456789abcdef", `{${APP_ID}}`,
      "01234567-89ab-cdef-0123-456789abcdeg", `${APP_ID}\n`]) {
      expect(() => teamsAppManifest({ ...input, appId })).toThrow(TypeError);
    }
  });

  it("refuses unsafe or non-absolute base URLs in both helpers with TypeError", () => {
    for (const baseUrl of ["", "/agents", "agents.example", "//agents.example", "http://agents.example",
      "https:agents.example", "https:///agents.example", "https://", "https://agents.example/?q=1",
      "https://agents.example/?", "https://agents.example/#fragment", "https://agents.example/#",
      "https://user@agents.example/", "https://user:credential@agents.example/", "https://@agents.example/",
      " https://agents.example/", "https://agents.example/\n"]) {
      expect(() => teamsAppManifest({ ...input, baseUrl })).toThrow(TypeError);
      expect(() => teamsMessagingEndpoint(baseUrl, input.entryId)).toThrow(TypeError);
    }
  });

  it("refuses entry IDs outside the mount rule in both helpers with TypeError", () => {
    for (const entryId of ["", ".support", "_support", "-support", "support/agent", "support agent",
      "support?agent", "support#agent", "a".repeat(65), "support\n"]) {
      expect(() => teamsAppManifest({ ...input, entryId })).toThrow(TypeError);
      expect(() => teamsMessagingEndpoint(input.baseUrl, entryId)).toThrow(TypeError);
    }
    for (const entryId of ["a", "A_1.b-c", "a".repeat(64)]) {
      expect(() => teamsAppManifest({ ...input, entryId })).not.toThrow();
      expect(teamsMessagingEndpoint(input.baseUrl, entryId)).toBe(`https://agents.example/channels/teams/${entryId}`);
    }
  });

  it("requires HTTPS for every developer URL with TypeError", () => {
    for (const field of ["websiteUrl", "privacyUrl", "termsOfUseUrl"] as const) {
      for (const url of ["http://developer.example/", "/privacy", "not a URL", "https:developer.example"]) {
        expect(() => teamsAppManifest({ ...input, developer: { ...developer, [field]: url } })).toThrow(TypeError);
      }
    }
    expect(teamsAppManifest({ ...input, developer: { ...developer, websiteUrl: "https://developer.example/?source=teams#about" } }))
      .toMatchObject({ developer: { websiteUrl: "https://developer.example/?source=teams#about" } });
  });

  it("refuses versions other than three numeric components with TypeError", () => {
    for (const version of ["", "1", "1.0", "v1.0.0", "1.0.0-beta", "1.0.0.0", "1.0.x", "1.0.0\n"]) {
      expect(() => teamsAppManifest({ ...input, version })).toThrow(TypeError);
    }
  });

  it("strips control characters before clipping display names and descriptions", () => {
    const name = `\u0000${"N".repeat(29)}\n${"N".repeat(80)}\u007f`;
    const description = `\u0085${"D".repeat(79)}\r\t${"D".repeat(4000)}\u009f`;
    expect(teamsAppManifest({ ...input, name, description, developer: { ...developer, name: "Example\nDeveloper" } }))
      .toMatchObject({
        name: { short: "N".repeat(30), full: "N".repeat(100) },
        description: { short: "D".repeat(80), full: "D".repeat(4000) },
        developer: { name: "ExampleDeveloper" }
      });
  });

  it("clips Unicode text without splitting characters", () => {
    expect(teamsAppManifest({ ...input, name: "\u{10400}".repeat(101), description: "\u{10400}".repeat(4001) })).toMatchObject({
      name: { short: "\u{10400}".repeat(30), full: "\u{10400}".repeat(100) },
      description: { short: "\u{10400}".repeat(80), full: "\u{10400}".repeat(4000) }
    });
  });

  it("deduplicates scopes in canonical order without mutating the input", () => {
    const scopes = Object.freeze(["groupChat", "personal", "groupChat", "team", "personal"] as const);
    const manifest = teamsAppManifest({ ...input, scopes });
    expect(manifest).toMatchObject({ bots: [{ scopes: ["personal", "team", "groupChat"] }] });
    expect(scopes).toEqual(["groupChat", "personal", "groupChat", "team", "personal"]);
    expect(teamsAppManifest({ ...input, scopes: ["groupChat", "team", "groupChat"] }))
      .toMatchObject({ bots: [{ scopes: ["team", "groupChat"] }] });
    expect(teamsAppManifest({ ...input, scopes: [] })).toMatchObject({ bots: [{ scopes: [] }] });
  });

  it("keeps manifest v1.17 schema bounds: developer name 32, developer URLs 2048, semver version 256", () => {
    expect((teamsAppManifest({ ...input, developer: { ...developer, name: "D".repeat(33) } }).developer as { name: string }).name)
      .toBe("D".repeat(32));
    for (const field of ["websiteUrl", "privacyUrl", "termsOfUseUrl"] as const) {
      const ok = "https://developer.example/" + "x".repeat(2048 - "https://developer.example/".length);
      expect(teamsAppManifest({ ...input, developer: { ...developer, [field]: ok } })).toMatchObject({ developer: { [field]: ok } });
      expect(() => teamsAppManifest({ ...input, developer: { ...developer, [field]: ok + "x" } })).toThrow(TypeError);
    }
    for (const version of ["01.0.0", "1.00.0", "1.0.01", "1".repeat(253) + ".0.0"]) {
      expect(() => teamsAppManifest({ ...input, version })).toThrow(TypeError);
    }
    expect(teamsAppManifest({ ...input, version: "10.0.0" }).version).toBe("10.0.0");
  });

  it("uses only the parsed base host for validDomains, including a non-default port", () => {
    expect(teamsAppManifest({ ...input, baseUrl: "https://AGENTS.example:8443/prefix/" }).validDomains)
      .toEqual(["agents.example:8443"]);
  });
});

describe("teamsMessagingEndpoint", () => {
  it("returns the Azure Bot messaging endpoint separately from the app manifest", () => {
    expect(teamsMessagingEndpoint(input.baseUrl, input.entryId)).toBe("https://agents.example/channels/teams/support-agent");
    expect(teamsMessagingEndpoint("https://agents.example", input.entryId)).toBe("https://agents.example/channels/teams/support-agent");
    expect(teamsAppManifest(input)).not.toHaveProperty("messagingEndpoint");
  });

  it("preserves a base path and port and trims exactly one trailing slash", () => {
    expect(teamsMessagingEndpoint("https://agents.example:8443/proxy/", "A_1.b-c"))
      .toBe("https://agents.example:8443/proxy/channels/teams/A_1.b-c");
    expect(teamsMessagingEndpoint("https://agents.example/proxy//", "support"))
      .toBe("https://agents.example/proxy//channels/teams/support");
  });
});
