import { describe, expect, it } from "vitest";

import { OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS, PageLogs, recordPageConsoleMessage, redactPageLogConsoleRecord, redactPageLogConsoleText } from "./page-logs.js";

/**
 * Round 12: the console redactor reads four more forms that earlier rounds left unread: an escape nested past the decode
 * depth, a bare `key` or `refresh` that holds a credential-looking value, a dotted name that ends in `key`, and a value
 * logged in the record after its name. Every credential-looking value here is made up and carries the marker `QZ9`.
 */
const MARK = "QZ9";
const DEPTHS = [0, 1, 2, 3] as const;
/** Upper case, lower case and digits, 34 characters: reads as a credential. */
const TOKEN_LIKE = `Zk9xQ2mW7vB3nR8tY5uP1sD4fG6hJ0a${MARK}`;

function stringifyTimes(text: string, depth: number): string {
  let out = text;
  for (let level = 0; level < depth; level += 1) out = JSON.stringify(out);
  return out;
}

function leakingDepths(text: string, marker: string = MARK): number[] {
  return DEPTHS.filter((depth) => redactPageLogConsoleText(stringifyTimes(text, depth)).includes(marker));
}

function redactsAtEveryDepth(forms: readonly string[], marker: string = MARK): void {
  for (const record of forms) {
    it(`redacts ${JSON.stringify(record)} at depths 0 to 3`, () => {
      expect(leakingDepths(record, marker)).toEqual([]);
    });
  }
}

function staysUnchanged(forms: readonly string[]): void {
  for (const line of forms) {
    it(`keeps ${JSON.stringify(line)}`, () => {
      expect(redactPageLogConsoleText(line)).toBe(line);
    });
  }
}

/** The text of `escape`, written so that decoding it 9 times is needed to reach `%74` (`t`): 8 levels still leave an escape. */
const NESTED_PAST_CAP = `%${"25".repeat(8)}74`;

describe("round 12 item 1: an escape nested past the decode depth redacts from its first character", () => {
  it("cuts the record at the first escape that is still there after 8 decodings", () => {
    expect(redactPageLogConsoleText(`ok ${NESTED_PAST_CAP}oken=${MARK}`)).toBe("ok [REDACTED]");
  });
  it("cuts when the record holds text before and after the escape, whatever it is", () => {
    const out = redactPageLogConsoleText(`GET /a ${NESTED_PAST_CAP} then plain words ${MARK}`);
    expect(out).toBe("GET /a [REDACTED]");
  });
  redactsAtEveryDepth([
    `${NESTED_PAST_CAP}oken=${MARK}`, `x: ${NESTED_PAST_CAP}oken: ${MARK}`, `${"%25".repeat(12)}74oken=${MARK}`, `to%${"25".repeat(8)}6ben=${MARK}`,
    `%${"25".repeat(9)}70assword=${MARK}`,
  ]);
  it("leaves an escape that decodes within 8 levels to the key reader", () => {
    expect(redactPageLogConsoleText(`%${"25".repeat(7)}74oken=${MARK}`)).toBe(`%${"25".repeat(7)}74oken=[REDACTED]`);
    expect(redactPageLogConsoleText("a%20b and %41")).toBe("a%20b and %41");
  });
});

describe("round 12 item 2: a bare key or refresh that holds a credential-looking value", () => {
  redactsAtEveryDepth([
    `key=${TOKEN_LIKE}`, `refresh=${TOKEN_LIKE}`, `key: ${TOKEN_LIKE}`, `refresh: ${TOKEN_LIKE}`, `{"key":"${TOKEN_LIKE}"}`, `{"refresh": "${TOKEN_LIKE}"}`,
    `KEY=${TOKEN_LIKE}`, `Refresh = ${TOKEN_LIKE}`, `get ?key=${TOKEN_LIKE}&x=1`, `opts key=${TOKEN_LIKE} done`,
    `key=sk-${MARK}abc`, `key=ghp_${MARK}abc`, `refresh=xoxb-${MARK}`, `key=AKIA${MARK}`, `refresh=eyJ${MARK}`, `key: "eyJhbGciOi${MARK}"`,
    `key=Aa1!${MARK}Bb2@Cc3#Dd4$`, `refresh=${"a1B2".repeat(70)}${MARK}`,
  ]);
  it("keeps the text before the key and the key itself, and cuts the value", () => {
    expect(redactPageLogConsoleText(`sent key=${TOKEN_LIKE} twice`)).toBe("sent key=[REDACTED]");
    expect(redactPageLogConsoleText(`{"refresh":"${TOKEN_LIKE}"}`)).toBe('{"refresh":"[REDACTED]');
  });
  staysUnchanged([
    "key=enter", "refresh=true", "key=QZ9", "refresh=QZ9", "key=ArrowDown", "key: Enter", "refresh=30000", "key=1234567890123456", "refresh=1234567890ABCDEF",
    "key=some-long-plain-words-here", "refresh=abcdefghijklmnopqrstuvwxyz", "key=ABCDEFGHIJKLMNOPQRSTUVWXYZ", "key=sk", "pressed key=a", "refresh=",
  ]);
});

describe("round 12 item 2, long values of two kinds: a bare key or refresh that holds 20 or more characters with a letter and a digit", () => {
  /** 32 lower-case hex digits, 26 base32 characters (A-Z and 2-7) and 20 letters and digits: each has two kinds only. */
  const VALUES = [
    { label: "a 32-character lower-case hex value", value: "3f9a1c7e5b2d8046a1f3c9e7b5d20486", marker: "5b2d8046" },
    { label: "a 26-character base32 value", value: "JBSWY3DPEHPK3PXPJBSWY3DPE2", marker: "EHPK3PXP" },
    { label: "a 20-character value of letters and digits", value: "k3m9x2q7w5v1n8b4c6z0", marker: "w5v1n8b4" }
  ];
  for (const { label, value, marker } of VALUES) {
    describe(label, () => {
      redactsAtEveryDepth([`key=${value}`, `refresh=${value}`, `key: ${value}`, `refresh: ${value}`, `{"key":"${value}"}`, `opts key=${value} done`], marker);
      it("keeps the key and cuts the value", () => {
        expect(redactPageLogConsoleText(`sent key=${value} twice`)).toBe("sent key=[REDACTED]");
        expect(redactPageLogConsoleText(`refresh=${value}`)).toBe("refresh=[REDACTED]");
      });
    });
  }
  staysUnchanged([
    "key=abc123def456ghi789a", "refresh=abc123def456ghi789a", "key=3f9a1c7e5b2d8046", "refresh=JBSWY3DPEHPK3PXP",
    "key=abcdefghijklmnopqrstuvwxyz", "refresh=ABCDEFGHIJKLMNOPQRSTUVWXYZ", "key=123456789012345678901234", "refresh=123456789012345678901234"
  ]);
});

describe("round 12 item 3: a dotted name that ends in a credential word", () => {
  redactsAtEveryDepth([
    `client.key: ${MARK}`, `client.key=${MARK}`, `config.client.key = ${MARK}`, `{"client.key":"${MARK}"}`, `ssl.key: ${MARK}`, `tls.private.key=${MARK}`,
    `server.KEY=${MARK}`, `app-1.key => ${MARK}`, `a_b.key: ${MARK}`, `db.password: ${MARK}`, `my.app.token=${MARK}`, `x.y.secret: ${MARK}`,
  ]);
  it("keeps the dotted name and the separator and cuts the value", () => {
    expect(redactPageLogConsoleText(`loaded client.key: ${MARK} ok`)).toBe("loaded client.key: [REDACTED]");
  });
  staysUnchanged([
    "loaded client.key from disk", "client.keyboard: x", "the client.key file", "client.key", "key.value=5", "see client.keys: a", "open /etc/ssl/client.key and go",
  ]);
});

describe("round 12 item 4: a record that ends where a value is still to come", () => {
  const awaiting = (text: string): boolean => redactPageLogConsoleRecord(text).awaitsValue;
  it("is flagged when it ends with a credential name and its separator", () => {
    for (const text of ["password:", "token=", "api_key: ", "Authorization:", "Bearer:", "client.key:", "db.password =>", "\"secret\":", "x-api-key=", "Your token is:", "log in, password:", "p\u0061ssword:", "\u0070\u0061ssword:"]) {
      expect(awaiting(text), text).toBe(true);
    }
  });
  it("is flagged when it holds a credential and ends with a separator", () => {
    expect(awaiting(`password: ${MARK} then token=`)).toBe(true);
  });
  it("is not flagged when the record has a value, or no credential name", () => {
    for (const text of ["password: hunter2", "token=abc", "key:", "refresh=", "user:", "done", "status=", "a b c", "", "the token", "https://h/p?x=1:"]) {
      expect(awaiting(text), text).toBe(false);
    }
  });
  it("leaves the text of the record as the redactor gives it", () => {
    expect(redactPageLogConsoleRecord("password:").text).toBe("password:");
    expect(redactPageLogConsoleRecord("token=").text).toBe("token=");
    expect(redactPageLogConsoleRecord("password: abc").text).toBe("password: [REDACTED]");
  });

  const texts = (logs: PageLogs): string[] => logs.console.read(0, 100).entries.map((entry) => entry.value.text);
  it("withholds the next record of the same level within the window, whatever it says", () => {
    const logs = new PageLogs();
    recordPageConsoleMessage(logs, "log", "password:", 1000);
    recordPageConsoleMessage(logs, "log", "hello there", 1400);
    recordPageConsoleMessage(logs, "log", "after that", 1500);
    expect(texts(logs)).toEqual(["password:", "[REDACTED]", "after that"]);
  });
  it("withholds a record at exactly the end of the window and keeps one a millisecond later", () => {
    const edge = new PageLogs();
    recordPageConsoleMessage(edge, "log", "password:", 5000);
    recordPageConsoleMessage(edge, "log", MARK, 5000 + OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS);
    expect(texts(edge)).toEqual(["password:", "[REDACTED]"]);
    const late = new PageLogs();
    recordPageConsoleMessage(late, "log", "password:", 5000);
    recordPageConsoleMessage(late, "log", MARK, 5001 + OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS);
    expect(texts(late)).toEqual(["password:", MARK]);
  });
  it("keeps a record of another level, and the wait of the first level goes on", () => {
    const logs = new PageLogs();
    recordPageConsoleMessage(logs, "log", "password:", 1000);
    recordPageConsoleMessage(logs, "error", MARK, 1100);
    recordPageConsoleMessage(logs, "log", `${MARK}b`, 1200);
    expect(texts(logs)).toEqual(["password:", MARK, "[REDACTED]"]);
  });
  it("chains: a withheld record that ends where a value is still to come withholds the next one", () => {
    const logs = new PageLogs();
    recordPageConsoleMessage(logs, "log", "token=", 1000);
    recordPageConsoleMessage(logs, "log", "secret:", 1100);
    recordPageConsoleMessage(logs, "log", MARK, 1200);
    recordPageConsoleMessage(logs, "log", `${MARK}b`, 1300);
    expect(texts(logs)).toEqual(["token=", "[REDACTED]", "[REDACTED]", `${MARK}b`]);
  });
  it("does not carry over from a record without a pending value, and keeps each page apart", () => {
    const first = new PageLogs();
    const second = new PageLogs();
    recordPageConsoleMessage(first, "log", "password:", 1000);
    recordPageConsoleMessage(second, "log", MARK, 1100);
    recordPageConsoleMessage(first, "log", "x", 1200);
    expect(texts(second)).toEqual([MARK]);
    expect(texts(first)).toEqual(["password:", "[REDACTED]"]);
  });
  it("redacts a record that follows by its own rules when no value was pending", () => {
    const logs = new PageLogs();
    recordPageConsoleMessage(logs, "log", "token: abc", 1000);
    recordPageConsoleMessage(logs, "log", "ok", 1100);
    expect(texts(logs)).toEqual(["token: [REDACTED]", "ok"]);
  });
  it("a clock that moves back does not withhold", () => {
    const logs = new PageLogs();
    recordPageConsoleMessage(logs, "log", "password:", 2000);
    recordPageConsoleMessage(logs, "log", MARK, 1000);
    expect(texts(logs)).toEqual(["password:", MARK]);
  });
});

describe("round 12: cost stays linear on the new paths", () => {
  const repeat = (unit: string, size: number): string => unit.repeat(Math.max(1, Math.ceil(size / unit.length))).slice(0, size);
  const shapes: Record<string, (size: number) => string> = {
    "bare key with short values": (size) => repeat("key=ab ", size),
    "bare key with credential-looking values": (size) => repeat(`key=${TOKEN_LIKE} `, size),
    "key equals chains": (size) => repeat("key=", size),
    "refresh and key words": (size) => repeat("refresh:key=", size),
    "dotted names": (size) => repeat("a.key=", size),
    "dotted names with blanks": (size) => repeat("a.key   ", size),
    "a dot run then key": (size) => `${".".repeat(Math.max(0, size - 8))}.key: ab`,
    "escape nested past the depth": (size) => repeat(`${NESTED_PAST_CAP}x`, size),
    "credential names that end the record": (size) => `${repeat("password: x ", size - 9)}password:`,
  };
  const time = (text: string): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      let calls = 0;
      const started = performance.now();
      while (performance.now() - started < 20 || calls < 3) {
        redactPageLogConsoleText(text);
        calls += 1;
      }
      best = Math.min(best, (performance.now() - started) / calls);
    }
    return best;
  };
  const RATIO_BOUND = 32;
  for (const [name, make] of Object.entries(shapes)) {
    it(`shape ${name}: the cost of 4096 characters is at most ${RATIO_BOUND} times the cost of 256`, () => {
      const small = make(256);
      const large = make(4096);
      expect(small.length).toBeLessThanOrEqual(256);
      expect(large.length).toBeLessThanOrEqual(4096);
      time(small);
      const smallMs = time(small);
      const largeMs = time(large);
      const ratio = largeMs / Math.max(smallMs, 0.02);
      process.stdout.write(`round 12 linear ${name}: ${smallMs.toFixed(3)} ms at 256, ${largeMs.toFixed(3)} ms at 4096, ratio ${ratio.toFixed(1)}\n`);
      expect(ratio).toBeLessThan(RATIO_BOUND);
      expect(largeMs).toBeLessThan(100);
    });
  }
});
