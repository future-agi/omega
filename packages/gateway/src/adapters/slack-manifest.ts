/**
 * Generate a Slack App Manifest for one deployed agent without network or environment access.
 * The manifest contains no credentials: Slack supplies the signing secret and bot token after
 * installation. Store those in the environment variables named by signingSecretRef/botTokenRef.
 */
export function slackAppManifest(input: {
  baseUrl: string;
  entryId: string;
  name: string;
  description?: string;
  approvals?: boolean;
  directMessages?: boolean;
  /** Working indicators (a reaction on the triggering message). Defaults to true; adds the `reactions:write` scope. */
  indicators?: boolean;
}): Record<string, unknown> {
  let url: URL;
  try {
    url = new URL(input.baseUrl);
  } catch {
    throw new TypeError("baseUrl must be an absolute HTTPS URL");
  }
  if (url.protocol !== "https:" || !/^https:\/\//i.test(input.baseUrl) || /[\s\\]/.test(input.baseUrl) ||
    url.username !== "" || url.password !== "" || input.baseUrl.includes("?") || input.baseUrl.includes("#")) {
    throw new TypeError("baseUrl must be an absolute HTTPS URL without query, fragment or credentials");
  }
  // Compare the whole match: JavaScript's $ also accepts a position before a final newline.
  if (typeof input.entryId !== "string" || /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.exec(input.entryId)?.[0] !== input.entryId) {
    throw new TypeError("entryId must be a mount-compatible identifier of 1 to 64 characters");
  }

  const clip = (value: string, length: number) => Array.from(value).slice(0, length).join("");
  const name = clip(input.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ""), 35);
  // Slack cannot create an app or bot user without a visible name.
  if (name.trim() === "") throw new TypeError("name must contain visible characters");
  const requestUrl = `${input.baseUrl.replace(/\/$/, "")}/channels/slack/${input.entryId}`;
  const directMessages = input.directMessages !== false;
  // files:write lets a reply carry the files the agent returns (files.getUploadURLExternal / files.completeUploadExternal).
  // chat:write.customize lets each post carry the agent's own name and picture (username and icon_url on chat.postMessage).
  const scopes = ["app_mentions:read", "channels:history", "chat:write", "chat:write.customize", "files:read", "files:write"];
  // message.im needs im:history; replies go to the existing DM channel with chat:write, so no im:write.
  if (directMessages) scopes.push("im:history");
  // The indicator reaction is added with reactions.add; an app without the scope must set indicators: false in the channel config.
  if (input.indicators !== false) scopes.push("reactions:write");

  return {
    display_information: {
      name,
      ...(input.description !== undefined ? { description: clip(input.description, 140) } : {})
    },
    features: { bot_user: { display_name: name, always_online: false } },
    oauth_config: { scopes: { bot: scopes.sort() } },
    settings: {
      event_subscriptions: {
        request_url: requestUrl,
        bot_events: ["app_mention", "message.channels", ...(directMessages ? ["message.im"] : [])]
      },
      interactivity: input.approvals !== false
        ? { is_enabled: true, request_url: `${requestUrl}/interactions` }
        : { is_enabled: false },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false
    }
  };
}
