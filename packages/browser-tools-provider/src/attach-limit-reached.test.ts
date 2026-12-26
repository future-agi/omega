import { afterEach, expect, it, vi } from "vitest";
import { chromium } from "playwright";
import {
  BrowserAttachOnlyError,
  createBrowserToolsForProvider,
  createOmegaPlaywrightBrowserToolsProvider,
} from "./index.js";

// The host of attached browsers knows that all of them are in use; the agent was only told that none is available.
const FULL =
  "[OMEGA_BROWSER_ATTACH_ONLY] All browsers are in use right now. Do not try again in this answer: go on with what does not need a browser, and tell the person once that they can try again in a few minutes.";
const OTHER = "[OMEGA_BROWSER_ATTACH_ONLY] Qualified browser attachment is unavailable.";

afterEach(() => {
  vi.restoreAllMocks();
});

async function refusalOf(
  tool: string,
  input: object,
  thrown: unknown,
): Promise<BrowserAttachOnlyError> {
  const connect = vi.spyOn(chromium, "connectOverCDP"),
    launch = vi.spyOn(chromium, "launch");
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    attachOnly: true,
    screenshot: false,
    trustedAttachResolver: async () => {
      throw thrown;
    },
  });
  try {
    const found = createBrowserToolsForProvider(provider).find((one) => one.name === tool)!;
    const error = await Promise.resolve(
      found.execute(input as never, { sessionId: "session-a" } as never),
    ).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(connect).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(BrowserAttachOnlyError);
    return error as BrowserAttachOnlyError;
  } finally {
    await provider.close();
  }
}

it.each([
  ["browser_open", { url: "https://example.com/" }],
  ["browser_click", { selector: "button" }],
])("%s says that every browser is in use when the host does", async (tool, input) => {
  const thrown = Object.assign(new BrowserAttachOnlyError("LIMIT_REACHED"), {
    endpoint: "ws://127.0.0.1:1/private",
  });
  const error = await refusalOf(tool, input, thrown);
  expect(error.message).toBe(FULL);
  expect(error.reason).toBe("LIMIT_REACHED");
  // A new error: nothing that the host put on its own comes along.
  expect(error).not.toBe(thrown);
  expect(error).not.toHaveProperty("endpoint");
});

it.each([
  ["another refusal", new BrowserAttachOnlyError()],
  [
    "an error of the host with the same word",
    Object.assign(new Error("ws://127.0.0.1:1/private"), { reason: "LIMIT_REACHED" }),
  ],
  ["something that is no error", { reason: "LIMIT_REACHED" }],
  ["another word", new BrowserAttachOnlyError("ws://127.0.0.1:1/private" as never)],
])("%s keeps the fixed sentence and names no reason", async (_what, thrown) => {
  const error = await refusalOf("browser_open", { url: "https://example.com/" }, thrown);
  expect(error.message).toBe(OTHER);
  expect(error.reason).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain("private");
});
