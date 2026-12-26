import { describe, expect, it } from "vitest";
import { redactApprovalVisibleText, redactSensitiveText } from "./sensitive-text-redaction.js";

describe("a password inside an address", () => {
  it.each([
    [
      "psql postgres://ada:hunter2@db.example.com:5432/shop",
      "psql postgres://ada:[redacted]@db.example.com:5432/shop",
    ],
    [
      "redis-cli -u redis://:hunter2@127.0.0.1:6379/0",
      "redis-cli -u redis://:[redacted]@127.0.0.1:6379/0",
    ],
    ["amqp://guest:guest@mq/vhost", "amqp://guest:[redacted]@mq/vhost"],
    [
      "curl https://ada:p%40ss@example.com/a?b=c@d",
      "curl https://ada:[redacted]@example.com/a?b=c@d",
    ],
    [
      "mongodb+srv://ada:p@ss:w@rd@cluster.example.net/x",
      "mongodb+srv://ada:[redacted]@cluster.example.net/x",
    ],
    [
      '{"a":"https://a:b@one.example","c":"d@e"}',
      '{"a":"https://a:[redacted]@one.example","c":"d@e"}',
    ],
    [
      "POSTGRES://Ada:Hunter2@DB/x mysql://root:x@h",
      "POSTGRES://Ada:[redacted]@DB/x mysql://root:[redacted]@h",
    ],
  ])("is hidden, and who and where stay: %s", (text, shown) => {
    expect(redactSensitiveText(text)).toBe(shown);
    expect(redactSensitiveText(shown)).toBe(shown);
  });

  it.each([
    "git clone git@github.com:acme/shop.git",
    "git clone ssh://git@github.com:22/acme/shop.git",
    "curl https://example.com:8443/a@b",
    "curl https://ada@example.com/x",
    "see https://example.com:8080?mail=ada@example.com and http://[::1]:3000/@scope/name",
    "psql postgres://$DB_USER:$DB_PASS@db/shop",
    "psql postgres://ada:${PASSWORD}@db/shop",
    "docker run -p 8080:80 ada@example.com",
  ])("is not made up where there is none: %s", (text) => {
    expect(redactSensitiveText(text)).toBe(text);
  });

  it("is hidden on the screen too when no user stands before it", () => {
    expect(redactApprovalVisibleText("redis://:hunter2@127.0.0.1:6379")).not.toContain("hunter2");
  });

  it("is looked for in the time of the text's length", () => {
    for (const piece of ["a://b:", "a:b:c@", "http", "x:y", "a://"]) {
      const started = performance.now();
      redactSensitiveText(piece.repeat(200_000 / piece.length));
      expect(performance.now() - started, piece).toBeLessThan(3_000);
    }
  });
});
