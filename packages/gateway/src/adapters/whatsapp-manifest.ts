import { WHATSAPP_WEBHOOK_FIELDS } from "./whatsapp.js";

// Refused for every credential variable (compared case-insensitively): Node passes it to every child process.
const RESERVED_ENV = ["NODE_V8_COVERAGE"];

/**
 * What the Meta app dashboard needs to wire one WhatsApp number to a deployed agent, without network or environment
 * access: the callback URL, the NAME of the variable that holds the verify token (never its value), the webhook fields
 * to subscribe and the `omega serve --channels-config` entry fields to set. Meta supplies the app secret and access token.
 */
export function whatsappWebhookManifest(input: { url: string; verifyTokenEnv: string }): Record<string, unknown> {
  const { url, verifyTokenEnv } = input;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError("url must be an absolute HTTPS URL");
  }
  if (parsed.protocol !== "https:" || !/^https:\/\//i.test(url) || /[\s\\]/.test(url) ||
    parsed.username !== "" || parsed.password !== "" || url.includes("?") || url.includes("#")) {
    throw new TypeError("url must be an absolute HTTPS URL without query, fragment or credentials");
  }
  if (typeof verifyTokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(verifyTokenEnv) ||
    RESERVED_ENV.includes(verifyTokenEnv.toUpperCase())) {
    throw new TypeError("verify token variable must be an environment variable name");
  }
  return {
    callbackUrl: url,
    verifyTokenEnv,
    webhookFields: [...WHATSAPP_WEBHOOK_FIELDS],
    serveOptions: {
      channelsConfig: "whatsapp",
      fields: {
        verifyTokenRef: { env: verifyTokenEnv },
        appSecretRef: { env: "<variable holding the app secret>" },
        accessTokenRef: { env: "<variable holding the access token>" }
      },
      required: ["deploymentId", "entryId", "phoneNumberId", "allowedNumbers", "verifyTokenRef", "appSecretRef", "accessTokenRef"]
    }
  };
}
