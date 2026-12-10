import { describe, expect, it } from "vitest";

import { configureSecrets, scrubSecrets } from "./secret-by-name.js";
import { rememberSecret } from "./secret-by-name.js";
import { leakOf, percentDecodeBytes } from "./secret-oracle.test-support.js";

/** Every text a reader could get from `text` by decoding it up to three times (bytes, latin-1 view), for the tests that check a few substrings. */
function decodings(text: string): string[] {
  const all: string[] = [];
  let level: Buffer = Buffer.from(text, "utf8");
  for (let depth = 0; depth <= 3; depth += 1) { all.push(level.toString("latin1")); level = percentDecodeBytes(level); }
  return all;
}


/** The fixed seed of the property test, printed when a generated value fails. Made-up: no real credential. */
const SEED = 0x5eed1234;

function ownerWith(...entries: Array<readonly [string, string]>): object {
  const owner = {};
  configureSecrets(owner, { secretResolver: () => "unused" });
  for (const [name, value] of entries) rememberSecret(owner, name, value);
  return owner;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("browser secrets r7: URL text is masked by decoding it (unit)", () => {
  const CASES: Array<readonly [label: string, value: string, written: string, masked: string]> = [
    ["a literal %FF next to an encoded space", "xx%FF yyyy", "http://h/?v=xx%FF%20yyyy", "http://h/?v=<secret:pw>"],
    ["a literal %C3 next to an encoded space", "ab%C3 cd", "http://h/?v=ab%C3%20cd", "http://h/?v=<secret:pw>"],
    ["a literal %9C next to an encoded quote", "ab%9C'cdef", "http://h/?v=ab%9C%27cdef", "http://h/?v=<secret:pw>"],
    ["a quote before a fragment", "a'bcd#efgh", "http://h/?v=a%27bcd#efgh", "http://h/?v=<secret:pw>"],
    ["a space beside a literal %41", "a b%41c", "http://h/?v=a%20b%41c", "http://h/?v=<secret:pw>"],
    ["a value that ends in a space", "pass word12 ", "http://h/?v=pass%20word12", "http://h/?v=<secret:pw>"],
    ["a plus written form-style next to a literal escape", "a b%FFcdefg", "http://h/?v=a+b%FFcdefg", "http://h/?v=<secret:pw>"],
    ["a path value with encoded dots", "abcd..efgh", "http://h/abcd%2e%2eefgh", "http://h/<secret:pw>"],
  ];

  for (const [label, value, written, masked] of CASES) {
    it(`${label}: ${JSON.stringify(value)} written as ${written} is masked in a url field and in a tab title`, () => {
      const owner = ownerWith(["pw", value]);
      expect(scrubSecrets(owner, { url: written })).toEqual({ url: masked });
      expect(scrubSecrets(owner, { tabs: [{ title: `Page ${written}`, url: written }] })).toEqual({ tabs: [{ title: `Page ${masked}`, url: masked }] });
    });
  }

  it("a value written once, twice and three times encoded is masked", () => {
    const value = "pass word!1/x";
    const owner = ownerWith(["pw", value]);
    const once = encodeURIComponent(value);
    const twice = encodeURIComponent(once);
    const thrice = encodeURIComponent(twice);
    for (const written of [once, twice, thrice]) expect(scrubSecrets(owner, { url: `http://h/?v=${written}` })).toEqual({ url: "http://h/?v=<secret:pw>" });
  });

  it("a four-times-encoded run that decodes towards the value is masked whole, not passed", () => {
    const value = "pass word!1/x";
    const owner = ownerWith(["pw", value]);
    let written = value;
    for (let round = 0; round < 4; round += 1) written = encodeURIComponent(written);
    const url = `http://h/?v=${written}`;
    const scrubbed = scrubSecrets(owner, { url }).url;
    expect(scrubbed).toBe("<secret:url-run>");
    expect(scrubbed).not.toContain("%25");
  });

  it("a value split across an encoded part and a literal part is masked", () => {
    const owner = ownerWith(["pw", "abcdef"]);
    expect(scrubSecrets(owner, { url: "http://h/?v=ab%63def" })).toEqual({ url: "http://h/?v=<secret:pw>" });
  });

  it("two remembered values whose spans overlap end fully masked: no byte of either survives", () => {
    const owner = ownerWith(["first", "abcdefgh"], ["second", "efghijkl"]);
    const scrubbed = scrubSecrets(owner, { url: "http://h/?v=abcd%65fghijkl" }).url;
    expect(scrubbed).toContain("<secret:first>");
    expect(scrubbed).toContain("<secret:second>");
    for (const text of decodings(scrubbed)) {
      expect(text).not.toMatch(/abcd|efgh|ijkl|fghi/u);
    }
  });

  it("ordinary URLs with no secret in them come out unchanged", () => {
    const owner = ownerWith(["pw", "Zq9-unrelated-value"]);
    const links = Array.from({ length: 50 }, (_unused, index) => `link "Item ${index}" /url: https://example.test/a%20b/c%C3%A9/${index}?q=x+y&r=${index}%2F${index}#frag-${index}`);
    const text = links.join("\n");
    expect(scrubSecrets(owner, { text })).toEqual({ text });
    expect(scrubSecrets(owner, { url: "http://h/100%25/?a=b+c" })).toEqual({ url: "http://h/100%25/?a=b+c" });
  });

  it("a run longer than the cap that holds a % or a + is masked whole; one with neither still gets the plain match (the decoder is not reached)", () => {
    const value = "pass word!1/x";
    const owner = ownerWith(["pw", value]);
    const started = performance.now();
    const long = `${"ab%41".repeat(200_000)}`;
    expect(long.length).toBe(1_000_000);
    expect(scrubSecrets(owner, { url: long })).toEqual({ url: "<secret:url-run>" });
    const plain = `${"x".repeat(500_000)}${value}${"y".repeat(499_000)}`;
    const scrubbed = scrubSecrets(owner, { url: plain }).url;
    expect(scrubbed).not.toContain(value);
    expect(scrubbed).toContain("<secret:pw>");
    const untouched = "x".repeat(1_000_000);
    expect(scrubSecrets(owner, { url: untouched })).toEqual({ url: untouched });
    const elapsed = performance.now() - started;
    console.info(`r7 bounds: the over-cap whole mask, the plain match and an untouched run, each 1,000,000 characters and none reaching the decoder, in ${Math.round(elapsed)} ms`);
    expect(elapsed).toBeLessThan(5_000);
  });

  it("the decoder and the cut-prefix mask are linear on a run that would make a naive scan quadratic", () => {
    const value = `${"a".repeat(3_000)}b`;
    const owner = ownerWith(["pw", value]);
    const started = performance.now();
    const hay = `http://h/?${"a".repeat(60_000)}%41`;
    scrubSecrets(owner, { url: hay });
    const elapsed = performance.now() - started;
    console.info(`r7 bounds: the decoder and the cut-prefix mask on a 60,000-character run against a 3,001-byte value in ${Math.round(elapsed)} ms`);
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe("browser secrets r7: no serialization of a generated value survives decoding (property)", () => {
  const HIGH_BYTES = ["%80", "%9C", "%C3", "%E2", "%FF", "%a9"];
  const alphabet = Array.from({ length: 95 }, (_unused, index) => String.fromCharCode(0x20 + index));

  function generate(random: () => number): string {
    for (;;) {
      const length = 8 + Math.floor(random() * 17);
      let value = "";
      while (value.length < length) value += random() < 0.08 ? (HIGH_BYTES[Math.floor(random() * HIGH_BYTES.length)] as string) : (alphabet[Math.floor(random() * alphabet.length)] as string);
      if (value.length >= 8) return value;
    }
  }

  function serializations(value: string): string[] {
    const form = (text: string): string => new URLSearchParams({ v: text }).toString().slice(2);
    const out: string[] = [encodeURIComponent(value), encodeURI(value), new URLSearchParams({ v: value }).toString(), form(form(value)), encodeURIComponent(form(value)), form(encodeURIComponent(value))];
    const attempt = (build: () => string): void => { try { out.push(build()); } catch { /* a value the parser rejects has no such serialization */ } };
    attempt(() => `http://h${new URL(`http://h/${value}`).pathname}`);
    attempt(() => `http://h/${new URL(`http://h/?${value}`).search}`);
    attempt(() => `http://h/${new URL(`http://h/#${value}`).hash}`);
    attempt(() => new URL(`http://h/?${value}`).href);
    attempt(() => new URL(`http://h/${value}`).href);
    attempt(() => new URL(`http://h/#${value}`).href);
    return out;
  }

  it(`500 generated values (seed ${SEED}) are not recoverable by decoding the scrubbed text`, () => {
    const random = mulberry32(SEED);
    for (let index = 0; index < 500; index += 1) {
      const value = generate(random);
      const owner = ownerWith(["pw", value]);
      for (const written of serializations(value)) {
        for (const wrapper of [(text: string) => text, (text: string) => `http://h/?v=${text}`, (text: string) => `Tab: ${text} - done`]) {
          const scrubbed = scrubSecrets(owner, { url: wrapper(written) }).url;
          const leak = leakOf(scrubbed, value);
          if (leak !== undefined) throw new Error(`seed ${SEED}, value #${index} ${JSON.stringify(value)}, written ${JSON.stringify(wrapper(written))}, scrubbed ${JSON.stringify(scrubbed)}: ${leak}`);
        }
      }
    }
  }, 120_000);
});

describe("browser secrets r7: review findings (unit)", () => {
  it("a value with an astral character is masked when the run also holds an escape", () => {
    const owner = ownerWith(["pw", "😀abcd 1234"], ["pw2", "pw😀 1234abcd"]);
    expect(scrubSecrets(owner, { url: "see http://h/?q=😀abcd%201234 end" })).toEqual({ url: "see http://h/?q=<secret:pw> end" });
    expect(scrubSecrets(owner, { url: "http://h/?q=pw😀%201234abcd" })).toEqual({ url: "http://h/?q=<secret:pw2>" });
  });

  it("a value that holds a space, a quote or an angle bracket is masked when the page writes it partly encoded", () => {
    const cases: Array<readonly [string, string]> = [
      ["pass word 1234", "pass word%201234"],
      ["secret value1", "secret value%31"],
      ['abc"d1234', 'abc"d%31234'],
      ["a<b>c-secret1", "a<b>c-secret%31"],
    ];
    for (const [value, written] of cases) {
      const owner = ownerWith(["pw", value]);
      const scrubbed = scrubSecrets(owner, { text: `before ${written} after` }).text;
      expect(scrubbed, value).toBe("before <secret:pw> after");
    }
  });

  it("a plus that the last of three decodings produces is read as a space", () => {
    const owner = ownerWith(["pw", "abcd 1234"]);
    expect(scrubSecrets(owner, { url: "http://h/?v=abcd%25252B1234" })).toEqual({ url: "http://h/?v=<secret:pw>" });
  });

  it("a long text of one-token lines with no secret comes out unchanged, even with a % in it", () => {
    const owner = ownerWith(["pw", "Qw7mk9zpLr4"]);
    const lines = Array.from({ length: 4_000 }, (_unused, index) => `https://example.com/page/${index}`);
    const plain = lines.join("\n");
    expect(plain.length).toBeGreaterThan(65_536);
    expect(scrubSecrets(owner, { text: plain })).toEqual({ text: plain });
    const withEscape = `${plain}\nhttps://example.com/a%20b`;
    expect(scrubSecrets(owner, { text: withEscape })).toEqual({ text: withEscape });
    const found = `${plain}\nhttps://example.com/?v=Qw7mk9z%70Lr4`;
    expect(scrubSecrets(owner, { text: found }).text.endsWith("https://example.com/?v=<secret:pw>")).toBe(true);
  });

  it("a 1 MB snapshot-like text with 50 remembered values none of which is in it is scrubbed in a bounded time and comes out unchanged", () => {
    const random = mulberry32(SEED);
    const owner = ownerWith(...Array.from({ length: 50 }, (_unused, index): [string, string] => [`v${index}`, `Zq${Math.floor(random() * 1e9)}-unrelated-${index}`]));
    const text = Array.from({ length: 20_000 }, (_unused, index) => `  - link "Item ${index}" [ref=e${index}]: /url: https://example.test/a/${index}?q=x+y%20z`).join("\n");
    expect(text.length).toBeGreaterThan(1_000_000);
    const started = performance.now();
    expect(scrubSecrets(owner, { text })).toEqual({ text });
    const elapsed = performance.now() - started;
    console.info(`r7 bounds: a ${text.length}-character snapshot-like text with 50 values in ${Math.round(elapsed)} ms`);
    expect(elapsed).toBeLessThan(10_000);
  }, 60_000);
});
