import { describe, expect, it } from "vitest";
import { decodeSlackEvent } from "./slack.js";
import { createTeamsAdapter, decodeTeamsActivity, isTeamsAttachmentUrlAllowed } from "./teams.js";

const slackBody = (event: Record<string, unknown>) => JSON.stringify({ type: "event_callback", event: {
  type: "message", user: "U-one", channel: "C-one", channel_type: "channel", ts: "1700000000.001", text: "look", ...event } });
const teamsBody = (extra: Record<string, unknown> = {}) => JSON.stringify({ type: "message", id: "activity-one", channelId: "msteams",
  conversation: { id: "conversation-one", conversationType: "personal" }, from: { id: "teams-one", aadObjectId: "aad-one" },
  recipient: { id: "28:app" }, text: "look", ...extra });

describe("Slack inbound files", () => {
  it("decodes files[] on a file_share message as attachments that need the bot token", () => {
    const event = decodeSlackEvent(slackBody({ subtype: "file_share", files: [
      { id: "F1", name: "cat.png", mimetype: "image/png", size: 12, url_private_download: "https://files.slack.com/files-pri/T-F1/download/cat.png", url_private: "https://files.slack.com/other" }] }));
    expect(event?.text).toBe("look");
    expect(event?.attachments).toEqual([{ url: "https://files.slack.com/files-pri/T-F1/download/cat.png", name: "cat.png", mimeType: "image/png", size: 12, auth: "bot" }]);
  });

  it("keeps a file-only message (empty text) and files on an app_mention", () => {
    const only = decodeSlackEvent(slackBody({ subtype: "file_share", text: "", files: [{ name: "a.pdf", mimetype: "application/pdf", url_private_download: "https://files.slack.com/a" }] }));
    expect(only?.text).toBe("");
    expect(only?.attachments).toHaveLength(1);
    const mention = decodeSlackEvent(slackBody({ type: "app_mention", files: [{ name: "a.pdf", mimetype: "application/pdf", url_private_download: "https://files.slack.com/a" }] }));
    expect(mention?.attachments).toHaveLength(1);
  });

  it("still ignores empty text without files, other subtypes and bot messages", () => {
    expect(decodeSlackEvent(slackBody({ text: "" }))).toBeUndefined();
    expect(decodeSlackEvent(slackBody({ subtype: "message_changed", files: [{ url_private_download: "https://files.slack.com/a" }] }))).toBeUndefined();
    expect(decodeSlackEvent(slackBody({ subtype: "file_share", bot_id: "B1", files: [{ url_private_download: "https://files.slack.com/a" }] }))).toBeUndefined();
  });

  it("a text-only message has no attachments field", () => {
    expect(decodeSlackEvent(slackBody({}))).not.toHaveProperty("attachments");
  });

  it("a file with no download url is kept as an unreadable reference, not dropped", () => {
    const event = decodeSlackEvent(slackBody({ subtype: "file_share", files: [{ name: "gone.png", mimetype: "image/png", file_access: "check_file_info" }] }));
    expect(event?.attachments).toEqual([{ url: "", name: "gone.png", mimeType: "image/png", auth: "bot" }]);
  });
});

describe("Teams inbound files", () => {
  it("decodes an image attachment (bot token) and a file download info attachment (pre-authenticated)", () => {
    const event = decodeTeamsActivity(teamsBody({ attachments: [
      { contentType: "image/png", contentUrl: "https://smba.trafficmanager.net/teams/v3/attachments/a/views/original", name: "pasted.png" },
      { contentType: "application/vnd.microsoft.teams.file.download.info", name: "report.pdf",
        content: { downloadUrl: "https://tenant.sharepoint.com/f?tempauth=x", fileType: "pdf", uniqueId: "u" } },
      { contentType: "text/html", content: "<p>look</p>" }] }));
    expect(event?.attachments).toEqual([
      { url: "https://smba.trafficmanager.net/teams/v3/attachments/a/views/original", name: "pasted.png", mimeType: "image/png", auth: "bot" },
      { url: "https://tenant.sharepoint.com/f?tempauth=x", name: "report.pdf", mimeType: "application/pdf", auth: "none" }]);
  });

  it("keeps a file-only message whose text is empty or only the bot mention", () => {
    const attachments = [{ contentType: "image/png", contentUrl: "https://smba.trafficmanager.net/a" }];
    expect(decodeTeamsActivity(teamsBody({ text: "", attachments }))?.text).toBe("");
    expect(decodeTeamsActivity(teamsBody({ text: "<at>bot</at>", attachments }))?.text).toBe("");
    expect(decodeTeamsActivity(teamsBody({ text: "<at>bot</at>" }))).toBeUndefined();
    expect(decodeTeamsActivity(teamsBody({ text: "", attachments: [{ contentType: "text/html", content: "<p/>" }] }))).toBeUndefined();
  });

  it("a download info attachment with an unknown file type keeps no media type", () => {
    const event = decodeTeamsActivity(teamsBody({ attachments: [{ contentType: "application/vnd.microsoft.teams.file.download.info",
      content: { downloadUrl: "https://tenant.sharepoint.com/f", fileType: "exe" } }] }));
    expect(event?.attachments).toEqual([{ url: "https://tenant.sharepoint.com/f", auth: "none" }]);
  });

  it("checks an attachment url against the service host rule, allowing a query but never a port, credentials or http", () => {
    const allowed = ["smba.trafficmanager.net", "*.sharepoint.com"];
    expect(isTeamsAttachmentUrlAllowed("https://smba.trafficmanager.net/a?x=1", allowed)).toBe(true);
    expect(isTeamsAttachmentUrlAllowed("https://t.sharepoint.com/a?tempauth=1", allowed)).toBe(true);
    expect(isTeamsAttachmentUrlAllowed("https://sharepoint.com/a", allowed)).toBe(false);
    expect(isTeamsAttachmentUrlAllowed("https://evil.example/a", allowed)).toBe(false);
    expect(isTeamsAttachmentUrlAllowed("http://smba.trafficmanager.net/a", allowed)).toBe(false);
    expect(isTeamsAttachmentUrlAllowed("https://smba.trafficmanager.net:8443/a", allowed)).toBe(false);
    expect(isTeamsAttachmentUrlAllowed("https://u:p@smba.trafficmanager.net/a", allowed)).toBe(false);
    expect(isTeamsAttachmentUrlAllowed("https://smba.trafficmanager.net.evil.example/a", allowed)).toBe(false);
    expect(isTeamsAttachmentUrlAllowed("https://smba.trafficmanager.net/a")).toBe(true);
    expect(isTeamsAttachmentUrlAllowed("not a url")).toBe(false);
  });

  it("the adapter hands out its current access token for attachment downloads", async () => {
    const adapter = createTeamsAdapter({ appId: "app", appPassword: "password", serviceUrl: "https://smba.trafficmanager.net/teams/",
      fetch: async () => Response.json({ access_token: "fixture-access", expires_in: 3600 }) });
    expect(await adapter.accessToken()).toBe("fixture-access");
  });
});
