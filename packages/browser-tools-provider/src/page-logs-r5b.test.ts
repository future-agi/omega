import { describe, expect, it } from "vitest";

import { redactPageLogConsoleText } from "./page-logs.js";

/** Every credential-looking value here is made up. */
const SECRET = "made-up";
const kept = (input: string): string => redactPageLogConsoleText(input);
const stringified = (text: string): string[] => {
  const once = JSON.stringify({ msg: text });
  const twice = JSON.stringify(once);
  return [text, once, twice];
};

describe("round 5b item 1: an even run of backslashes before a quote keeps no value", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["token= and two backslashes", `token=\\\\"${SECRET}"`],
    ["token: and two backslashes, no space", `token:\\\\"${SECRET}"`],
    ["token= and four backslashes", `token=\\\\\\\\"${SECRET}"`],
    ["secret= and two backslashes before a single quote", `secret=\\\\'${SECRET}'`],
  ];
  for (const [name, input] of cases) {
    it(`redacts ${name}, as written and stringified once and twice`, () => {
      for (const text of stringified(input)) expect(kept(text)).not.toContain(SECRET);
    });
  }
  it("keeps the round 4 stringified forms redacted", () => {
    for (const value of ["two made-up-tail", "a,b made-up-tail", "a;made-up-tail", "a&made-up-tail"]) {
      for (const text of stringified(`password="${value}"`)) expect(kept(text)).not.toContain("made-up-tail");
    }
    for (const text of stringified(`token = "two ${SECRET}"`)) expect(kept(text)).not.toContain(SECRET);
    for (const text of stringified(`secret='two ${SECRET}'`)) expect(kept(text)).not.toContain(SECRET);
  });
});

describe("round 5b item 2: an HTML quote entity inside a stringified value does not cut it", () => {
  it("redacts apiKey with &quot; inside, stringified twice", () => {
    const out = kept(JSON.stringify(JSON.stringify({ apiKey: `&quot;${SECRET}` })));
    expect(out).not.toContain(SECRET);
  });
  it("redacts password with &quot; inside, stringified once and twice", () => {
    for (const text of [JSON.stringify({ password: `two&quot;${SECRET} words` }), JSON.stringify(JSON.stringify({ password: `two&quot;${SECRET} words` }))]) {
      const out = kept(text);
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain("words");
    }
  });
  it("redacts the &#34; form at depth 2", () => {
    const out = kept(JSON.stringify(JSON.stringify({ password: `two&#34;${SECRET} words` })));
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain("words");
  });
  it("still reads an entity-quoted pair and key", () => {
    for (const input of [`{&quot;token&quot;:&quot;${SECRET}&quot;}`, `password=&#34;aa ${SECRET}&#34;`, `{&quot;password&quot;:&quot;aa ${SECRET}&quot;}`]) {
      expect(kept(input)).not.toContain(SECRET);
    }
  });
});

describe("round 5b item 3: a key longer than the key bounds still reaches its credential word", () => {
  const shapes: readonly (readonly [string, string])[] = [
    ["_ before the word, 200 characters", `${"x".repeat(200)}_token=${SECRET}`],
    ["_ separated repeats", `${"a_".repeat(70)}password: ${SECRET}`],
    ["- separated repeats", `${"data-".repeat(30)}session=${SECRET}`],
    ["camelCase Password, 130 characters", `${"x".repeat(130)}Password=${SECRET}`],
    ["camelCase ApiKey with a colon", `${"x".repeat(130)}ApiKey: ${SECRET}`],
    ["a dot separator", `${"a".repeat(130)}.token=${SECRET}`],
    ["a colon separator", `${"a".repeat(130)}:token=${SECRET}`],
    ["no separator at all", `${"a".repeat(130)}token=${SECRET}`],
  ];
  for (const [name, input] of shapes) {
    it(`redacts ${name}`, () => {
      expect(kept(input)).not.toContain(SECRET);
    });
  }
  it("keeps author= and a plain long word unchanged", () => {
    expect(kept(`${"x".repeat(200)}_author=${SECRET}`)).toContain(SECRET);
    expect(kept(`${"word ".repeat(40)}done`)).toBe(`${"word ".repeat(40)}done`);
  });
  it("keeps the worst-case inputs within the budget", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["2047 backslashes, a quote, 2040 backslashes and x", `${"\\".repeat(2047)}"${"\\".repeat(2040)}x`],
      ["2047 backslashes, a quote, then -token repeated", `${"\\".repeat(2047)}"${"-token".repeat(340)}`],
      ["-token repeated 680 times", "-token".repeat(680)],
      ["token_ repeated 680 times then =", `${"token_".repeat(680)}=x`],
      ["4000 x then token", `${"x".repeat(4000)}token`],
    ];
    for (const [name, input] of cases) {
      const started = performance.now();
      kept(input);
      const elapsed = performance.now() - started;
      process.stdout.write(`worst-case ${name}: ${elapsed.toFixed(1)} ms\n`);
      expect(elapsed, name).toBeLessThan(400);
    }
  });
});
