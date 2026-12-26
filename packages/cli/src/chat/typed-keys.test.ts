/** Which words in a message are keys, and how a key is written down. Every key here is made up when the test runs. */
import { describe, expect, it } from "vitest";
import { askAboutKeys, isAskedAbout, SentKeys } from "./key-question.js";
import { everydayLines } from "./typed-keys-everyday.test-helper.js";
import { holdsKey, keysIn, restOfMessage, SHORT_KEYS, withShortKeys } from "./typed-keys.js";

const mixed = (length: number): string => "aB3dE5gH7jK9".repeat(12).slice(0, length - 4) + "9f2c";
const hex = (length: number): string => "0a1b2c3d4e5f".repeat(12).slice(0, length - 4) + "9f2c";
const ANTHROPIC = `sk-ant-${"api03-"}${mixed(80)}`;
const KEYS: readonly (readonly [key: string, short: string])[] = [
  [ANTHROPIC, "sk-ant-…9f2c"],
  [`sk-${mixed(48)}`, "sk-…9f2c"],
  [`sk-proj-${mixed(60)}`, "sk-proj-…9f2c"],
  [`sk-or-${"v1-"}${hex(64)}`, "sk-or-…9f2c"],
  [`AIza${mixed(35)}`, "AIza…9f2c"],
  [`gsk_${mixed(52)}`, "gsk_…9f2c"],
  [`xai-${mixed(80)}`, "xai-…9f2c"],
  [`pplx-${mixed(48)}`, "pplx-…9f2c"],
  [`nvapi-${mixed(64)}`, "nvapi-…9f2c"],
  [`csk-${hex(48)}`, "csk-…9f2c"],
  [`hf_${mixed(34)}`, "hf_…9f2c"],
  [`ghp_${mixed(36)}`, "ghp_…9f2c"],
  [`github_pat_${mixed(82)}`, "github_pat_…9f2c"],
  [`glpat-${mixed(20)}`, "glpat-…9f2c"],
  [`npm_${mixed(36)}`, "npm_…9f2c"],
  [`AKIA${"A1B2C3D4E5F6"}9F2C`, "AKIA…9F2C"],
  [`sk_${"live_"}${mixed(24)}`, "sk_…9f2c"],
  [`xoxb-${"1234567890-"}${mixed(24)}`, "xoxb-…9f2c"],
];

describe("a key in a message", () => {
  it.each(KEYS)("is found and written short wherever it stands: %#", (key, short) => {
    for (const [before, behind] of [
      ["", ""],
      ["use ", " for the tests"],
      ["export API=", ""],
      ["first line\n", "\nlast line"],
      ["(", ")."],
      ['{"key":"', '"}'],
      ["first line\\n", ""],
    ] as const) {
      const text = `${before}${key}${behind}`;
      expect(holdsKey(text)).toBe(true);
      expect(keysIn(text)).toEqual([key]);
      expect(withShortKeys(text)).toBe(`${before}${short}${behind}`);
    }
  });

  it.each(KEYS)("is known by its short form in a stored text: %#", (_, short) => {
    expect(`use ${short}, please`.replace(SHORT_KEYS, "[key]")).toBe("use [key], please");
  });

  it("is written short once more without a change", () => {
    const short = withShortKeys(`use ${ANTHROPIC}`);
    expect(withShortKeys(short)).toBe(short);
  });

  it("is found each time it stands there, and counts once", () => {
    const other = `ghp_${mixed(36)}`;
    const text = `${ANTHROPIC} and ${other} and ${ANTHROPIC}`;
    expect(keysIn(text)).toEqual([ANTHROPIC, other]);
    expect(withShortKeys(text)).toBe("sk-ant-…9f2c and ghp_…9f2c and sk-ant-…9f2c");
  });
});

describe("everyday lines", () => {
  const lines = everydayLines();
  it("has 200 different ones", () => expect(new Set(lines).size).toBeGreaterThanOrEqual(200));
  it("finds no key in any of them", () => {
    expect(lines.filter((line) => holdsKey(line) || keysIn(line).length > 0)).toEqual([]);
    expect(lines.filter((line) => withShortKeys(line) !== line)).toEqual([]);
  });
});

const SIGNED_OUT = { canSignIn: true, isStored: () => false };

describe("what is asked", () => {
  it("names the maker, and signing in is marked", () => {
    expect(askAboutKeys([ANTHROPIC], SIGNED_OUT)).toEqual({
      question: "This looks like a key for Anthropic. Send it to the model?",
      choices: [
        { answer: "sign-in", words: "No, use it to sign in" },
        { answer: "send", words: "Send it as it is" },
        { answer: "back", words: "Back to my message" },
      ],
      marked: 0,
      key: ANTHROPIC,
      vendor: "anthropic",
    });
  });

  it("marks the way back where signing in would write over a stored key, and says that it would", () => {
    const isStored = (vendor: string | undefined) => vendor === "anthropic";
    const asked = askAboutKeys([ANTHROPIC], { canSignIn: true, isStored });
    expect(asked.choices.map(({ words }) => words)).toEqual([
      "No, use it to sign in (replaces the stored key)",
      "Send it as it is",
      "Back to my message",
    ]);
    expect(asked.choices[asked.marked]?.answer).toBe("back");
    const other = askAboutKeys([`gsk_${mixed(52)}`], { canSignIn: true, isStored });
    expect(other.choices[other.marked]?.words).toBe("No, use it to sign in");
  });

  it("marks the way back while it is not known whether a key is stored, and claims nothing", () => {
    const asked = askAboutKeys([ANTHROPIC], { canSignIn: true, isStored: () => undefined });
    expect(asked.choices[0]?.words).toBe("No, use it to sign in");
    expect(asked.choices[asked.marked]?.answer).toBe("back");
  });

  it("does not guess whose key it is when several makers write the same beginning", () => {
    const asked = askAboutKeys([`sk-${mixed(48)}`], SIGNED_OUT);
    expect(asked.question).toBe("This looks like a secret key. Send it to the model?");
    expect(asked.choices[asked.marked]?.answer).toBe("sign-in");
    expect(asked.vendor).toBeUndefined();
    const again = askAboutKeys([`sk-${mixed(48)}`], { canSignIn: true, isStored: () => true });
    expect(again.choices[again.marked]?.answer).toBe("back");
  });

  it.each([
    ["a key of nobody who has a model", [`ghp_${mixed(36)}`], true],
    ["several keys", [ANTHROPIC, `gsk_${mixed(52)}`], true],
    ["a chat that can not sign in", [ANTHROPIC], false],
  ])("marks the way back for %s", (_, keys, canSignIn) => {
    const asked = askAboutKeys(keys, { ...SIGNED_OUT, canSignIn });
    expect(asked.choices.map(({ answer }) => answer)).toEqual(["back", "send"]);
    expect(asked.marked).toBe(0);
    expect(asked.key).toBeUndefined();
  });

  it("does not ask twice about a key that was sent on purpose, and asks about another one", () => {
    const sent = new SentKeys();
    sent.add([ANTHROPIC]);
    expect(sent.newIn(`again ${ANTHROPIC}`)).toEqual([]);
    expect(sent.newIn(`${ANTHROPIC} gsk_${mixed(52)}`)).toEqual([`gsk_${mixed(52)}`]);
    sent.clear();
    expect(sent.newIn(ANTHROPIC)).toEqual([ANTHROPIC]);
  });
});

describe("a line that is asked about", () => {
  it.each([
    "hello",
    "/steer x",
    "/remember x",
    "/plan x",
    "/deep-research x",
    "/ship x",
    "/title x",
    "/keyboard x",
  ])("%s", (line) => expect(isAskedAbout(line)).toBe(true));
  it.each(["/login anthropic x", "/mcp add x", "/config set x", "/connect", "!echo x"])(
    "not %s",
    (line) => expect(isAskedAbout(line)).toBe(false),
  );
});

describe("what stays in the box when the key signs in", () => {
  it.each(["", "ANTHROPIC_API_KEY=", "export ANTHROPIC_API_KEY=", "Bearer "])(
    "is nothing when it was only the key behind %j",
    (before) => expect(restOfMessage(`${before}${ANTHROPIC}`)).toBe(""),
  );
  it("is the message with the short form", () => {
    expect(restOfMessage(`my key is ${ANTHROPIC}, now fix the test`)).toBe(
      "my key is sk-ant-…9f2c, now fix the test",
    );
  });

  it("a value whose name says that it is secret is one, whoever made it", () => {
    const value = `wJalr/${mixed(36)}`;
    const line = `aws_secret_access_key=${value}`;
    expect(keysIn(`${line} is new`)).toEqual([value]);
    expect(withShortKeys(line)).toBe("aws_secret_access_key=wJal…9f2c");
    expect(holdsKey(withShortKeys(line))).toBe(false);
    expect(restOfMessage(line)).toBe("");
    const asked = askAboutKeys(new SentKeys().newIn(line), {
      canSignIn: true,
      isStored: () => false,
    });
    expect(asked.question).toBe("This looks like a secret key. Send it to the model?");
    expect(asked.choices.map(({ answer }) => answer)).toEqual(["back", "send"]);
    for (const one of everydayLines()) expect(holdsKey(one), one).toBe(false);
  });

  it("the path of a key and its id go to the model and into the saved chat whole", () => {
    for (const line of [
      "private_key_path=/etc/ssl/private/server2026key01.pem",
      "ssl_private_key: /etc/ssl/private/server2026key01.pem",
      'private_key = "keys/server2026key01.pem"',
      "api_key_id = 01HZX3K9T2M4N6P8Q0",
      "secret_name: prod/shop/database2026credentials",
      "secret: prod/shop/database2026credentials",
      "auth_token_url=/oauth2/v3/token4realms2026",
      `password_hash=${"5f4dcc3b".repeat(4)}`,
    ])
      expect(withShortKeys(`${line} is the line`), line).toBe(`${line} is the line`);
  });
});
