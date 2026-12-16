import { describe, expect, it } from "vitest";

import { redactPageLogConsoleText } from "./page-logs.js";

/**
 * Round 6: a differential fuzz over the credential forms the earlier rounds fixed one at a time. Every value is made up
 * and carries the marker `QZ9`; after redaction no marker may survive, whatever the key, separator, quoting, escaping,
 * stringify depth, nesting or second pair. The generator is seeded, so the corpus is the same on every run.
 */
const MARK = "QZ9";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Row = { readonly family: string; readonly text: string };

const WORDS = ["token", "secret", "password", "passwd", "passphrase", "pwd", "credential", "api_key", "apiKey", "access-key", "private_key", "session", "cookie", "auth", "Authorization", "client_secret", "accessToken"];
const SUFFIXES = ["", "", "", "s", "Id", "_value"];
const SEPARATORS = ["=", ":", ": ", " = ", "=>", " => ", " : "];
const QUOTES = ["", "\"", "'", "`", "&quot;", "&#34;", "&#x22;", "&apos;", "&#39;", "&#x27;"];
const SPECIALS = [",", ";", "&", "}", "]", "\"", "'", "`", " ", "\\", "-", ")"];

function prefixes(pick: <T>(items: readonly T[]) => T, rand: () => number): { readonly text: string; readonly family: string } {
  const kind = Math.floor(rand() * 9);
  const length = 1 + Math.floor(rand() * 300);
  switch (kind) {
    case 0: return { text: "", family: "key" };
    case 1: return { text: "x_", family: "key" };
    case 2: return { text: "my", family: "camel" };
    case 3: return { text: "a.b.", family: "dotted" };
    case 4: return { text: "a:b:", family: "colon-joined" };
    case 5: return { text: `${"ab".repeat(Math.ceil(length / 2))}${pick(["_", "-", ".", ":"])}`, family: "long-prefix" };
    case 6: return { text: "x".repeat(length), family: "long-no-separator" };
    case 7: return { text: Array.from({ length: Math.ceil(length / 3) }, () => pick(["a_", "b-", "c."])).join(""), family: "long-prefix" };
    default: return { text: "data-".repeat(1 + Math.floor(length / 5)), family: "long-prefix" };
  }
}

function value(pick: <T>(items: readonly T[]) => T, rand: () => number, tag: string): { readonly text: string; readonly shape: string } {
  const shape = Math.floor(rand() * 5);
  if (shape === 0) return { text: `${MARK}${tag}`, shape: "single" };
  if (shape === 1) return { text: `two ${MARK}${tag} words`, shape: "spaces" };
  if (shape === 2) return { text: `a${pick(SPECIALS)}${MARK}${tag}`, shape: "special" };
  if (shape === 3) return { text: `a${pick(SPECIALS)}b ${MARK}${tag}${pick(SPECIALS)}c d`, shape: "special-spaces" };
  return { text: `${MARK}${tag}${pick(SPECIALS)}${MARK}${tag}x`, shape: "special-twice" };
}

/** One pair: key, separator, quoted value, in a nesting. */
function pair(rand: () => number, tag: string): { readonly text: string; readonly family: string[] } {
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const families: string[] = [];
  const prefix = prefixes(pick, rand);
  families.push(prefix.family);
  const key = `${prefix.text}${pick(WORDS)}${pick(SUFFIXES)}`;
  const val = value(pick, rand, tag);
  families.push(`value-${val.shape}`);
  const separator = pick(SEPARATORS);
  const quote = pick(QUOTES);
  families.push(quote === "" ? "unquoted" : `quote-${quote}`);
  // An odd or even run of backslashes before each quote character, when the quote is a plain one.
  const slashes = quote === "\"" || quote === "'" ? "\\".repeat(pick([0, 0, 1, 2, 3, 4])) : "";
  if (slashes !== "") families.push(slashes.length % 2 === 1 ? "odd-backslashes" : "even-backslashes");
  const quotedValue = `${slashes}${quote}${val.text}${slashes}${quote}`;
  const quotedKey = rand() < 0.3 ? pick(["\"", "'"]) : "";
  if (quotedKey !== "") families.push("quoted-key");
  let text = `${quotedKey}${key}${quotedKey}${separator}${quotedValue}`;
  const nesting = pick(["plain", "member", "array", "nested", "call"] as const);
  families.push(`nest-${nesting}`);
  if (nesting === "member") text = `{${text}}`;
  else if (nesting === "array") text = `[${text}]`;
  else if (nesting === "nested") text = `{"a":{"b":[{${text}}]}}`;
  else if (nesting === "call") text = `login(${text})`;
  return { text, family: families };
}

function stringify(text: string, depth: number): string {
  let out = text;
  for (let level = 0; level < depth; level += 1) out = JSON.stringify(out);
  return out;
}

function generate(count: number, seed: number): Row[] {
  const rand = seeded(seed);
  const rows: Row[] = [];
  for (let index = 0; index < count; index += 1) {
    const depth = Math.floor(rand() * 4);
    const two = rand() < 0.35;
    const first = pair(rand, "a");
    const second = two ? pair(rand, "b") : undefined;
    const joiner = rand() < 0.5 ? " " : (["", ",", ";", "&", ", "][Math.floor(rand() * 5)] as string);
    const around = rand() < 0.5 ? "" : "before ";
    const line = `${around}${first.text}${second === undefined ? "" : `${joiner}${second.text}`}`;
    const text = stringify(line, depth);
    const families = [...first.family, `depth-${depth}`];
    if (second !== undefined) families.push("two-pair");
    rows.push({ family: families.join(" "), text });
  }
  return rows;
}

/** The deterministic part: the forms the review records list as leaking, and the obfuscated keys, at stringify depths 0-3. */
function listed(): Row[] {
  const lines: [string, string][] = [
    ["even-backslashes", `token=\\\\"${MARK}"`],
    ["even-backslashes", `token:\\\\"${MARK}"`],
    ["even-backslashes", `token=\\\\\\\\"${MARK}"`],
    ["even-backslashes", `secret=\\\\'${MARK}'`],
    ["even-backslashes", `token:\\\\"x" password="a,${MARK}-tail"`],
    ["entity-in-value", `{apiKey:'&quot;${MARK}'}`],
    ["entity-in-value", `{password:'two&quot;${MARK} words'}`],
    ["entity-in-value", `{password:'two&#34;${MARK} words'}`],
    ["entity-key-json", `{"apiKey":&quot;two ${MARK}&quot;}`],
    ["entity-key-json", `{"apiKey":&#34;two ${MARK}&#34;}`],
    ["entity-key-json", `{"apiKey":&apos;two ${MARK}&apos;}`],
    ["entity-key-json", `{&quot;token&quot;:&quot;a\\&quot;b ${MARK}&quot;}`],
    ["entity-key-json", `log x_api_key=&#34;a\\"${MARK} w&#34; end`],
    ["entity-colon", `password: &#34;two ${MARK}&#34;`],
    ["entity-colon", `token => &#34;${MARK}&#34;`],
    ["long-key", `${"x".repeat(200)}_token=${MARK}`],
    ["long-key", `${"a_".repeat(70)}password: ${MARK}`],
    ["long-key", `${"data-".repeat(30)}session=${MARK}`],
    ["long-key", `{"${"x".repeat(64)}_token":"two ${MARK}"}`],
    ["long-key", `{"${"x".repeat(150)}_token":"two ${MARK}"}`],
    ["long-key", `${"a".repeat(130)}token=password: two ${MARK}`],
    ["long-key", `${"a".repeat(130)}_auth={token: two ${MARK}}`],
    ["two-pair", `token: abc password='a&${MARK}-tail'`],
    ["two-pair", `token: abc password="a,${MARK}-tail"`],
    ["two-pair", `session: 1 secret="a;${MARK}-tail"`],
    ["two-pair", `auth: ok password="a,${MARK}"`],
    ["two-pair", `token=\\\\"a" password: two ${MARK}`],
    ["space-colon", `password: "a,b ${MARK}"`],
    ["space-colon", `{password: "a,b ${MARK}"}`],
    ["space-colon", `token => "a;b ${MARK}"`],
    ["inner-quote", `token = \`"\`]${MARK}\``],
    ["inner-quote", `Xapi_key = ""aba${MARK}"`],
    ["single-quote-stringified", `token='it\\'s ${MARK}'`],
    ["single-quote-stringified", `{'password': 'it\\'s ${MARK}'}`],
    ["header", `GET / HTTP/1.1\\nAuthorization: Digest username="u", response="${MARK}"`],
    ["header", `GET /\\r\\nCookie: a=1; sid=${MARK}`],
    ["header", `Authorization: Negotiate ${MARK}`],
    ["header", `{"Authorization":"Token ${MARK}"}`],
    ["scheme", `sent Bearer ${MARK} to the server`],
    ["scheme", `sent Basic ${MARK}== now`],
    ["structured", `{"token":{"access":"a","refresh":"${MARK}"}}`],
    ["structured", `{"secret":["a","${MARK}"]}`],
    ["structured", `{token: {access: 'a', refresh: '${MARK}'}}`],
    ["bracket-in-value", `password: pa]ss${MARK}`],
    ["bracket-in-value", `{password: pa}ss${MARK}}`],
    ["bracket-in-value", `password => pa]ss${MARK}`],
    ["encoded-key", `&#116;oken=${MARK}`],
    ["encoded-key", `pass%77ord=${MARK}`],
    ["encoded-key", `\\u0074oken: ${MARK}`],
    ["encoded-key", `to\\x6ben=${MARK}`],
    ["encoded-key", `password%3Dtwo ${MARK}`],
    ["encoded-key", `password&#61;${MARK}`],
    ["encoded-key", `password%253Dtwo ${MARK}`],
    ["encoded-key", `{%22token%22:%22two ${MARK}%22}`],
    ["bracket-name", `user[password]=${MARK}`],
    ["bracket-name", `auth[token]=${MARK}`],
    ["bracket-name", `token[0]=${MARK}`],
    ["bracket-name", `user%5Bpassword%5D=${MARK}`],
    ["bracket-name", `obj["token"] = "${MARK}"`],
    ["bracket-name", `localStorage['token'] = ${MARK}`],
    ["dotted-name", `token.value=${MARK}`],
    ["dotted-name", `config.secret.key=${MARK}`],
    ["spaced-name", `API key: ${MARK}`],
    ["spaced-name", `Private key: ${MARK}`],
    ["spaced-name", `api key=${MARK}`],
    ["spaced-name", `Password confirmation: ${MARK}`],
    ["spaced-name", `Session ID: ${MARK}`],
    ["more-words", `pass=${MARK}`],
    ["more-words", `pw: ${MARK}`],
    ["more-words", `jwt=${MARK}`],
    ["more-words", `passcode=${MARK}`],
    ["more-words", `otp: ${MARK}`],
    ["deep-encoding", `%25252574oken=${MARK}`],
    ["deep-encoding", `%2525252574oken=${MARK}`],
    ["deep-encoding", `&amp;amp;#116;oken=${MARK}`],
    ["deep-encoding", `&amp;#116;oken=${MARK}`],
    ["deep-encoding", `&amp;amp;quot;token&amp;amp;quot;:&amp;amp;quot;${MARK}`],
    ["deep-encoding", `token&amp;nbsp;=${MARK}`],
    ["deep-encoding", `token&nbsp;=${MARK}`],
    ["deep-encoding", `token%252525253A${MARK}`],
    ["deep-encoding", `%u0074oken=${MARK}`],
    ["deep-encoding", `&#116oken=${MARK}`],
    ["deep-encoding", `token&#61${MARK}`],
    ["escaped-gap", `token\\n=${MARK}`],
    ["escaped-gap", `token\\r\\t: ${MARK}`],
    ["escaped-gap", `token\\u000a=${MARK}`],
    ["escaped-gap", `token%0a=${MARK}`],
    ["escaped-gap", `token&#10;=${MARK}`],
    ["escaped-gap", `token&#xa;=${MARK}`],
    ["named-entity-separator", `token&colon;${MARK}`],
    ["named-entity-separator", `token&equals;${MARK}`],
    ["fullwidth", `token＝${MARK}`],
    ["fullwidth", `token：${MARK}`],
    ["fullwidth", `ｔｏｋｅｎ=${MARK}`],
    ["escaped-url", `http:\\/\\/h\\/p?x=${MARK}`],
    ["escaped-url", `http:\\/\\/u:${MARK}@h\\/p`],
    ["url", `http://u:${MARK}@h/p`],
    ["url", `http://h/p?x=${MARK}#${MARK}`],
    ["escaped-newline", `x\\npassword=${MARK}`],
    ["escaped-newline", `{"a":"b\\nsecret: two ${MARK}"}`],
  ];
  const rows: Row[] = [];
  for (const [family, line] of lines) {
    let text = line;
    for (let depth = 0; depth <= 3; depth += 1) {
      rows.push({ family: `${family} depth-${depth}`, text });
      text = JSON.stringify(text);
    }
    rows.push({ family: `${family} message`, text: JSON.stringify({ msg: line }) });
  }
  return rows;
}

function leaks(rows: readonly Row[]): { readonly total: number; readonly byFamily: Map<string, number>; readonly examples: string[] } {
  const byFamily = new Map<string, number>();
  const examples: string[] = [];
  let total = 0;
  for (const row of rows) {
    const out = redactPageLogConsoleText(row.text);
    if (!out.includes(MARK)) continue;
    total += 1;
    for (const family of row.family.split(" ")) byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
    if (examples.length < 12) examples.push(`${row.text.slice(0, 160)}  ->  ${out.slice(0, 160)}`);
  }
  return { total, byFamily, examples };
}

describe("round 6: no credential value or tail survives redaction (differential fuzz)", () => {
  const listedRows = listed();
  const generated = generate(30_000, 0x5eed06);
  const corpus = [...listedRows, ...generated];

  it("the corpus holds the listed forms and the seeded rows", () => {
    process.stdout.write(`round 6 corpus: ${listedRows.length} listed + ${generated.length} generated = ${corpus.length} rows\n`);
    expect(listedRows.length).toBeGreaterThan(250);
    expect(corpus.length).toBeGreaterThan(30_000);
  });

  it("the listed review forms leave no marker", () => {
    const result = leaks(listedRows);
    process.stdout.write(`round 6 listed leaks: ${result.total} of ${listedRows.length}; by family ${JSON.stringify([...result.byFamily].sort())}\n`);
    expect(result.examples).toEqual([]);
  });

  // 30,000 seeded rows, one redaction each: about 11 s alone and 50 s on four shared cores, as in CI, against the
  // package's 30 s. 120 s, as the round 14 and 15 grids use.
  it("the seeded rows leave no marker", () => {
    const result = leaks(generated);
    process.stdout.write(`round 6 generated leaks: ${result.total} of ${generated.length}; by family ${JSON.stringify([...result.byFamily].sort())}\n`);
    expect(result.examples).toEqual([]);
  }, 120_000);

  it("the key and its separator stay in the output, only the value goes", () => {
    for (const [input, key] of [["password=hunter2", "password="], ["x_api_key: abc", "x_api_key:"], [`{"token":"abc"}`, "\"token\":"]] as const) {
      const out = redactPageLogConsoleText(input);
      expect(out).toContain(key);
      expect(out).toContain("[REDACTED]");
    }
  });
});

describe("round 6: plain text without a credential word is unchanged", () => {
  const lines = [
    "loaded 3 items in 20ms",
    "GET /index.html 200",
    "user clicked the Save button",
    "author=made-up-name",
    "He said &quot;hi&quot; and &#x27;bye&#x27; &apos;x&apos; &#0034;y&#34;",
    "path \\&quot;C:\\dir\\&quot;",
    "a &lt;div&gt; &amp; b",
    "fetched https://example.test/a/b/c.js ok",
    "at render (https://example.test/app.js:10:20)",
    "Error: Failed to fetch https://example.test/api/items",
    '{"items":[1,2,3],"ok":true}',
    '{"user":"bob","count":3}',
    "word ".repeat(40) + "done",
    "x".repeat(200) + "=v",
    "a=1&b=2",
    "key: value",
    "status: 200, took 15ms",
    "He said \\\"hi\\\" to me",
    "Warning: React does not recognize the prop on a DOM element",
    "the authors of the page",
    "passed 3 tests, 0 failed",
    "inside the box: a value",
  ];
  for (const line of lines) {
    it(`keeps ${line.slice(0, 50)}`, () => {
      expect(redactPageLogConsoleText(line)).toBe(line);
    });
  }
});

describe("round 6: prose the round-7 rules redact (a credential word followed by a blank is a key)", () => {
  // These lines were kept at round 6. Since round 7 a credential word followed by a blank and more text is a key, and
  // over-redaction of such prose is accepted by the sealed scope.
  for (const [line, expected] of [["password reset email sent", "password [REDACTED]"], ["the pass was great", "the pass [REDACTED]"], ["sent the otp to nobody", "sent the otp [REDACTED]"]] as const) {
    it(`redacts the tail of ${line}`, () => {
      expect(redactPageLogConsoleText(line)).toBe(expected);
    });
  }
});

describe("round 6: worst-case cost on 4096-character inputs", () => {
  const budgetMs = 250;
  const cases: readonly (readonly [string, string])[] = [
    ["2047 backslashes, a quote, then -token repeated", `${"\\".repeat(2047)}"${"-token".repeat(340)}`],
    ["2047 backslashes, a quote, 2040 backslashes and x", `${"\\".repeat(2047)}"${"\\".repeat(2040)}x`],
    ["pwd repeated", "pwd".repeat(1365)],
    ["token repeated with no separator", "token".repeat(819)],
    ["api- repeated", "api-".repeat(1024)],
    ["a long run of key characters", `${"a".repeat(4000)}token=x`],
    ["two pairs, each with long values", `token=${"a ".repeat(1000)} password: ${"b,".repeat(1000)}`],
    ["a pair every few characters", "token= ".repeat(580)],
    ["quote entities repeated", `password=${"&quot;a".repeat(600)}`],
    ["backslash runs before entities", `${"\\".repeat(1023)}&quot;${"\\".repeat(1023)}pwd`],
    ["auth- repeated, then a percent escape", `${"auth-".repeat(818)}%25252541`],
    ["a percent escape, then auth- repeated", `%2525252525${"auth-".repeat(814)}`],
    ["credential words with long names and spaces", `${"token xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx ".repeat(100)}`],
    ["escape sequences repeated", "%74\\u0074&#116;".repeat(270)],
    ["deeply stringified pair", (() => { let text = `x_token: two ${MARK}`; for (let level = 0; level < 8; level += 1) text = JSON.stringify(text); return text; })()],
  ];
  for (const [name, input] of cases) {
    it(`redacts ${name} within the budget`, () => {
      const started = performance.now();
      const out = redactPageLogConsoleText(input);
      const elapsed = performance.now() - started;
      process.stdout.write(`round 6 worst-case ${name}: ${elapsed.toFixed(1)} ms\n`);
      expect(typeof out).toBe("string");
      expect(elapsed).toBeLessThan(budgetMs);
    });
  }
});
