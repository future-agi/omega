import { describe, expect, it } from "vitest";
import { redactSecretsInText } from "./secret-redaction.js";

// The URL-credential rule (`scheme://user:pass@host`) was a regular expression that retries a
// long run of scheme characters from every position: about 1 s for 40,000 characters and 10 s for 131,000, on the
// synchronous trace-export and record-writing paths. It now finds each `://` and reads around it, with the same result.

describe("credentials inside a URL are masked in linear time, as before", () => {
  it("masks the same URLs as the rule always did", () => {
    const cases: Array<readonly [string, string]> = [
      ["https://user:hunter2@example.com/path", "https://[redacted]@example.com/path"],
      ["HTTP://user:pw@Host", "HTTP://[redacted]@Host"],
      ["s3+ssh.v2-x://u@h", "s3+ssh.v2-x://[redacted]@h"],
      ["9https://u@h", "9https://[redacted]@h"],
      ["a://b://x@y", "a://b://[redacted]@y"],
      ["one https://a@b and two ftp://c:d@e", "one https://[redacted]@b and two ftp://[redacted]@e"],
      ["x://u/p@h", "x://u/p@h"],
      ["x://@h", "x://@h"],
      ["://u@h", "://u@h"],
      ["x:// u@h", "x:// u@h"]
    ];
    for (const [text, expected] of cases) expect(redactSecretsInText(text), text).toBe(expected);
  });

  it("a long unbroken run of letters and digits takes milliseconds, and a URL after it is still masked", () => {
    const run = "Zq3vT8bL".repeat(16_384);
    for (const text of [run, "0123456789abcdef".repeat(2_500)]) {
      const started = performance.now();
      expect(redactSecretsInText(text)).toBe(text);
      expect(performance.now() - started, `${String(text.length)} chars`).toBeLessThan(100);
    }
    const started = performance.now();
    expect(redactSecretsInText(`${run}://user:Pa55word@host/x`)).toBe(`${run}://[redacted]@host/x`);
    expect(performance.now() - started).toBeLessThan(100);
  });
});
