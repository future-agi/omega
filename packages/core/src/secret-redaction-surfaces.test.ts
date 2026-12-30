import { describe, expect, it } from "vitest";
import {
  isManagedCredentialKey,
  managedToolCommand,
} from "./harness-os/managed/agent-loop/activity.js";
import { captureToolOutput } from "./harness-os/managed/agent-loop/tool-output.js";
import {
  buildScrubbedExceptionProperties,
  scrubStackTrace,
  scrubTelemetryString,
} from "./oss-telemetry/scrub.js";
import type { JsonValue } from "./types.js";

// The surfaces with rules of their own: telemetry, and the feed of a managed run. They read a text with the shared redactor
// (secret-redaction-consistency.test.ts) and their own rules. Fixtures are joined at run time so no scanner reads a credential here.
const fake = (...parts: string[]): string => parts.join("");
const PLAIN = "fakeplainvalue";
const PHRASE = "correct horse battery";
const SPACED = "not a real pass";
const GENERATED = fake("Zq8fake", "KEY4v9w2", "mN7xR");
const armor = (label: string, body: string): string =>
  [`-----BEGIN ${label}-----`, body, `-----END ${label}-----`].join("\n");

describe("exception telemetry", () => {
  it("masks prefixed names, JSON-quoted keys and a private key spread over lines", () => {
    const key = armor("PRIVATE KEY", fake("MIIEfake", "BODY0123456789abcdef"));
    const error = new Error(
      `Command failed: DB_PASSWORD=notarealpass1 run\n{"password":"${fake("Fake9pass", "2Word7")}"}\n${key}`,
    );
    const props = buildScrubbedExceptionProperties(error, {
      surface: "test",
      scrubOptions: { homeDir: "/nonexistent-home", workspaceRoot: "/nonexistent-ws" },
    });
    for (const text of [props.$exception_message, props.$exception_stack_trace_raw]) {
      expect(text).not.toContain("notarealpass1");
      expect(text).not.toContain("Fake9pass2Word7");
      expect(text).not.toContain("BODY0123456789");
    }
    expect(
      scrubTelemetryString(`FI_SECRET_KEY=${fake("fakekey", "0001")}`, {
        homeDir: "/x",
        workspaceRoot: "/y",
      }),
    ).not.toContain("fakekey0001");
  });
});

describe("managed step feed", () => {
  it("withholds the same credential names in arguments and results", () => {
    for (const key of [
      "secretAccessKey",
      "aws_secret_access_key",
      "apiKeys",
      "passphrase",
      "setCookie",
      "proxy-authorization",
    ]) {
      const [, summary] = managedToolCommand("http_request", { [key]: PLAIN } as Record<
        string,
        JsonValue
      >);
      expect(summary, key).not.toContain(PLAIN);
      const capture = captureToolOutput("http_request", {
        id: "c",
        name: "http_request",
        ok: true,
        content: { [key]: PLAIN, status: 200 },
      });
      expect(capture.tail?.stdout, key).not.toContain(PLAIN);
      expect(isManagedCredentialKey(key, PLAIN), key).toBe(true);
    }
    expect(isManagedCredentialKey("promptTokens", 12)).toBe(false);
  });
});

describe("telemetry: a text that is cut, and names in the next line", () => {
  const VALUE = fake("correct", "horse");
  it("telemetry masks a document the window cuts", () => {
    const text = JSON.stringify({ password: PHRASE, rows: "y ".repeat(5_000) });
    expect(scrubTelemetryString(text)).not.toContain("horse");
    expect(scrubStackTrace(`Error: ${text}\n    at x (a.js:1:1)`)).not.toContain("horse");
  });

  it("telemetry masks the value below a name that has none", () => {
    for (const text of [
      `db:\n  db_secret:\n  password: ${VALUE}\n`,
      `[db]\nrefresh_token = \ntoken = ${VALUE}\n`,
      `bad config client_secret:  token: ${VALUE}`,
    ]) {
      expect(scrubTelemetryString(text), text).not.toContain(VALUE);
      expect(scrubStackTrace(`Error: ${text}`), text).not.toContain(VALUE);
    }
  });
});

describe("telemetry: the shared deep redactor on a bounded window", () => {
  it("masks a list under a credential name and a passphrase of several words held as JSON in an error", () => {
    const message = `request failed: ${JSON.stringify({ apiKeys: [PLAIN, PLAIN], passphrase: SPACED })}`;
    const scrubbed = JSON.stringify(
      buildScrubbedExceptionProperties(new Error(message), { surface: "cli" }),
    );
    expect(scrubbed).not.toContain(PLAIN);
    expect(scrubbed).not.toContain(SPACED);
  });

  it("scrubs a crafted error of any size in bounded time", () => {
    const crafted = `${"secretkey".repeat(25_000)}id ${"_pass ".repeat(35_000)}`;
    const started = performance.now();
    scrubTelemetryString(crafted);
    scrubStackTrace(crafted);
    buildScrubbedExceptionProperties(new Error(crafted), { surface: "cli" });
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 120_000);
});
