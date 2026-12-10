import { describe, expect, it } from "vitest";
// Through the package entry point: the generator is part of the public surface.
import { gmailPushManifest, isGmailWatchTopicName } from "../index.js";

const input = {
  url: "https://agents.example/channels/gmail/greet",
  topic: "projects/mail-agent-123/topics/gmail-inbox",
  pushServiceAccount: "gmail-push@mail-agent-123.iam.gserviceaccount.com"
};

describe("gmailPushManifest", () => {
  it("gmailPushManifest returns the topic, publisher grant, push subscription and serve fields", () => {
    expect(typeof gmailPushManifest).toBe("function");
    expect(gmailPushManifest({ ...input, audience: "omega-gmail-greet" })).toEqual({
      watchTopic: "projects/mail-agent-123/topics/gmail-inbox",
      publisherGrant: {
        topic: "projects/mail-agent-123/topics/gmail-inbox",
        member: "serviceAccount:gmail-api-push@system.gserviceaccount.com",
        role: "roles/pubsub.publisher"
      },
      pushSubscription: {
        name: "projects/mail-agent-123/subscriptions/omega-gmail-greet",
        topic: "projects/mail-agent-123/topics/gmail-inbox",
        pushEndpoint: "https://agents.example/channels/gmail/greet",
        oidcToken: { serviceAccountEmail: "gmail-push@mail-agent-123.iam.gserviceaccount.com", audience: "omega-gmail-greet" }
      },
      serveOptions: {
        channelsConfig: "gmail",
        entry: {
          deploymentId: "<deployment id>",
          entryId: "greet",
          address: "<mailbox address>",
          pushAudience: "omega-gmail-greet",
          pushServiceAccount: "gmail-push@mail-agent-123.iam.gserviceaccount.com",
          watchTopic: "projects/mail-agent-123/topics/gmail-inbox",
          allowedSenders: [],
          clientIdRef: { env: "<variable holding the OAuth client id>" },
          clientSecretRef: { env: "<variable holding the OAuth client secret>" },
          refreshTokenRef: { env: "<variable holding the refresh token>" }
        },
        required: ["deploymentId", "entryId", "address", "pushAudience", "pushServiceAccount", "allowedSenders", "clientIdRef", "clientSecretRef", "refreshTokenRef"]
      }
    });
    // The topic it hands to the channel is one the watch itself accepts.
    expect(isGmailWatchTopicName((gmailPushManifest(input) as { watchTopic: string }).watchTopic)).toBe(true);
    // A path prefix in front of the mount route is kept in the endpoint; the entry id is its last segment.
    const prefixed = gmailPushManifest({ ...input, url: "https://agents.example/eu/channels/gmail/support.bot" }) as {
      pushSubscription: { pushEndpoint: string; name: string }; serveOptions: { entry: { entryId: string } };
    };
    expect(prefixed.pushSubscription.pushEndpoint).toBe("https://agents.example/eu/channels/gmail/support.bot");
    expect(prefixed.pushSubscription.name).toBe("projects/mail-agent-123/subscriptions/omega-gmail-support.bot");
    expect(prefixed.serveOptions.entry.entryId).toBe("support.bot");
  });

  it("refuses a non-HTTPS url, a url with a query, a bad topic name and a malformed service account", () => {
    expect(typeof gmailPushManifest).toBe("function");
    const urlError = /^url must be an absolute HTTPS URL without query, fragment or credentials$/;
    const routeError = /^url path must end in \/channels\/gmail\/<entryId> with a mount-compatible entry id$/;
    const topicError = /^topic must be a full Pub\/Sub topic name, projects\/<project-id>\/topics\/<topic-id>$/;
    const accountError = /^push service account must be one email address$/;
    const refused: Array<[Partial<typeof input> & { audience?: string }, RegExp]> = [
      [{ url: "http://agents.example/channels/gmail/greet" }, urlError],
      [{ url: "https://agents.example/channels/gmail/greet?x=1" }, urlError],
      [{ url: "https://agents.example/channels/gmail/greet#frag" }, urlError],
      [{ url: "https://user:pw@agents.example/channels/gmail/greet" }, urlError],
      [{ url: "https://agents.example/channels/gmail/gr eet" }, urlError],
      [{ url: "not a url" }, urlError],
      [{ url: "https://agents.example/channels/slack/greet" }, routeError],
      [{ url: "https://agents.example/channels/gmail/" }, routeError],
      [{ url: "https://agents.example/channels/gmail/greet/" }, routeError],
      [{ url: "https://agents.example/channels/gmail/-greet" }, routeError],
      [{ url: "https://agents.example/channels/gmail/x/../greet" }, routeError],
      [{ url: "https://agents.example/channels/gmail/%67reet" }, routeError],
      [{ url: `https://agents.example/channels/gmail/${"a".repeat(65)}` }, routeError],
      [{ topic: "gmail-inbox" }, topicError],
      [{ topic: "projects/mail-agent-123/topics/gmail-inbox\n" }, topicError],
      [{ topic: "projects/Mail/topics/gmail-inbox" }, topicError],
      [{ pushServiceAccount: "not-an-email" }, accountError],
      [{ pushServiceAccount: "a@b.example,c@d.example" }, accountError],
      [{ pushServiceAccount: "push@agents.example\n" }, accountError],
      [{ pushServiceAccount: "push @agents.example" }, accountError],
      [{ audience: "" }, /^audience must be non-empty text without control characters$/],
      [{ audience: "aud\r\nience" }, /^audience must be non-empty text without control characters$/]
    ];
    for (const [override, message] of refused) {
      expect(() => gmailPushManifest({ ...input, ...override }), JSON.stringify(override)).toThrow(TypeError);
      expect(() => gmailPushManifest({ ...input, ...override }), JSON.stringify(override)).toThrow(message);
    }
  });

  it("refuses a url that is not a string or that carries an empty userinfo", () => {
    const urlError = /^url must be an absolute HTTPS URL without query, fragment or credentials$/;
    // A URL object parses like its text but is not the string the endpoint is printed from.
    const refused: unknown[] = [
      new URL(input.url),
      "https://:@agents.example/channels/gmail/greet",
      "https://@agents.example/channels/gmail/greet"
    ];
    for (const url of refused) {
      expect(() => gmailPushManifest({ ...input, url: url as string }), String(url)).toThrow(TypeError);
      expect(() => gmailPushManifest({ ...input, url: url as string }), String(url)).toThrow(urlError);
    }
    // An "@" in the path is not userinfo.
    const atInPath = gmailPushManifest({ ...input, url: "https://agents.example/a@b/channels/gmail/greet" }) as {
      pushSubscription: { pushEndpoint: string };
    };
    expect(atInPath.pushSubscription.pushEndpoint).toBe("https://agents.example/a@b/channels/gmail/greet");
  });

  it("audience defaults to the push url", () => {
    const manifest = gmailPushManifest(input) as {
      pushSubscription: { oidcToken: { audience: string } }; serveOptions: { entry: { pushAudience: string } };
    };
    expect(manifest.pushSubscription.oidcToken.audience).toBe("https://agents.example/channels/gmail/greet");
    expect(manifest.serveOptions.entry.pushAudience).toBe("https://agents.example/channels/gmail/greet");
  });
});
