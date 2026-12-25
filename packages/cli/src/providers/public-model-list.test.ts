import { describe, expect, it } from "vitest";
import { CONNECT_VENDORS } from "../connect/vendor-metadata.js";
import {
  keyNotCheckedNote,
  vendorApiKeyCheckEndpoint,
  verifyVendorApiKey,
} from "./live-key-check.js";

const testKey = ["test", "value", "0002"].join("-");

/** A provider that shows its model list to anybody and answers `status` and `body` everywhere else. */
function provider(
  status: number,
  body: unknown = {},
): {
  readonly fetch: typeof fetch;
  readonly asked: { url: string; method: string; headers: Record<string, string>; body: unknown }[];
} {
  const asked: { url: string; method: string; headers: Record<string, string>; body: unknown }[] =
    [];
  return {
    asked,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      asked.push({
        url: String(url),
        method: init?.method ?? "GET",
        headers: { ...(init?.headers as Record<string, string>) },
        body: init?.body,
      });
      return String(url).endsWith("/models")
        ? Response.json({ data: [] })
        : Response.json(body, { status });
    }) as typeof fetch,
  };
}

/** Each vendor's free request that needs a key, and its answer to a wrong one. */
const ACCOUNT_CHECKS = [
  [
    "ai21",
    "https://api.ai21.com/studio/v1/library/files?limit=1",
    400,
    { detail: "Bad request: bad or missing authentication." },
  ],
  [
    "aimlapi",
    "https://api.aimlapi.com/v2/billing",
    401,
    { message: "Invalid authorization token" },
  ],
  [
    "deepinfra",
    "https://api.deepinfra.com/v1/me",
    401,
    { detail: { error: "User is not authorized to access this resource" } },
  ],
  [
    "featherless",
    "https://api.featherless.ai/v1/plan",
    401,
    { error: { message: "You must be signed in to do that." } },
  ],
  [
    "huggingface",
    "https://huggingface.co/api/whoami-v2",
    401,
    { error: "Invalid username or password." },
  ],
  [
    "opencode",
    "https://opencode.ai/console/api/v2/me",
    401,
    { error: { code: "unauthorized", message: "The credential is missing, invalid, or expired." } },
  ],
  [
    "poe",
    "https://api.poe.com/usage/current_balance",
    401,
    { error: { code: "invalid_api_key", message: "Invalid API key" } },
  ],
  [
    "sarvam",
    "https://api.sarvam.ai/text-to-speech/pronunciation-dictionary",
    403,
    { error: { code: "invalid_api_key_error", message: "Invalid or missing authentication" } },
  ],
] as const;

describe("a key check at a provider that shows its model list to anybody", () => {
  it.each(ACCOUNT_CHECKS)(
    "%s: asks a free address that needs a key, and refuses a wrong one",
    async (vendor, url, status, body) => {
      const wrong = provider(status, body);
      const refused = await verifyVendorApiKey(vendor, testKey, { env: {}, fetch: wrong.fetch });
      expect(refused).toMatchObject({ status: "rejected", httpStatus: status });
      expect(JSON.stringify(refused)).not.toContain(testKey);
      const header =
        vendor === "sarvam"
          ? { "api-subscription-key": testKey }
          : { authorization: `Bearer ${testKey}` };
      expect(wrong.asked).toEqual([{ url, method: "GET", headers: header, body: undefined }]);
      expect(
        await verifyVendorApiKey(vendor, testKey, { env: {}, fetch: provider(200).fetch }),
      ).toEqual({ status: "verified", httpStatus: 200, url });
      expect(keyNotCheckedNote(vendor)).toBeUndefined();
    },
  );

  it.each(ACCOUNT_CHECKS)(
    "%s: keeps the key when the answer is not about the key",
    async (vendor) => {
      const scope = { error: { message: "This API key does not have the account scope" } };
      for (const [status, body] of [
        [403, scope],
        [404, {}],
        [429, {}],
        [503, {}],
        [302, {}],
      ] as const) {
        expect(
          await verifyVendorApiKey(vendor, testKey, {
            env: {},
            fetch: provider(status, body).fetch,
          }),
          String(status),
        ).toMatchObject({ status: "offline" });
      }
      const down = (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch;
      expect(await verifyVendorApiKey(vendor, testKey, { env: {}, fetch: down })).toMatchObject({
        status: "offline",
        reason: "network unreachable",
      });
    },
  );

  it.each(["nvidia", "sambanova"] as const)(
    "%s has no such address: a list is not a verified key, and the note says when the key shows itself",
    async (vendor) => {
      const checked = await verifyVendorApiKey(vendor, testKey, {
        env: {},
        fetch: provider(200).fetch,
      });
      expect(checked).toEqual({
        status: "unsupported",
        reason: expect.stringContaining("without a key"),
        note: `The ${vendor} API key is saved, not checked: Omega knows no free way to check it. Your first question will show whether it works.`,
      });
      const refuses = (async () => new Response("{}", { status: 401 })) as typeof fetch;
      expect(await verifyVendorApiKey(vendor, testKey, { env: {}, fetch: refuses })).toMatchObject({
        status: "rejected",
      });
    },
  );

  it("verifies a key where the list needs one", async () => {
    const groq = provider(200);
    expect(await verifyVendorApiKey("groq", testKey, { env: {}, fetch: groq.fetch })).toMatchObject(
      { status: "verified" },
    );
    expect(groq.asked.map((call) => call.url)).toEqual(["https://api.groq.com/openai/v1/models"]);
  });

  it("never asks an address where a model answers", () => {
    for (const vendor of CONNECT_VENDORS) {
      expect(vendorApiKeyCheckEndpoint(vendor)?.url ?? "").not.toMatch(
        /chat|completions|messages|responses|generate|embeddings/u,
      );
    }
  });
});
