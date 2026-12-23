import { describe, expect, it } from "vitest";
import { verifyVendorApiKey } from "./live-key-check.js";

const answer = (status: number, body: unknown): typeof fetch =>
  (async () => Response.json(body, { status })) as unknown as typeof fetch;

describe("a wrong key answered with HTTP 400", () => {
  it.each([
    [
      "Google, OpenAI-compatible route",
      { error: { code: 400, message: "Please pass a valid API key", status: "INVALID_ARGUMENT" } },
    ],
    [
      "Google, in a list",
      [
        {
          error: {
            code: 400,
            message: "API key not valid. Please pass a valid API key.",
            status: "INVALID_ARGUMENT",
          },
        },
      ],
    ],
    [
      "Google, expired",
      [
        {
          error: {
            code: 400,
            message: "API key expired. Please renew the API key.",
            status: "INVALID_ARGUMENT",
          },
        },
      ],
    ],
  ])("%s: rejected, with the reason", async (_name, body) => {
    const check = await verifyVendorApiKey("google", "wrong", {
      env: {},
      fetch: answer(400, body),
    });
    expect(check).toMatchObject({ status: "rejected", httpStatus: 400 });
    expect(check.status === "rejected" ? check.reason : undefined).toMatch(/API key/u);
  });

  it("any other 400 says nothing about the key: it is kept, unchecked", async () => {
    const check = await verifyVendorApiKey("google", "fine", {
      env: {},
      fetch: answer(400, { error: { message: "Invalid value for a parameter" } }),
    });
    expect(check.status).toBe("offline");
  });
});
