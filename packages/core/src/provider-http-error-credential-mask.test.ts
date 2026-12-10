/**
 * A provider that echoes the sent credential in an HTTP error body must not carry it into the thrown error:
 * HTTP failures go through the request's diagnostic mask, which covers every sent header value.
 */
import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, StructuredResponsesProvider } from "./models.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const KEY = "fixture-sent-credential-0123456789";

const echo401 = (async (_url: string | URL | Request, init?: RequestInit) => new Response(
  `denied: ${new Headers(init?.headers).get("authorization")} key=${KEY}`,
  { status: 401 }
)) as typeof fetch;

const request: ModelRequest = { messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

async function failure(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the provider call to fail");
}

const providers: readonly (readonly [string, () => ModelProvider])[] = [
  ["chat completions", () => new ChatCompletionsCompatibleProvider({ id: "echo", model: "fixture", baseUrl: "https://fixture.invalid/v1", apiKey: KEY, fetch: echo401 })],
  ["responses", () => new StructuredResponsesProvider({ id: "echo", model: "fixture", baseUrl: "https://fixture.invalid/v1", apiKey: KEY, fetch: echo401 })]
];

describe("provider HTTP errors mask the sent credential", () => {
  for (const [name, make] of providers) {
    it(`${name} generate() keeps a 401 echo of the credential out of the error`, async () => {
      const error = await failure(() => make().generate(request));
      expect(error.message).toContain("401");
      expect(`${error.message}\n${error.stack ?? ""}`).not.toContain(KEY);
    });

    it(`${name} stream() keeps a 401 echo of the credential out of the error`, async () => {
      const error = await failure(async () => {
        for await (const _event of make().stream(request)) { /* drain */ }
      });
      expect(`${error.message}\n${error.stack ?? ""}`).not.toContain(KEY);
    });
  }
});
