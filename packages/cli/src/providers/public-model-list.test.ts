import { describe, expect, it } from "vitest";
import { verifyVendorApiKey } from "./live-key-check.js";

const answer = (status: number): typeof fetch =>
  (async () => new Response('{"data":[]}', { status })) as typeof fetch;
const testKey = ["test", "value", "0002"].join("-");

describe("a key check at a provider that shows its model list to anybody", () => {
  it.each(["nvidia", "huggingface", "deepinfra", "poe", "sambanova"] as const)(
    "%s: a list is not a verified key",
    async (vendor) => {
      const checked = await verifyVendorApiKey(vendor, testKey, { env: {}, fetch: answer(200) });
      expect(checked).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining("without a key"),
      });
    },
  );

  it("still refuses a key that the provider refuses", async () => {
    expect(
      await verifyVendorApiKey("nvidia", testKey, { env: {}, fetch: answer(401) }),
    ).toMatchObject({ status: "rejected" });
  });

  it("verifies a key where the list needs one", async () => {
    expect(
      await verifyVendorApiKey("groq", testKey, { env: {}, fetch: answer(200) }),
    ).toMatchObject({ status: "verified" });
  });
});
