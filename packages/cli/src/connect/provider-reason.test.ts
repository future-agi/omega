import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand } from "../auth-command.js";
import { OmegaConnectStore } from "./store.js";

let home = "";
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-provider-reason-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** The line `omega login openai --oauth --device` ends with when the vendor refuses to start. */
async function refusedWith(body: string, status = 400): Promise<string> {
  let errors = "";
  const code = await authCommand(
    ["login", "--openai", "--oauth", "--device", "--accept-subscription-terms"],
    {
      stdout: { write: () => true },
      stderr: {
        write: (text: string) => {
          errors += text;
          return true;
        },
      },
      env: { OMEGA_HOME: home, OMEGA_TELEMETRY: "0" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      isTty: true,
      fetch: (async () => new Response(body, { status })) as unknown as typeof fetch,
    },
  );
  expect(code).toBe(1);
  return errors;
}
const START = "OAuth login failed: the provider did not start the device sign-in (HTTP 400)";

describe("a device sign-in the provider refuses to start", () => {
  it.each([
    [
      "an OAuth error",
      { error: "invalid_client", error_description: "This client may not use device codes." },
      "This client may not use device codes.",
    ],
    [
      "an error object",
      {
        error: {
          message: "Device codes are turned off\nfor this account.",
          type: "invalid_request_error",
          code: null,
        },
      },
      "Device codes are turned off for this account.",
    ],
    ["a message", { message: "Try again later." }, "Try again later."],
    ["a detail", { detail: "Not available in your region." }, "Not available in your region."],
    ["only a code", { error: "slow_down" }, "slow_down"],
  ])("shows the sentence of %s and not the JSON", async (_name, answer, sentence) => {
    const line = await refusedWith(JSON.stringify(answer));
    expect(line).toBe(`${START}: ${sentence}\n`);
  });

  it("shows a plain line, and leaves out a page, an empty answer and JSON without a sentence", async () => {
    expect(await refusedWith("upstream is down")).toBe(`${START}: upstream is down\n`);
    for (const body of [
      "<html><body>Bad gateway</body></html>",
      "",
      "{}",
      "[]",
      '{"error":{"param":"x"}}',
      '{"error": "cut',
    ]) {
      expect(await refusedWith(body), body).toBe(`${START}.\n`);
    }
  });

  it("shows no control characters and at most 300 characters", async () => {
    const line = await refusedWith(
      JSON.stringify({ message: `\u001b[31mred\u0007 ${"long ".repeat(200)}` }),
    );
    expect(line).not.toMatch(/[\u0007\u001b]/u);
    expect(line.length).toBeLessThan(START.length + 310);
  });
});
