import { describe, expect, it } from "vitest";

import { configureSecrets, maskCutEnd, rememberSecret, scrubSecrets } from "./secret-by-name.js";
import { leakOf } from "./secret-oracle.test-support.js";

/** Made-up values: no real credential. */
function ownerWith(...entries: Array<readonly [string, string]>): object {
  const owner = {};
  configureSecrets(owner, { secretResolver: () => "unused" });
  for (const [name, value] of entries) rememberSecret(owner, name, value);
  return owner;
}
const form = (text: string): string => new URLSearchParams({ v: text }).toString().slice(2);

describe("browser secrets r8: the byte oracle fails when it should", () => {
  it("flags an unscrubbed literal %FF next to an encoded space", () => {
    expect(leakOf("http://h/?v=xx%FF%20yyyy", "xx%FF yyyy")).toBeDefined();
    expect(leakOf("http://h/?v=<secret:pw>", "xx%FF yyyy")).toBeUndefined();
  });

  it("flags the unscrubbed nested form encodings of a value with a space and a plus", () => {
    for (const value of ["a b+cdefgh", "p+q r+stuv"]) {
      for (const written of [form(form(value)), encodeURIComponent(form(value)), form(encodeURIComponent(value))]) {
        expect(leakOf(`http://h/?${written}`, value), `${value} as ${written}`).toBeDefined();
      }
    }
  });

  it("does not flag text that holds no part of the value", () => {
    expect(leakOf("http://h/a%20b/c?d=e+f", "Zq9-unrelated-value")).toBeUndefined();
  });
});

describe("browser secrets r8: a + is not folded into a space while decoding", () => {
  for (const value of ["a b+cdefgh", "p+q r+stuv"]) {
    const writings: Array<readonly [string, string]> = [
      ["URLSearchParams twice", form(form(value))],
      ["encodeURIComponent over URLSearchParams", encodeURIComponent(form(value))],
      ["URLSearchParams over encodeURIComponent", form(encodeURIComponent(value))],
    ];
    for (const [label, written] of writings) {
      it(`${JSON.stringify(value)} written with ${label} (${written}) is masked`, () => {
        const owner = ownerWith(["pw", value]);
        const scrubbed = scrubSecrets(owner, { url: `http://h/?q=${written}` }).url;
        expect(scrubbed).toBe("http://h/?q=<secret:pw>");
        expect(leakOf(scrubbed, value)).toBeUndefined();
      });
    }
  }
});

describe("browser secrets r8: a line over the cap", () => {
  it("a value with a space written partly encoded across the cap boundary is masked", () => {
    const value = "pass word 1234";
    const owner = ownerWith(["pw", value]);
    const filler = "q".repeat(65_530);
    const line = `${filler} ?v=pass word%201234 ${"z".repeat(40)}`;
    expect(line.length).toBeGreaterThan(65_536);
    const scrubbed = scrubSecrets(owner, { text: line }).text;
    expect(scrubbed).toContain("<secret:pw>");
    expect(scrubbed).not.toContain("word%201234");
  });
});

describe("browser secrets r8: a page-side cut of an encoded value", () => {
  const value = "pass word!1/xyzw";
  const twice = encodeURIComponent(encodeURIComponent(value));

  it("a double-encoded value cut at its middle before an ellipsis is masked", () => {
    const owner = ownerWith(["pw", value]);
    const cut = twice.slice(0, 40);
    const scrubbed = scrubSecrets(owner, { text: `http://h/?v=${cut}...` }).text;
    expect(scrubbed).toContain("<secret:pw>");
    expect(scrubbed).not.toContain("pass%2520");
  });

  it("a double-encoded value cut at the end of a field is masked by maskCutEnd", () => {
    const owner = ownerWith(["pw", value]);
    const scrubbed = maskCutEnd(owner, `http://h/?v=${twice.slice(0, 40)}`);
    expect(scrubbed).toContain("<secret:pw>");
    expect(scrubbed).not.toContain("pass%2520");
  });

  it("a cut of a run that holds no part of a value is left as it is", () => {
    const owner = ownerWith(["pw", value]);
    expect(maskCutEnd(owner, "http://h/?v=nothing%20here")).toBe("http://h/?v=nothing%20here");
  });
});

describe("browser secrets r8: dot segments, entities and the whole-run marker", () => {
  it("a path value with an encoded dot segment keeps the part the parser leaves masked", () => {
    const value = "ab/%2e%2e/cdefgh";
    const owner = ownerWith(["pw", value]);
    const pathname = new URL(`http://h/${value}`).pathname;
    expect(pathname).toBe("/cdefgh");
    expect(scrubSecrets(owner, { url: `http://h${pathname}` })).toEqual({ url: "http://h/<secret:pw>" });
  });

  it("a value that holds & and a space, written with an HTML entity and an escape, is masked", () => {
    const owner = ownerWith(["pw", "a&b cdef"]);
    expect(scrubSecrets(owner, { html: 'href="http://h/?v=a&amp;b%20cdef"' })).toEqual({ html: 'href="http://h/?v=<secret:pw>"' });
    expect(scrubSecrets(owner, { html: "a&quot;b" })).toEqual({ html: "a&quot;b" });
  });

  it("a value with a quote written as &quot; and an escape is masked", () => {
    const owner = ownerWith(["pw", 'ab"cd 1234']);
    expect(scrubSecrets(owner, { html: "x=ab&quot;cd%201234 y" })).toEqual({ html: "x=<secret:pw> y" });
  });

  it("a whole-run mask names no secret", () => {
    const owner = ownerWith(["pw", "pass word!1/x"]);
    let written = "pass word!1/x";
    for (let round = 0; round < 4; round += 1) written = encodeURIComponent(written);
    expect(scrubSecrets(owner, { url: `http://h/?v=${written}` })).toEqual({ url: "<secret:url-run>" });
    expect(scrubSecrets(owner, { url: `${"ab%41".repeat(20_000)}` })).toEqual({ url: "<secret:url-run>" });
  });
});

describe("browser secrets r8: bounds", () => {
  it("a run just under the cap that is full of escapes is decoded against 50 values in a bounded time", () => {
    const owner = ownerWith(...Array.from({ length: 50 }, (_unused, index): [string, string] => [`v${index}`, `Zq${index}-unrelated-value-${index}`]));
    const run = "a%20b%2Bc".repeat(7_270);
    expect(run.length).toBeLessThan(65_536);
    expect(run.length).toBeGreaterThan(65_000);
    const started = performance.now();
    expect(scrubSecrets(owner, { url: run })).toEqual({ url: run });
    const elapsed = performance.now() - started;
    console.info(`r8 bounds: a ${run.length}-character run of escapes against 50 values in ${Math.round(elapsed)} ms`);
    expect(elapsed).toBeLessThan(10_000);
  });

  it("a dense run of ellipses with no whitespace is scrubbed in a bounded time and comes out unchanged", () => {
    const owner = ownerWith(["pw", "Zq9-unrelated-value"]);
    for (const text of ["abcdefgh...".repeat(9_000), "...%20".repeat(9_000), `${"a%20b%20...%20c%20d%20e%20f%20g%20h%20i\n".repeat(5_000)}`]) {
      const started = performance.now();
      expect(scrubSecrets(owner, { text })).toEqual({ text });
      const elapsed = performance.now() - started;
      console.info(`r8 bounds: ${text.length} characters of dense ellipses in ${Math.round(elapsed)} ms`);
      expect(elapsed).toBeLessThan(3_000);
    }
  });
});
