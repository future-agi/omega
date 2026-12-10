import { isGmailWatchTopicName } from "./gmail-watch.js";

// Gmail publishes mailbox changes as this service account, so it needs the Publisher role on the watch topic.
const GMAIL_PUBLISHER = "serviceAccount:gmail-api-push@system.gserviceaccount.com";
// The Gmail mount's route, `/channels/gmail/<entryId>`, at the end of the path; the entry id is the mount's own syntax.
const MOUNT_ROUTE = /\/channels\/gmail\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/;
// One mailbox address, the syntax the Gmail mount checks pushServiceAccount with.
const MAILBOX = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * What Google Cloud and `omega serve` need to deliver one Gmail mailbox to a deployed agent, built offline from the push URL, the Pub/Sub topic and the push service account.
 *
 * It returns the watch topic, the Publisher grant Gmail needs on it, the authenticated push subscription (its OIDC
 * audience defaults to the push URL) and a `--channels-config` entry whose deployment, mailbox, senders and credential
 * variable names are placeholders to fill in. No network or environment access; no credential is read or returned.
 */
export function gmailPushManifest(input: { url: string; topic: string; pushServiceAccount: string; audience?: string }): Record<string, unknown> {
  const { url, topic, pushServiceAccount } = input;
  const audience = Object.hasOwn(input, "audience") ? input.audience : undefined;
  // A URL object parses like its text; only a string is the endpoint printed as given.
  if (typeof url !== "string") {
    throw new TypeError("url must be an absolute HTTPS URL without query, fragment or credentials");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError("url must be an absolute HTTPS URL without query, fragment or credentials");
  }
  // The authority as written: any "@" there is userinfo, even an empty one the parser drops.
  const slash = url.indexOf("/", "https://".length);
  const authority = url.slice("https://".length, slash === -1 ? undefined : slash);
  if (parsed.protocol !== "https:" || !/^https:\/\//i.test(url) || /[\s\\]/.test(url) ||
    parsed.username !== "" || parsed.password !== "" || authority.includes("@") || url.includes("?") || url.includes("#")) {
    throw new TypeError("url must be an absolute HTTPS URL without query, fragment or credentials");
  }
  // The path as written must be the path the server sees: no dot segments or characters the URL parser rewrites.
  const writtenPath = slash === -1 ? "" : url.slice(slash);
  const route = MOUNT_ROUTE.exec(writtenPath);
  const entryId = route?.[1] ?? "";
  // Compare the whole match: JavaScript's $ also accepts a position before a final newline.
  if (writtenPath !== parsed.pathname || route === null || writtenPath.slice(writtenPath.length - route[0].length) !== route[0] || entryId === "") {
    throw new TypeError("url path must end in /channels/gmail/<entryId> with a mount-compatible entry id");
  }
  if (!isGmailWatchTopicName(topic)) {
    throw new TypeError("topic must be a full Pub/Sub topic name, projects/<project-id>/topics/<topic-id>");
  }
  if (typeof pushServiceAccount !== "string" || MAILBOX.exec(pushServiceAccount)?.[0] !== pushServiceAccount) {
    throw new TypeError("push service account must be one email address");
  }
  if (audience !== undefined && (typeof audience !== "string" || audience === "" || CONTROL.exec(audience) !== null)) {
    throw new TypeError("audience must be non-empty text without control characters");
  }
  const pushAudience = audience ?? url;
  const project = topic.slice("projects/".length, topic.indexOf("/topics/"));
  return {
    watchTopic: topic,
    publisherGrant: { topic, member: GMAIL_PUBLISHER, role: "roles/pubsub.publisher" },
    pushSubscription: {
      name: `projects/${project}/subscriptions/omega-gmail-${entryId}`,
      topic,
      pushEndpoint: url,
      oidcToken: { serviceAccountEmail: pushServiceAccount, audience: pushAudience }
    },
    serveOptions: {
      channelsConfig: "gmail",
      entry: {
        deploymentId: "<deployment id>",
        entryId,
        address: "<mailbox address>",
        pushAudience,
        pushServiceAccount,
        watchTopic: topic,
        allowedSenders: [],
        clientIdRef: { env: "<variable holding the OAuth client id>" },
        clientSecretRef: { env: "<variable holding the OAuth client secret>" },
        refreshTokenRef: { env: "<variable holding the refresh token>" }
      },
      required: ["deploymentId", "entryId", "address", "pushAudience", "pushServiceAccount", "allowedSenders", "clientIdRef", "clientSecretRef", "refreshTokenRef"]
    }
  };
}
