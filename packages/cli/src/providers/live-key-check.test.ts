import { describe, expect, it } from "vitest";
import { modelKeyRefusalSentence } from "../model-network-error.js";
import { verifyVendorApiKey } from "./live-key-check.js";

const answering = (status: number, body: string): typeof fetch =>
  (async () => new Response(body, { status })) as typeof fetch;
const GOOGLE =
  '[{"error":{"code":400,"message":"Please pass a valid API key","status":"INVALID_ARGUMENT"}}]';
const XAI =
  '{"code":"invalid-argument","error":"Incorrect API key provided. You can obtain an API key from https://console.x.ai."}';
const SARVAM =
  '{"error":{"message":"Invalid or missing authentication credentials","code":"invalid_api_key_error"}}';

describe("verifyVendorApiKey", () => {
  it.each([
    ["google", 400, GOOGLE, "Please pass a valid API key"],
    [
      "xai",
      400,
      XAI,
      "Incorrect API key provided. You can obtain an API key from https://console.x.ai",
    ],
    ["sarvam", 403, SARVAM, "Invalid or missing authentication credentials"],
  ] as const)(
    "%s: a %i that says the key is wrong is a rejected key",
    async (vendor, status, body, reason) => {
      expect(
        await verifyVendorApiKey(vendor, "fake-key", { env: {}, fetch: answering(status, body) }),
      ).toMatchObject({ status: "rejected", httpStatus: status, reason });
    },
  );

  it("keeps a key whose check failed for another reason", async () => {
    const restricted =
      '{"error":{"message":"You have insufficient permissions for this operation."}}';
    expect(
      await verifyVendorApiKey("openai", "fake-key", {
        env: {},
        fetch: answering(403, restricted),
      }),
    ).toMatchObject({ status: "offline" });
    expect(
      await verifyVendorApiKey("google", "fake-key", {
        env: {},
        fetch: answering(400, '{"error":{"message":"Bad request"}}'),
      }),
    ).toMatchObject({ status: "offline" });
  });
});

describe("modelKeyRefusalSentence", () => {
  const failed = (status: number, body: string): Error =>
    Object.assign(new Error(`Model provider m failed: ${status} ${body}`), { status });

  it("names the key for a vendor that answers a wrong key with a 400", () => {
    expect(modelKeyRefusalSentence(failed(400, GOOGLE), "google")).toMatch(
      /^Google refused the key \(400: Please pass a valid API key\)\. Set GEMINI_API_KEY to a valid key and run again\./u,
    );
    expect(modelKeyRefusalSentence(failed(400, XAI), "xai")).toMatch(
      /^xAI refused the key \(400: Incorrect API key provided\./u,
    );
    expect(
      modelKeyRefusalSentence(failed(400, '{"error":{"message":"Bad request"}}'), "google"),
    ).toBeUndefined();
  });
});
