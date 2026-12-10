import { describe, expect, it } from "vitest";

import { OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS, advanceConsoleValueWait, redactPageLogConsoleRecord, redactPageLogConsoleText, type ConsoleValueWait } from "./page-logs.js";

/**
 * Round 16: the P3s of the console redactor. Every credential-looking value is made up. A case that already holds
 * before the fix is a guard and is named as one in its title.
 */
const TOKEN = "QZ9TokenAbCdEfGhIjKl";

function wait(): ConsoleValueWait {
  return { consoleAwaitingValue: undefined };
}

describe("round 16 item 1", () => {
  it.each(["e.key: Enter", 'event.key = "ArrowDown"', "keydown evt.key=Escape code=27", "item.key: name", "my.event.key: a", "row.key => id", "node.key: a", "entry.key: b", "record.key: c", "ev.key: d"])(
    "keeps %j as it stands",
    (text) => {
      expect(redactPageLogConsoleText(text)).toBe(text);
    }
  );

  it.each([
    "config.apiKey: sk-live-QZ9abcdefghijkl", "headers.authorization: Basic QZ9abcdefghijkl", "ssl.key=QZ9abcdefghijkl", "client.key: x", "config.client.key => x",
    "server.KEY=QZ9", "app-1.key => QZ9", "a_b.key: QZ9", "e.KEY: QZ9", "item.key=0123456789abcdef0123", "obj.key: QZ9", "xe.key: QZ9", "Event.key: QZ9", "Row.key: QZ9", "item_.key: QZ9"
  ])("guard: %j ends in [REDACTED] with no fragment of the value", (text) => {
    const out = redactPageLogConsoleText(text);
    expect(out.endsWith("[REDACTED]")).toBe(true);
    expect(out).not.toContain("QZ9");
    expect(out).not.toContain("0123456789abcdef");
  });
});

describe("round 16 item 2a: a record longer than the redaction input", () => {
  it.each([" password:", " Authorization: Bearer", " Your token is:"])("a 5000-char record that ends in %j awaits a value", (end) => {
    expect(redactPageLogConsoleRecord("x".repeat(5000) + end).awaitsValue).toBe(true);
  });
  it("guard: a 5000-char record of plain prose does not await a value", () => {
    expect(redactPageLogConsoleRecord("plain words ".repeat(500)).awaitsValue).toBe(false);
  });
});

describe("round 16 item 2b: a label with a closer or another separator", () => {
  // BASE awaitsValue of each shape is recorded in the report table.
  it.each([
    "Password (hidden):", '"Password (hidden):"', '["Password (hidden):"]', "Password (hidden): )", "Password (hidden)：", "Password (hidden)∶", "Password (hidden) =>", "Password (hidden) ->", "Password (hidden) =", "password:"
  ])("%j awaits a value", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
  });
  it.each(["Done (hidden): ok", "ratio 3:", "Done (hidden):", "ratio 3 =>"])("guard: %j does not await a value", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(false);
  });
});

describe("round 16 item 2c: the wait is per level", () => {
  it("a record of another level does not end the wait of the first level", () => {
    const state = wait();
    expect(advanceConsoleValueWait(state, "log", "password:", 0).withheld).toBe(false);
    expect(advanceConsoleValueWait(state, "error", "boom", 10).withheld).toBe(false);
    expect(advanceConsoleValueWait(state, "log", "QZ9value", 20).withheld).toBe(true);
  });
  it("guard: the error record itself is kept", () => {
    const state = wait();
    advanceConsoleValueWait(state, "log", "password:", 0);
    const second = advanceConsoleValueWait(state, "error", "boom", 10);
    expect(second.withheld).toBe(false);
    expect(second.record.text).toBe("boom");
  });
  it("guard: a same-level record after the window is kept", () => {
    const state = wait();
    advanceConsoleValueWait(state, "log", "password:", 0);
    expect(advanceConsoleValueWait(state, "log", "later", OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS + 1).withheld).toBe(false);
  });
  it("guard: a same-level plain record ends that level's wait", () => {
    const state = wait();
    advanceConsoleValueWait(state, "log", "password:", 0);
    expect(advanceConsoleValueWait(state, "log", "QZ9first", 10).withheld).toBe(true);
    expect(advanceConsoleValueWait(state, "log", "plain", 20).withheld).toBe(false);
  });
  it("a withheld record that awaits restarts its own level", () => {
    const state = wait();
    advanceConsoleValueWait(state, "log", "password:", 0);
    expect(advanceConsoleValueWait(state, "log", "token:", 10).withheld).toBe(true);
    expect(advanceConsoleValueWait(state, "log", "QZ9value", 20).withheld).toBe(true);
  });
  it("two levels wait at once", () => {
    const state = wait();
    advanceConsoleValueWait(state, "log", "password:", 0);
    advanceConsoleValueWait(state, "error", "token:", 5);
    expect(advanceConsoleValueWait(state, "error", "QZ9a", 10).withheld).toBe(true);
    expect(advanceConsoleValueWait(state, "log", "QZ9b", 20).withheld).toBe(true);
  });
  it("the map holds at most 32 levels, and drops the oldest", () => {
    const state = wait();
    for (let index = 0; index < 40; index += 1) advanceConsoleValueWait(state, `level_${index}`, "password:", index);
    expect(advanceConsoleValueWait(state, "level_0", "QZ9a", 50).withheld).toBe(false);
    expect(advanceConsoleValueWait(state, "level_39", "QZ9b", 51).withheld).toBe(true);
  });
});

describe("round 16 item 2d: Bearer and an escaped line break or %20", () => {
  // BASE awaitsValue of each shape is recorded in the report table.
  it.each([
    "Authorization: Bearer \\n", "Bearer\\n", "Bearer\\n\\n", "Bearer%20", "Bearer%20\\n", "Bearer\\r\\n", "Bearer \\n%20", "Authorization: Bearer%20%20", "Authorization: Bearer\\t \\n"
  ])("%j at the end awaits a value", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
  });
  it.each(["Bearer \\n" + TOKEN, "Bearer%20\\n" + TOKEN, "Authorization: Bearer\\n\\n" + TOKEN, "Bearer \\n%20" + TOKEN, "Bearer\\r\\n" + TOKEN])("%j keeps no token fragment", (text) => {
    const out = redactPageLogConsoleText(text);
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("QZ9");
    expect(out).not.toContain("AbCd");
  });
});

describe("round 16 item 2 composed", () => {
  it("a 5000-char record ending in Authorization: Bearer \\n, an error record, then the token: the token is withheld", () => {
    const state = wait();
    expect(advanceConsoleValueWait(state, "log", "x".repeat(5000) + " Authorization: Bearer \\n", 0).record.awaitsValue).toBe(true);
    expect(advanceConsoleValueWait(state, "error", "boom", 10).withheld).toBe(false);
    expect(advanceConsoleValueWait(state, "log", TOKEN, 20).withheld).toBe(true);
  });
});

describe("round 16 item 3: Bearer needs a header context", () => {
  it.each(["He was the flag bearer", "the ring bearer", "sent Bearer", "pall bearer"])("%j does not await a value", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(false);
  });
  it.each([
    "Authorization: Bearer", "authorization bearer", "Bearer", '"Authorization": "Bearer"', 'headers={"Authorization":"Bearer', "Proxy-Authorization: Bearer", "token_type=Bearer", "Authorization: Bеarer", "x = bearer", "'Bearer", "Authorization\\nBearer", "PROXY-AUTHORIZATION Bearer"
  ])("guard: %j awaits a value", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
  });
});

describe("round 16 repair: Bearer after an authorization context anywhere before it", () => {
  const HEADER_SHAPES = [
    "Authorization => Bearer", "Authorization, Bearer", "Authorization is Bearer", "authorization header Bearer", "Authorization: [Bearer", "Authorization%3A Bearer",
    "authorization => bearer", "AUTHORIZATION => BEARER", "AuThOrIzAtIoN, BeArEr", "Authorization  =>  Bearer", "authorization%3a bearer", "Proxy-Authorization is Bearer",
    "Authorization: <Bearer", "request sent with Authorization header value Bearer"
  ];
  it.each(HEADER_SHAPES)("%j awaits a value", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
  });
  it.each(HEADER_SHAPES)("the next record of the same level after %j is withheld", (text) => {
    const state = wait();
    expect(advanceConsoleValueWait(state, "log", text, 0).withheld).toBe(false);
    expect(advanceConsoleValueWait(state, "log", TOKEN, 100).withheld).toBe(true);
  });
  it("a long text between the context and the word still awaits, up to the bound that is read", () => {
    expect(redactPageLogConsoleRecord(`Authorization ${"a ".repeat(100)}Bearer`).awaitsValue).toBe(true);
  });
  it.each(["He was the flag bearer", "the ring bearer", "pall bearer", "sent Bearer", "the author said the flag Bearer", "authority is the Bearer"])("guard: %j has no authorization context and does not await", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(false);
  });
});

describe("round 16 repair: more than 16 escape units after Bearer fail closed", () => {
  it.each([
    ["Bearer and 40 %20", "Bearer" + "%20".repeat(40)],
    ["Authorization: Bearer and 40 ' %20'", "Authorization: Bearer" + " %20".repeat(40)],
    ["5000 x, Bearer, mixed escapes and 40 \\n", "x".repeat(5000) + "Bearer \\n \\n " + "\\n".repeat(40)],
    ["Bearer and 40 \\n", "Bearer" + "\\n".repeat(40)],
    ["Bearer and 2000 %20", "Bearer" + "%20".repeat(2000)]
  ])("%s awaits a value", (_label, text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
  });
  it("guard: prose that ends in a few escaped line breaks does not await", () => {
    expect(redactPageLogConsoleRecord("just text" + "\\n".repeat(5)).awaitsValue).toBe(false);
  });
});

describe("round 16 repair 2: other credential contexts and control characters inside the word", () => {
  it.each([
    "password Bearer", "secret Bearer", "token Bearer", "access_token Bearer", "api key Bearer", "x-api-key Bearer", "jwt Bearer", "credentials Bearer", "cookie Bearer", "Authentication Bearer",
    "auth Bearer", "X-Auth Bearer", "header Bearer", "curl -H Bearer", "Basic Bearer", "the token is Bearer"
  ])("%j awaits a value", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
  });
  it.each([
    "Author\u0001ization x Bearer", "Author\\u0001ization x Bearer", "Author\\u0007ization x Bearer", "Author\\x00ization x Bearer", "Author%00ization x Bearer", "Author%01ization x Bearer", "Author&#0;ization x Bearer"
  ])("%j awaits a value (a control character inside the word is left out)", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
  });
  it.each(["the author said the flag Bearer", "use Bearer", "set Bearer", "got 401 Bearer"])("%j is prose with no credential context and does not await", (text) => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(false);
  });
});
