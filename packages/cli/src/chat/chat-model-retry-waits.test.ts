/**
 * How long a chat waits before it sends a request again. A server that restarts takes seconds, so the tries after a lost
 * connection have to be spread over them; how often a request is sent does not depend on that.
 */
import {
  createProviderFromModel,
  createRetryingModelProvider,
  hardenIntrinsics,
  type ModelRequest,
} from "@omega/core";
import { beforeAll, describe, expect, it } from "vitest";
import { chatModelRetryOptions, withLineModelRetry } from "./chat-model-retry.js";

const request: ModelRequest = {
  agent: { id: "chat", name: "Chat", instructions: "Answer.", model: "stand-in" },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
};
const failed = (code: string, name = "Error") =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code, name }) });
const FAILURES = {
  reset: () => failed("ECONNRESET"),
  closed: () => failed("UND_ERR_SOCKET"),
  refused: () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), {
        code: "ECONNREFUSED",
        syscall: "connect",
      }),
    }),
  "no reply in time": () => failed("UND_ERR_HEADERS_TIMEOUT", "HeadersTimeoutError"),
  "headers, then closed": () =>
    new Response(
      new ReadableStream({
        pull: (controller) =>
          controller.error(
            new TypeError("terminated", {
              cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
            }),
          ),
      }),
      { headers: { "content-type": "text/event-stream" } },
    ),
} as const;
type Failure = keyof typeof FAILURES;

const VENDORS = {
  openrouter: ["openrouter:openai/gpt-4o-mini", "OPENROUTER_API_KEY"],
  openai: ["openai:gpt-4o-mini", "OPENAI_API_KEY"],
  anthropic: ["anthropic:claude-sonnet-4-5-20250929", "ANTHROPIC_API_KEY"],
  bedrock: ["bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0", "AWS_BEARER_TOKEN_BEDROCK"],
} as const;
type VendorName = keyof typeof VENDORS;
const VENDOR_NAMES = Object.keys(VENDORS) as VendorName[];

beforeAll(() => void hardenIntrinsics());

/** The waits, in ms, between the requests of one model call that always fails. */
async function waitsOf(
  surface: "full screen" | "line mode",
  vendor: VendorName,
  failure: Failure,
  maxRetries = 3,
): Promise<number[]> {
  const [model, key] = VENDORS[vendor];
  let sent = 0;
  const provider = createProviderFromModel(model, {
    env: { [key]: ["stand", "in", "key"].join("-"), AWS_REGION: "us-east-1" },
    retry: false,
    fetch: (async () => {
      sent += 1;
      const answer = FAILURES[failure]();
      if (answer instanceof Response) return answer;
      throw answer;
    }) as unknown as typeof fetch,
  });
  const waits: number[] = [];
  const sleep = async (ms: number): Promise<void> => void waits.push(Math.round(ms));
  const chat =
    surface === "line mode"
      ? withLineModelRetry(provider, maxRetries, { sleep })
      : createRetryingModelProvider(
          provider,
          chatModelRetryOptions({ maxRetries, sleep }, provider),
        );
  await expect(
    (async () => {
      for await (const _ of chat.stream!(request)) void _;
    })(),
  ).rejects.toThrow();
  expect(sent).toBe(waits.length + 1);
  return waits;
}

describe("full screen: the tries after a closed connection outlast a server that restarts", () => {
  for (const vendor of VENDOR_NAMES)
    for (const failure of ["reset", "closed"] as const)
      it(`${vendor}: ${failure}`, async () => {
        const [first, second, third, ...more] = await waitsOf("full screen", vendor, failure);
        // Most often a kept-alive connection the server had closed: the first new try goes out at once.
        expect(first).toBeLessThanOrEqual(50);
        expect(second).toBeGreaterThanOrEqual(2_000);
        expect(third).toBeGreaterThanOrEqual(4_000);
        expect(more).toEqual([]);
      });
  for (const vendor of ["openrouter", "openai"] as const)
    it(`${vendor}: headers, then closed`, async () => {
      const [first, second, third] = await waitsOf("full screen", vendor, "headers, then closed");
      expect(first).toBeGreaterThanOrEqual(1_000);
      expect(second).toBeGreaterThanOrEqual(2_000);
      expect(third).toBeGreaterThanOrEqual(4_000);
    });
});

describe("line mode: the waits are the whole 0.5, 1 and 2 s", () => {
  for (const vendor of VENDOR_NAMES)
    for (const failure of Object.keys(FAILURES) as Failure[])
      it(`${vendor}: ${failure}`, async () => {
        expect(await waitsOf("line mode", vendor, failure)).toEqual([500, 1_000, 2_000]);
      });
});

describe("full screen: --max-retries is the count for every failure", () => {
  for (const vendor of VENDOR_NAMES)
    for (const failure of Object.keys(FAILURES) as Failure[])
      it(`${vendor}: ${failure}`, async () => {
        // Core sends an answer that broke off after its headers again 3 times at most, unless the chat has to do it.
        const most = failure === "headers, then closed" && vendor !== "anthropic" ? 3 : 5;
        for (const maxRetries of [0, 1, 3, 5])
          expect(await waitsOf("full screen", vendor, failure, maxRetries)).toHaveLength(
            Math.min(maxRetries, most),
          );
      });
});
