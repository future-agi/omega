import { describe, expect, it } from "vitest";
import { WHATSAPP_WEBHOOK_FIELDS } from "./whatsapp.js";
import { whatsappWebhookManifest } from "./whatsapp-manifest.js";

const input = { url: "https://agents.example/channels/whatsapp/support", verifyTokenEnv: "WHATSAPP_VERIFY_TOKEN" };

describe("whatsappWebhookManifest", () => {
  it("lists what the Meta app dashboard needs, by name and never by value", () => {
    expect(whatsappWebhookManifest(input)).toEqual({
      callbackUrl: "https://agents.example/channels/whatsapp/support",
      verifyTokenEnv: "WHATSAPP_VERIFY_TOKEN",
      webhookFields: ["messages"],
      serveOptions: {
        channelsConfig: "whatsapp",
        fields: { verifyTokenRef: { env: "WHATSAPP_VERIFY_TOKEN" }, appSecretRef: { env: "<variable holding the app secret>" }, accessTokenRef: { env: "<variable holding the access token>" } },
        required: ["deploymentId", "entryId", "phoneNumberId", "allowedNumbers", "verifyTokenRef", "appSecretRef", "accessTokenRef"]
      }
    });
  });

  it("subscribes exactly the fields the WhatsApp adapter handles", () => {
    expect(whatsappWebhookManifest(input).webhookFields).toEqual([...WHATSAPP_WEBHOOK_FIELDS]);
  });

  it.each([
    "http://agents.example/channels/whatsapp/support",
    "https://user:pw@agents.example/channels/whatsapp/support",
    "https://agents.example/channels/whatsapp/support?x=1",
    "https://agents.example/channels/whatsapp/support#frag",
    "https://agents.example/a b",
    "not a url",
    ""
  ])("refuses the webhook URL %j", (url) => {
    expect(() => whatsappWebhookManifest({ ...input, url })).toThrow(TypeError);
  });

  it.each(["", "1BAD", "has space", "A=B", "NODE_V8_COVERAGE"])("refuses the variable name %j", (verifyTokenEnv) => {
    expect(() => whatsappWebhookManifest({ ...input, verifyTokenEnv })).toThrow(TypeError);
  });
});
