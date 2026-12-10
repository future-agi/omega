import { describe, expect, it } from "vitest";

import { redactPageLogConsoleText } from "./page-logs.js";

/**
 * Round 7: key detection. The round-6 corpus proved that the value is replaced to the end of the record once a key is
 * found; this file proves that the key is found. The families are the key forms the round-6 re-lens listed as leaking
 * and the names the sealed scope added. Every value is made up and carries the marker `QZ9`; after redaction no marker
 * may survive, whatever the nesting and the stringify depth (0 to 3). Each family has the review's listed inputs and a
 * seeded generated part, so the corpus is the same on every run.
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

const FAMILIES = [
  "camel-case",
  "multi-word-punctuation",
  "url-query",
  "depth-non-ascii",
  "backslash-separator",
  "key-whitespace-value",
  "new-names",
  "arrow-is-element",
] as const;
type Family = (typeof FAMILIES)[number];

function stringifyTimes(text: string, depth: number): string {
  let out = text;
  for (let level = 0; level < depth; level += 1) out = JSON.stringify(out);
  return out;
}

/** The review's inputs, with `QZ9` for the made-up value, written as the console would show them. */
function listed(): Row[] {
  const lines: [Family, string][] = [
    // P2: camelCase pass, pw and otp.
    ["camel-case", `dbPass=${MARK}`],
    ["camel-case", `{ dbUser: 'u', dbPass: '${MARK}' }`],
    ["camel-case", `{"dbPass":"${MARK}"}`],
    ["camel-case", `userPw: ${MARK}`],
    ["camel-case", `adminPass: ${MARK}`],
    ["camel-case", `newPass=${MARK}`],
    ["camel-case", `otpCode: ${MARK}`],
    ["camel-case", `DBPass=${MARK}`],
    ["camel-case", `DB_PASS=${MARK}`],
    ["camel-case", `userOTP: ${MARK}`],
    // P2: multi-word and punctuated names.
    ["multi-word-punctuation", `Generated password for user bob: ${MARK}`],
    ["multi-word-punctuation", `Session token for alice: ${MARK}`],
    ["multi-word-punctuation", `Access token for user bob: ${MARK}`],
    ["multi-word-punctuation", `password for alice@example.com: ${MARK}`],
    ["multi-word-punctuation", `token (refresh): ${MARK}`],
    ["multi-word-punctuation", `password (again): ${MARK}`],
    ["multi-word-punctuation", `{"password for bob":"${MARK}"}`],
    ["multi-word-punctuation", `{"Password (confirm)":"${MARK}"}`],
    ["multi-word-punctuation", `(token): ${MARK}`],
    ["multi-word-punctuation", `<token>: ${MARK}`],
    ["multi-word-punctuation", `**token**: ${MARK}`],
    ["multi-word-punctuation", `token?: ${MARK}`],
    ["multi-word-punctuation", `Password confirmation code: ${MARK}`],
    ["multi-word-punctuation", `token_${"x".repeat(260)}=${MARK}`],
    ["multi-word-punctuation", `token_${"a".repeat(300)}=${MARK}`],
    ["multi-word-punctuation", `token_${"a".repeat(1000)}=${MARK}`],
    ["multi-word-punctuation", `{"${"a".repeat(3000)}_token":"${MARK}"}`],
    // P3 and the second lens: a key in a URL query or fragment.
    ["url-query", `https://h/x?token="${MARK}"`],
    ["url-query", `https://h/x?token='${MARK}'`],
    ["url-query", `GET https://h/?token= ${MARK}`],
    ["url-query", `https://h/cb#access_token= ${MARK} rest`],
    ["url-query", `{"url":"https://h/x?api_key=\\"${MARK}\\""}`],
    ["url-query", `200https://h/p?sig=${MARK}`],
    ["url-query", `_https://h/p?sig=${MARK}`],
    ["url-query", `GET http://h/p?token= ${MARK} words`],
    ["url-query", `login http://h/?user=bob&password=two ${MARK} words`],
    ["url-query", `see http://h/p?token="${MARK}"`],
    ["url-query", `console http://h/p?session=abc"${MARK}"`],
    ["url-query", `https:\\/\\/h\\/x?token=${MARK}`],
    ["url-query", `https://h/x?a=1&password=${MARK}&b=2`],
    ["url-query", `https://h/x#access_token=${MARK}&state=1`],
    // P3: escaped non-ASCII characters in a key or a gap, and the decoding depth.
    ["depth-non-ascii", `token\\u00a0=${MARK}`],
    ["depth-non-ascii", `token&#160;=${MARK}`],
    ["depth-non-ascii", `token\\u000a=${MARK}`],
    ["depth-non-ascii", `tok\\u200ben=${MARK}`],
    ["depth-non-ascii", `tok&#8203;en=${MARK}`],
    ["depth-non-ascii", `token&#8203;=${MARK}`],
    ["depth-non-ascii", `tok&#x200B;en=${MARK}`],
    ["depth-non-ascii", `pass\\u00adword=${MARK}`],
    ["depth-non-ascii", `pass&shy;word=${MARK}`],
    ["depth-non-ascii", `\\uff54\\uff4f\\uff4b\\uff45\\uff4e=${MARK}`],
    ["depth-non-ascii", `%EF%BD%94oken=${MARK}`],
    ["depth-non-ascii", `tok%E2%80%8Ben=${MARK}`],
    ["depth-non-ascii", `token%C2%A0=${MARK}`],
    ["depth-non-ascii", `token =${MARK}`],
    ["depth-non-ascii", `token =${MARK}`],
    ["depth-non-ascii", `token\u00a0=${MARK}`],
    ["depth-non-ascii", `token\u000a=${MARK}`],
    ["depth-non-ascii", `tok\u200ben=${MARK}`],
    ["depth-non-ascii", `pass\u00adword=${MARK}`],
    ["depth-non-ascii", `\uff54\uff4f\uff4b\uff45\uff4e=${MARK}`],
    ["depth-non-ascii", `%252525252574oken=${MARK}`],
    ["depth-non-ascii", `&amp;amp;amp;amp;amp;#116;oken=${MARK}`],
    ["depth-non-ascii", `%25252525252574oken=${MARK}`],
    ["depth-non-ascii", `&amp;amp;amp;amp;amp;amp;amp;#116;oken=${MARK}`],
    // Found by the round-7 probes.
    ["camel-case", `\\nsid=${MARK}`],
    ["camel-case", `a\\npw=${MARK}`],
    ["camel-case", `a\\notp: ${MARK}`],
    ["camel-case", `AWSKey=${MARK}`],
    ["camel-case", `HMACKey: ${MARK}`],
    ["multi-word-punctuation", `token/x: ${MARK}`],
    ["multi-word-punctuation", `token(x): ${MARK}`],
    ["multi-word-punctuation", `password,confirm: ${MARK}`],
    ["multi-word-punctuation", `<b>token</b>: ${MARK}`],
    ["multi-word-punctuation", `&lt;b&gt;token&lt;/b&gt;: ${MARK}`],
    ["multi-word-punctuation", `<td>token</td><td>${MARK}</td>`],
    ["multi-word-punctuation", `["token","${MARK}"]`],
    ["multi-word-punctuation", `{"name":"token","value":"${MARK}"}`],
    ["multi-word-punctuation", `name=token&value=${MARK}`],
    ["multi-word-punctuation", `Cookies.set('token','${MARK}')`],
    ["key-whitespace-value", `setToken("${MARK}")`],
    ["key-whitespace-value", `setPassword("${MARK}")`],
    ["depth-non-ascii", `\\ud835\\udc2doken=${MARK}`],
    ["depth-non-ascii", `&#55349;&#56365;oken=${MARK}`],
    ["depth-non-ascii", `token\\u000b: ${MARK}`],
    ["depth-non-ascii", `token%0c=${MARK}`],
    ["depth-non-ascii", `token&#11;: ${MARK}`],
    ["depth-non-ascii", `\\u{70}w=${MARK}`],
    ["depth-non-ascii", `x \\u{74}oken: ${MARK}`],
    ["depth-non-ascii", `token\\u{3a}${MARK}`],
    ["depth-non-ascii", `&#00000112;w=${MARK}`],
    ["depth-non-ascii", `&#x0000070;w=${MARK}`],
    ["depth-non-ascii", `tok&NoBreak;en: ${MARK}`],
    ["depth-non-ascii", `tok&lrm;en: ${MARK}`],
    ["depth-non-ascii", `api&lowbar;key=${MARK}`],
    ["depth-non-ascii", `private&hyphen;key: ${MARK}`],
    ["depth-non-ascii", `tok\u034Fen: ${MARK}`],
    ["depth-non-ascii", `tok&#65039;en: ${MARK}`],
    // P3: the first characters of a value after the separator.
    ["backslash-separator", `password=\\r0ck${MARK}`],
    ["backslash-separator", `password=\\n${MARK}`],
    ["backslash-separator", `password:\\t${MARK}`],
    // P3 and the second lens: a backslash before the separator.
    ["backslash-separator", `token\\=${MARK}`],
    ["backslash-separator", `token\\:${MARK} more`],
    ["backslash-separator", `token\\\\=${MARK}`],
    ["backslash-separator", `"token\\": ${MARK}`],
    // Out of contract, ruled in: a key, a blank and a value.
    ["key-whitespace-value", `token ${MARK}`],
    ["key-whitespace-value", `console.log("token", ${MARK})`],
    ["key-whitespace-value", `Authorization Token ${MARK}`],
    ["key-whitespace-value", `x-api-key ${MARK}`],
    ["key-whitespace-value", `password is ${MARK}`],
    ["key-whitespace-value", `Your token is ${MARK}`],
    ["key-whitespace-value", `secret ${MARK} and more words`],
    ["key-whitespace-value", `token\\n${MARK}`],
    // Out of contract, ruled in: the session and signature names.
    ["new-names", `PHPSESSID=${MARK}; _ga=1`],
    ["new-names", `_ga=GA1; connect.sid=${MARK}`],
    ["new-names", `sid=${MARK}`],
    ["new-names", `clientKey=${MARK}`],
    ["new-names", `privateKey: ${MARK}`],
    ["new-names", `appSecret=${MARK}`],
    ["new-names", `signature=${MARK}`],
    ["new-names", `sig=${MARK}`],
    ["new-names", `sessionid=${MARK}`],
    ["new-names", `session_id: ${MARK}`],
    ["new-names", `refresh_token=${MARK}`],
    ["new-names", `refreshToken: ${MARK}`],
    ["new-names", `document.cookie = "sid=${MARK}; path=/"`],
    // Out of contract, ruled in: more separators and the element form.
    ["arrow-is-element", `token -> ${MARK}`],
    ["arrow-is-element", `token->${MARK}`],
    ["arrow-is-element", `token => ${MARK}`],
    ["arrow-is-element", `password is ${MARK}`],
    ["arrow-is-element", `<password>${MARK}</password>`],
    ["arrow-is-element", `<api-key>${MARK}</api-key> done`],
    ["arrow-is-element", `&lt;password&gt;${MARK}&lt;/password&gt;`],
  ];
  const rows: Row[] = [];
  for (const [family, line] of lines) {
    for (let depth = 0; depth <= 3; depth += 1) rows.push({ family, text: stringifyTimes(line, depth) });
    rows.push({ family, text: JSON.stringify({ msg: line }) });
  }
  return rows;
}

const NESTINGS = ["plain", "member", "array", "call", "json", "object", "prefix"] as const;
const VALUES = [MARK, `two ${MARK} words`, `"${MARK}"`, `'${MARK}'`, `a,${MARK}-tail`, `${MARK};next=${MARK}b`, `a&b ${MARK}x`, `\${${MARK}}`];

function nest(rand: () => number, key: string, separator: string, value: string): string {
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const nesting = pick(NESTINGS);
  const pair = `${key}${separator}${value}`;
  switch (nesting) {
    case "member": return `{${pair}}`;
    case "array": return `[${pair}]`;
    case "call": return `login(${pair})`;
    case "json": return `{"a":{"b":[{"${key}":${JSON.stringify(value)}}]}}`;
    case "object": return `{ id: 1, ${pair}, ok: true }`;
    case "prefix": return `before ${pair} after`;
    default: return pair;
  }
}

/** One generator per family: a key shape, a separator and a value, in a nesting. */
function generate(family: Family, count: number, seed: number): Row[] {
  const rand = seeded(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const rows: Row[] = [];
  for (let index = 0; index < count; index += 1) {
    const value = pick(VALUES);
    const depth = Math.floor(rand() * 4);
    let line: string;
    switch (family) {
      case "camel-case": {
        const word = pick(["Pass", "Pw", "Otp", "PASS", "PW", "OTP", "Password", "Token", "Secret"]);
        const prefix = pick(["db", "user", "admin", "new", "old", "my", "app", "mail", "DB", "x"]);
        const suffix = pick(["", "", "Code", "Value", "2", "Id", "_v"]);
        const word2 = prefix === "DB" || prefix === "x" ? word : word;
        line = nest(rand, `${prefix}${word2}${suffix}`, pick(["=", ":", ": ", " = ", "=>", " => "]), value);
        break;
      }
      case "multi-word-punctuation": {
        const word = pick(["password", "token", "Password", "Token", "secret", "api key", "Session"]);
        const before = pick(["", "Generated ", "Session ", "Access ", "The new ", "Your "]);
        const middle = pick([" for user bob", " for alice@example.com", " (refresh)", " (again)", " confirmation code", "?", "**", ")", "", " of the account number 12"]);
        const open = pick(["", "(", "<", "**", "["]);
        const key = `${before}${open}${word}${middle}`;
        line = rand() < 0.3 ? `{"${key}":${JSON.stringify(value)}}` : nest(rand, key, pick([": ", ":", " = ", "=", " : ", " => "]), value);
        break;
      }
      case "url-query": {
        const key = pick(["token", "access_token", "password", "sig", "signature", "session", "api_key", "secret", "auth", "refresh_token", "sessionid"]);
        const lead = pick(["?", "#", "&", "?a=1&", "#x=1&"]);
        const space = pick(["", "", " "]);
        const quote = pick(["", "\"", "'"]);
        const glued = pick(["", "", "200", "ok", "_", "GET "]);
        const host = `https://h${pick(["", "/x", "/a/b.js", ":8080/p"])}`;
        const url = `${glued}${host}${lead}${key}=${space}${quote}${value}${quote}`;
        line = rand() < 0.3 ? url.replace(/\//g, "\\/") : pick(["", "see ", "fetch(", "GET "]) + url;
        break;
      }
      case "depth-non-ascii": {
        const word = pick(["token", "password", "secret", "session", "api_key", "pass"]);
        const sepKind = Math.floor(rand() * 3);
        const separator = pick(["=", ":", ": ", " = "]);
        // Hide one character of the key (or the gap) with one non-ASCII escape, at a decoding depth of 0 to 7.
        const hidden = Math.floor(rand() * word.length);
        const encodings: readonly ((character: string) => string)[] = [
          (c) => `&#${c.charCodeAt(0)};`,
          (c) => `%${c.charCodeAt(0).toString(16)}`,
          (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
          (c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0),
          (c) => `\\u${(c.charCodeAt(0) + 0xfee0).toString(16)}`,
          (c) => `&#${c.charCodeAt(0) + 0xfee0};`,
          (c) => encodeURIComponent(String.fromCodePoint(c.charCodeAt(0) + 0xfee0)),
        ];
        const encode = pick(encodings);
        // Inside the key only invisible characters are left out; a space inside a key would make it two words.
        const invisible = ["\\u200b", "&#8203;", "&#x200b;", "\\u00ad", "&shy;", "%E2%80%8B", "\\u2060", "%C2%AD"];
        const spacing = ["\\u00a0", "&#160;", "%C2%A0", "\\u2003", "&nbsp;", "&#x2003;"];
        const noise = sepKind === 2 ? pick([...invisible, ...spacing]) : pick(invisible);
        let key = word.slice(0, hidden) + encode(word[hidden]!) + word.slice(hidden + 1);
        if (sepKind === 1) key = `${word.slice(0, hidden)}${noise}${word.slice(hidden)}`;
        const gap = sepKind === 2 ? noise : "";
        let text = `${key}${gap}${separator}${value}`;
        const levels = Math.floor(rand() * 8);
        for (let level = 0; level < levels; level += 1) {
          // Encode the escape characters once more: `%` as `%25`, `&` as `&amp;`, a backslash doubled.
          text = text.includes("&") && rand() < 0.5 ? text.replace(/&/g, "&amp;") : text.replace(/%/g, "%25");
        }
        line = text;
        break;
      }
      case "backslash-separator": {
        const word = pick(["token", "password", "secret", "api_key", "dbPass", "session", "Authorization"]);
        const slashes = "\\".repeat(1 + Math.floor(rand() * 3));
        const quote = pick(["", "\"", "'"]);
        line = nest(rand, `${quote}${word}${quote}`, `${slashes}${pick(["=", ":", ": ", " = ", "=>"])}`, value);
        break;
      }
      case "key-whitespace-value": {
        const word = pick(["token", "Token", "password", "secret", "x-api-key", "Authorization", "session", "cookie", "auth", "jwt", "otp", "pass", "dbPass"]);
        const open = pick(["", "\"", "'", "`"]);
        const form = Math.floor(rand() * 3);
        if (form === 0) line = `console.log(${open}${word}${open}, ${value})`;
        else if (form === 1) line = nest(rand, `${open}${word}${open}`, " ", value);
        else line = nest(rand, word, ` ${pick(["Token ", "Bearer ", "is ", "of ", "was "])}`, value);
        break;
      }
      case "new-names": {
        const word = pick(["sid", "connect.sid", "PHPSESSID", "session", "sessionid", "session_id", "refresh_token", "refreshToken", "signature", "sig", "clientKey", "privateKey", "appSecret", "appToken", "client_key", "SID", "JSESSIONID", "Signature"]);
        const quote = pick(["", "\"", "'"]);
        const cookie = rand() < 0.3 ? `_ga=GA1; ${quote}${word}${quote}=${value}` : nest(rand, `${quote}${word}${quote}`, pick(["=", ":", ": ", " = ", "=>"]), value);
        line = cookie;
        break;
      }
      default: {
        const word = pick(["token", "password", "secret", "session", "api_key", "Authorization", "passwd", "credential"]);
        const form = Math.floor(rand() * 4);
        if (form === 0) line = nest(rand, word, pick([" -> ", "->", " => ", "=>"]), value);
        else if (form === 1) line = nest(rand, word, pick([" is ", " is: ", " is  "]), value);
        else if (form === 2) line = `${pick(["", "see "])}<${word}>${value}</${word}>${pick(["", " tail"])}`;
        else line = `<${word} type="x">${value}</${word}>`;
        break;
      }
    }
    rows.push({ family, text: stringifyTimes(line, depth) });
  }
  return rows;
}

function leaks(rows: readonly Row[]): { readonly total: number; readonly examples: string[] } {
  const examples: string[] = [];
  let total = 0;
  for (const row of rows) {
    const out = redactPageLogConsoleText(row.text);
    if (!out.includes(MARK)) continue;
    total += 1;
    if (examples.length < 12) examples.push(`${row.text.slice(0, 160)}  ->  ${out.slice(0, 160)}`);
  }
  return { total, examples };
}

const GENERATED_PER_FAMILY = 2500;
const listedRows = listed();
const generatedRows = FAMILIES.flatMap((family, index) => generate(family, GENERATED_PER_FAMILY, 0x5eed07 + index));

describe("round 7: no credential value or tail survives, per key-detection family", () => {
  it("the corpus holds the review's inputs and the seeded rows of every family", () => {
    const sizes = FAMILIES.map((family) => `${family}: ${listedRows.filter((row) => row.family === family).length} listed + ${generatedRows.filter((row) => row.family === family).length} generated`);
    process.stdout.write(`round 7 corpus: ${sizes.join("; ")}; total ${listedRows.length + generatedRows.length} rows\n`);
    expect(listedRows.length).toBeGreaterThan(450);
    expect(generatedRows.length).toBe(FAMILIES.length * GENERATED_PER_FAMILY);
  });

  for (const family of FAMILIES) {
    it(`family ${family}: the review's inputs leave no marker`, () => {
      const rows = listedRows.filter((row) => row.family === family);
      const result = leaks(rows);
      process.stdout.write(`round 7 ${family} listed leaks: ${result.total} of ${rows.length}\n`);
      expect(result.examples).toEqual([]);
    });
    it(`family ${family}: the seeded rows leave no marker`, () => {
      const rows = generatedRows.filter((row) => row.family === family);
      const result = leaks(rows);
      process.stdout.write(`round 7 ${family} generated leaks: ${result.total} of ${rows.length}\n`);
      expect(result.examples).toEqual([]);
    });
  }
});

describe("round 7: what is kept", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["dbPass=QZ9", "dbPass=[REDACTED]"],
    ["{ dbUser: 'u', dbPass: 'QZ9' }", "{ dbUser: 'u', dbPass: [REDACTED]"],
    ["password=\\r0ckQZ9", "password=[REDACTED]"],
    ["token x", "token [REDACTED]"],
    ["Authorization Token x", "Authorization [REDACTED]"],
    ["Generated password for user bob: QZ9", "Generated password [REDACTED]"],
    ["token (refresh): QZ9", "token ([REDACTED]"],
    ["password (again) = QZ9", "password ([REDACTED]"],
    ["(token): QZ9", "(token): [REDACTED]"],
    ["**token**: QZ9", "**token**: [REDACTED]"],
    ["{\"Password (confirm)\":\"QZ9\"}", "{\"Password ([REDACTED]"],
    ["token\\=QZ9", "token\\=[REDACTED]"],
    ["<password>QZ9</password>", "<password>[REDACTED]"],
    ["token -> QZ9", "token -> [REDACTED]"],
    ["sid=QZ9; path=/", "sid=[REDACTED]"],
  ];
  for (const [input, expected] of cases) {
    it(`keeps the key of ${input.slice(0, 40)} and replaces the rest`, () => {
      expect(redactPageLogConsoleText(input)).toBe(expected);
    });
  }

  it("shows a URL without its query when the key in the query is cut", () => {
    for (const input of ["GET https://h/x?token=QZ9&b=2", "GET https://h/x?token= QZ9 rest", "GET https://h/x#access_token=QZ9"]) {
      const out = redactPageLogConsoleText(input);
      expect(out).not.toContain("QZ9");
      expect(out).not.toContain("token=");
      expect(out.startsWith("GET https://h/x")).toBe(true);
      expect(out.endsWith("[REDACTED]")).toBe(true);
    }
  });
});

describe("round 7: plain text without a credential word is unchanged", () => {
  const lines = [
    "the build is done -> next step",
    "a => b and c -> d",
    "result is 42",
    "the answer is fine, it is what it is",
    "fetched https://example.test/a/b ok",
    "see https://example.test/docs for more",
    "200https://example.test/a ok",
        "design signed the inside of the sidebar",
    "the sign is a signal; sigint was sent to side",
    "an authority wrote the author list",
    "code: 200 and key: value",
    "<div>hello</div> <span>world</span>",
    "x => x + 1 and a -> b",
    "Loaded 12 modules in 30ms at 10:15:20",
    "user bob clicked Save at https://example.test/",
    "temperature is 20 and humidity is 40",
  ];
  for (const line of lines) {
    it(`keeps ${line.slice(0, 50)}`, () => {
      expect(redactPageLogConsoleText(line)).toBe(line);
    });
  }

  it("a URL query without a credential key is cut as before and nothing is redacted", () => {
    expect(redactPageLogConsoleText("GET https://example.test/items?page=2 200")).toBe("GET https://example.test/items 200");
    expect(redactPageLogConsoleText("see https://example.test/docs#section-2 for more")).toBe("see https://example.test/docs for more");
  });

  it("redacts after a credential key only: `is`, arrows and a blank are separators there and nowhere else", () => {
    expect(redactPageLogConsoleText("the value is 42 -> done")).toBe("the value is 42 -> done");
    expect(redactPageLogConsoleText("the token is 42 -> done")).toBe("the token [REDACTED]");
  });
});

describe("round 7: worst-case cost on 4096-character inputs", () => {
  const budgetMs = 250;
  const cases: readonly (readonly [string, string])[] = [
    ["token repeated, no separator", "token".repeat(819)],
    ["token and a blank repeated", "token ".repeat(682)],
    ["dbPass repeated", "dbPass".repeat(682)],
    ["pass and sig repeated", "Pass Sig ".repeat(455)],
    ["session repeated with underscores", "session_".repeat(512)],
    ["credential words with separators far apart", `${"token ".repeat(100)}${"x".repeat(3000)}:`],
    ["a long multi-word name before a colon", `token ${"word ".repeat(790)}: v`],
    ["a 4000-character name run, then a separator", `token_${"a".repeat(4000)}=x`],
    ["a name run past 256 characters, repeated", `${`token_${"a".repeat(300)} `.repeat(13)}`],
    ["punctuation after the key word", `token${"*".repeat(4000)}:`],
    ["punctuation between key words", "token?)".repeat(580)],
    ["escaped line breaks after the key", `token${"\\n".repeat(2040)}x`],
    ["escaped line breaks and key words", "token\\n".repeat(585)],
    ["8 levels of percent encoding", `%${"25".repeat(7)}74oken=x`.repeat(300)],
    ["many non-ASCII escapes", "%EF%BD%94&#8203;\\u00a0&#160;".repeat(150)],
    ["fullwidth letters", "ｔｏｋｅｎ ".repeat(680)],
    ["urls with queries and key words", "https://h/p?token=1&a=b ".repeat(170)],
    ["a url glued to words", "200https://h/p?x=1".repeat(220)],
    ["entity chain", `${"&amp;".repeat(600)}#116;oken=x`],
    ["arrows and `is` after words", "token -> is => ".repeat(270)],
    ["element forms", "<token>x</token>".repeat(250)],
    ["deeply stringified pair", (() => { let text = `x_token: two ${MARK}`; for (let level = 0; level < 8; level += 1) text = JSON.stringify(text); return text; })()],
  ];
  for (const [name, input] of cases) {
    it(`redacts ${name} within the budget`, () => {
      const text = input.length > 4096 ? input.slice(0, 4096) : input;
      const started = performance.now();
      const out = redactPageLogConsoleText(text);
      const elapsed = performance.now() - started;
      process.stdout.write(`round 7 worst-case ${name}: ${elapsed.toFixed(1)} ms (${text.length} chars)\n`);
      expect(typeof out).toBe("string");
      expect(elapsed).toBeLessThan(budgetMs);
    });
  }

  it("the cost grows linearly with the input: the cost of 4096 characters is at most 40 times the cost of 256 (16 times is linear), per shape", () => {
    for (const unit of ["token ", "token?)", "dbPass", "token_aaaaaaaa", "https://h/p?token=1 ", "%2574\\u00a0&#8203;"]) {
      const small = unit.repeat(Math.ceil(256 / unit.length)).slice(0, 256);
      const large = unit.repeat(Math.ceil(4096 / unit.length)).slice(0, 4096);
      const time = (text: string): number => {
        const started = performance.now();
        for (let index = 0; index < 20; index += 1) redactPageLogConsoleText(text);
        return performance.now() - started;
      };
      time(small);
      const ratio = time(large) / Math.max(time(small), 0.05);
      process.stdout.write(`round 7 linear ${JSON.stringify(unit)}: 4096/256 cost ratio ${ratio.toFixed(1)}\n`);
      expect(ratio).toBeLessThan(40);
    }
  });
});
