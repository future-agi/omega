import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";
import { normalizeOpenAIBaseUrl } from "./openai-base-url.js";

/** An `openai:` model at an address of one's own (OPENAI_BASE_URL), whatever end the address was given with. */

const KEY = "made-up-key-of-the-gateway";

/** What one call of an `openai:` model asks with `address` in OPENAI_BASE_URL. */
async function asked(address: string | undefined): Promise<string[]> {
  const requests: string[] = [];
  const provider = createProviderFromModel("openai:gpt-5.5", {
    env: { OPENAI_API_KEY: KEY, ...(address === undefined ? {} : { OPENAI_BASE_URL: address }) },
    retry: false,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      requests.push(`${init?.method} ${String(input)} ${auth}`);
      return Response.json({
        id: "resp_1",
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }],
      });
    }) as typeof fetch,
  });
  expect((await provider.generate({ messages: [{ role: "user", content: "hi" }] })).content).toBe(
    "hello",
  );
  return requests;
}

describe("OPENAI_BASE_URL for an openai: model", () => {
  it.each([
    "https://gateway.example/v1",
    " https://gateway.example/v1/ ",
    "https://gateway.example/v1/responses",
    "https://gateway.example/v1/responses/",
    "https://gateway.example/v1/chat/completions",
    "https://gateway.example/v1/chat/completions//",
  ])("%s is asked at https://gateway.example/v1/responses", async (address) => {
    expect(await asked(address)).toEqual([
      `POST https://gateway.example/v1/responses Bearer ${KEY}`,
    ]);
  });

  it.each([
    ["http://responses", "http://responses/responses"],
    ["http://responses/", "http://responses/responses"],
    ["http://responses/responses", "http://responses/responses"],
    ["http://responses:8080/v1/responses", "http://responses:8080/v1/responses"],
    ["http://chat/completions", "http://chat/completions/responses"],
  ])("%s keeps its host, which is only named like an endpoint", async (address, url) => {
    expect(await asked(address)).toEqual([`POST ${url} Bearer ${KEY}`]);
    // Some callers read an address that was read before.
    const once = normalizeOpenAIBaseUrl(address);
    expect(normalizeOpenAIBaseUrl(once)).toBe(once);
  });

  it("is OpenAI's own when it is unset or blank, and only the last part of an address is taken off", async () => {
    for (const address of [undefined, "", "  "]) {
      expect(await asked(address)).toEqual([
        `POST https://api.openai.com/v1/responses Bearer ${KEY}`,
      ]);
    }
    expect(await asked("https://gateway.example/responses/v1")).toEqual([
      `POST https://gateway.example/responses/v1/responses Bearer ${KEY}`,
    ]);
    expect(normalizeOpenAIBaseUrl("https://gateway.example/v1/embeddings")).toBe(
      "https://gateway.example/v1/embeddings",
    );
  });
});
