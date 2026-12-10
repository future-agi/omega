import { describe, expect, it } from "vitest";

import { redactPageLogConsoleText } from "./page-logs.js";

/**
 * Round 9: the credential-named limits the round-8 ruling closed, the OAuth URL parameters, the `Key` endings, linear
 * cost on long backslash, blank and punctuation runs, ANSI escapes as separators, URLs after any CSI, the whole
 * entity table for white space and ignorable characters, and both readings of the Hangul fillers. Every value is made up and
 * carries the marker `QZ9`. A record "redacts" when no marker survives; each listed form is also tried stringified once
 * to three times, as the console shows nested values. The items are the numbered items of the round-9 task.
 */
const MARK = "QZ9";

function stringifyTimes(text: string, depth: number): string {
  let out = text;
  for (let level = 0; level < depth; level += 1) out = JSON.stringify(out);
  return out;
}

/** The depths at which a record is tried: as written, and stringified 1 to 3 times. */
const DEPTHS = [0, 1, 2, 3] as const;

function leakingDepths(text: string): number[] {
  return DEPTHS.filter((depth) => redactPageLogConsoleText(stringifyTimes(text, depth)).includes(MARK));
}

function redactsAtEveryDepth(forms: readonly string[]): void {
  for (const record of forms) {
    it(`redacts ${JSON.stringify(record)} at depths 0 to 3`, () => {
      expect(leakingDepths(record)).toEqual([]);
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

describe("round 9 item 1: all-caps glued names that end in a credential word", () => {
  redactsAtEveryDepth([
    `AWSKEY=${MARK}`, `USERSID=${MARK}`, `clientKEY: ${MARK}`, `DBPASS=${MARK}`, `APITOKEN=${MARK}`, `MYSECRET=${MARK}`,
    `AWSKEY: ${MARK}`, `{"USERSID":"${MARK}"}`, `hmacKEY=${MARK}`, `AWSSIG=${MARK}`, `MYPW=${MARK}`, `USEROTP=${MARK}`, `usersid=${MARK}`, `masterkey=${MARK}`,
    `dbpass=${MARK}`, `monkey: ${MARK}`, `SIGKEY=${MARK}`, `PWHASH=${MARK}`, `passhash=${MARK}`, `otpseed=${MARK}`, `SIDvalue=${MARK}`,
  ]);
  staysUnchanged(["SIDEBAR x", "PASSPORT y", "OTPLIB z", "myKeyboard x", "PWA installed ok"]);
});

describe("round 9 item 2: glued *code credentials", () => {
  redactsAtEveryDepth([
    `otpcode=${MARK}`, `pinCode: ${MARK}`, `pincode=${MARK}`, `pin_code=${MARK}`, `passcode=${MARK}`, `authcode=${MARK}`, `verificationCode: ${MARK}`, `mfa_code=${MARK}`, `2faCode=${MARK}`,
    `OTPcode: ${MARK}`, `verification-code=${MARK}`, `{"pinCode":"${MARK}"}`,
  ]);
  staysUnchanged(["code=5", "bare code: 200 ok", "the code was fine"]);
});

describe("round 9 item 3: two-word credential names that end in key, token or secret", () => {
  redactsAtEveryDepth([
    `License key: ${MARK}`, `licenseKey=${MARK}`, `license_key=${MARK}`, `Session token: ${MARK}`, `client secret: ${MARK}`, `Signing key = ${MARK}`,
    `Master key: ${MARK}`, `Private key: ${MARK}`, `Refresh key: ${MARK}`, `Access key: ${MARK}`, `Auth key: ${MARK}`, `Secret key: ${MARK}`, `API key: ${MARK}`, `Client Key = ${MARK}`,
  ]);
  staysUnchanged(["the key point is", "client.key from disk", "the key", "key=x", "refresh=x", "keyboard shortcut"]);
  it("a word after the credential word is kept as base kept it: `token budget is` redacts only after the word, `the key point is` is unchanged", () => {
    expect(redactPageLogConsoleText("the key point is")).toBe("the key point is");
    expect(redactPageLogConsoleText("token budget is")).toBe("token [REDACTED]");
  });
});

describe("round 9 item 4: OAuth and OIDC parameters in a URL query or fragment", () => {
  redactsAtEveryDepth([
    `https://app.example/cb?code=${MARK}a&state=${MARK}b`,
    `https://app.example/cb?code=${MARK}`,
    `https://app.example/cb?state=${MARK}`,
    `GET /cb?state=${MARK}a&code=${MARK}b 200`,
    `GET /cb?x=1&code=${MARK} 200`,
    `GET /cb?x=1&state=${MARK} 200`,
    `"redirect":"https:\\/\\/x.example\\/#id_token=${MARK}.a.b&state=${MARK}"`,
    `https://x.example/#access_token=${MARK}&state=${MARK}`,
    `https://x.example/#state=${MARK}&code=${MARK}`,
    `https://x.example/#a=1&state=${MARK}`,
    `https://x.example/cb?refresh_token=${MARK}`,
    `https%3A%2F%2Fx.example%2Fcb%3Fcode%3D${MARK}%26state%3Dq`,
    `https://x.example/cb?x=1&amp;code=${MARK}`,
    `redirected-tohttps://x.example/cb?code=${MARK}`,
    `{"url":"https://x.example/cb?code=${MARK}&state=s"}`,
    `https://x.example/cb?CODE=${MARK}`,
    `https://x.example/cb#x=1;state=${MARK}`,
  ]);
  staysUnchanged(["use code=5 to retry", "state=ready", "code=5", "the code and state: ok", "a=1&code=2", "fish&code=5 is a dish", "statement=1 and codec=2"]);
  it("a URL query with a code reads as origin and path with the value gone", () => {
    const out = redactPageLogConsoleText(`see https://app.example/cb?code=${MARK}&state=xyz`);
    expect(out).not.toContain(MARK);
    expect(out).not.toContain("xyz");
    expect(out.startsWith("see https://app.example/cb")).toBe(true);
  });
});

describe("round 9 item 5: the `Not read` list", () => {
  // The limits that stay, each pinned as it behaves.
  staysUnchanged(["key=QZ9", "refresh=QZ9"]);
  // Round 12 removed the escape nested past 8 levels and the dotted name `client.key` from the limits (page-logs-r12.test.ts).
  it("the redactor reads one record: a value in the next record is for the page log (page-logs-r12.test.ts)", () => {
    expect(redactPageLogConsoleText("Your token is:")).toBe("Your token [REDACTED]");
    expect(redactPageLogConsoleText(MARK)).toBe(MARK);
  });
  // The forms that were limits in round 8 and are read now.
  redactsAtEveryDepth([`clientKey_id=${MARK}`, `tok\x1b(Ben=${MARK}`, `hmacKEY=${MARK}`, `USERSID=${MARK}`, `otpcode=${MARK}`, `pinCode: ${MARK}`, `License key: ${MARK}`]);
});

describe("round 9 item 6: `Key` and `KEY` endings followed by `_`, a digit or a camel step", () => {
  redactsAtEveryDepth([
    `STRIPE_KEY_LIVE=${MARK}`, `MASTER_KEY_V2=${MARK}`, `DB_ENCRYPTION_KEY_BASE64=${MARK}`, `license_key_v2=${MARK}`, `hmacKey_prod=${MARK}`, `encryptionKeyB64=${MARK}`,
    `signingKeyPem: ${MARK}`, `client_key_id=${MARK}`, `ssh_key_data=${MARK}`, `masterKeyBase64=${MARK}`, `clientKey_id=${MARK}`, `clientKeyId=${MARK}`, `x-key_value=${MARK}`, `client_KEY_x=${MARK}`, `clientKey1=${MARK}`,
  ]);
  staysUnchanged(["myKeyboard x"]);
});

describe("round 9 item 7: linear cost on long backslash, blank and punctuation runs", () => {
  const ESCAPE8 = "%2525252525252541";
  const words = (unit: string, size: number): string => unit.repeat(Math.max(1, Math.min(85, Math.floor(size / 2 / unit.length))));
  const tail = (size: number, used: number, fill: string): string => fill.repeat(Math.max(0, Math.ceil((size - used) / fill.length))).slice(0, Math.max(0, size - used));
  /** K85: up to 85 `pwd` words, then a run to the size; PDOT: the words, `/-.-.-.-` twice, then the run. */
  const shapes: Record<string, (size: number) => string> = {
    "K85: 85 pwd then backslashes": (size) => { const head = words("pwd", size); return head + tail(size, head.length, "\\"); },
    "K85 then blanks (decoded)": (size) => { const head = words("pwd", size); return head + tail(size, head.length, "%20"); },
    "PDOT: pwd words, /-.-.-.-, backslashes": (size) => { const head = `${words("pwd", size)}${"/-.-.-.-".repeat(2)}`; return head + tail(size, head.length, "\\"); },
    "K85 with fillers between the words": (size) => { const head = words("pwdㅤ", size); return head + tail(size, head.length, "\\"); },
    "K85 with ANSI escapes between the words": (size) => { const head = words("pwd\x1b[1m", size); return head + tail(size, head.length, "\\"); },
    "K85 with entities between the words": (size) => { const head = words("pwd&NegativeThinSpace;", size); return head + tail(size, head.length, "\\"); },
    "K85 with charset designators between the words": (size) => { const head = words("pwd\x1b(B", size); return head + tail(size, head.length, "\\"); },
    "K85 with the 8-level escape": (size) => { const head = words("pwd", size); return head + tail(size - ESCAPE8.length, head.length, "\\") + ESCAPE8; },
    "K85 with fillers and the 8-level escape": (size) => { const head = words("pwdㅤ", size); return head + tail(size - ESCAPE8.length, head.length, "\\") + ESCAPE8; },
    "K85 with ANSI escapes and the 8-level escape": (size) => { const head = words("pwd\x1b[1m", size); return `\x1b[1m${head}${tail(size - ESCAPE8.length - 4, head.length, "\\")}${ESCAPE8}`; },
    "PDOT with entities and the 8-level escape": (size) => { const head = `${words("pwd&NegativeThinSpace;", size)}${"/-.-.-.-".repeat(2)}`; return head + tail(size - ESCAPE8.length, head.length, "\\") + ESCAPE8; },
    "token words then a blank run": (size) => { const head = words("token", size); return head + tail(size, head.length, " "); },
    "token words with fillers then a blank run": (size) => { const head = words("tokenㅤ", size); return head + tail(size, head.length, "ㅤ"); },
    "punctuation run after a word": (size) => `pwd${tail(size - 3, 0, "?.")}`,
  };
  /** Milliseconds per call: the best of 3 rounds, each long enough (at least 20 ms in all) that the clock does not decide the result. */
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
    it(`shape ${name}: the cost of 4096 characters is at most ${RATIO_BOUND} times the cost of 256 (16 is linear)`, () => {
      const small = make(256);
      const large = make(4096);
      expect(small.length).toBeLessThanOrEqual(256);
      expect(large.length).toBeLessThanOrEqual(4096);
      const smallMs = time(small);
      const largeMs = time(large);
      const ratio = largeMs / smallMs;
      process.stdout.write(`round 9 linear ${name}: ${smallMs.toFixed(3)} ms at 256, ${largeMs.toFixed(3)} ms at 4096, ratio ${ratio.toFixed(1)}\n`);
      expect(ratio).toBeLessThan(RATIO_BOUND);
      expect(largeMs).toBeLessThan(100);
    });
  }
  it("a run of backslash-quote units: the cost at 4096 characters is at most 32 times the cost at 256", () => {
    const make = (size: number): string => `token${"\\\"".repeat(size)}=QZ9`.slice(0, size);
    const smallMs = time(make(256));
    const largeMs = time(make(4096));
    process.stdout.write(`round 9 backslash-quote run: ${smallMs.toFixed(3)} ms at 256, ${largeMs.toFixed(3)} ms at 4096\n`);
    expect(largeMs / smallMs).toBeLessThan(32);
  });
  it("a long backslash run between a credential word and its value still redacts the value", () => {
    for (const run of [10, 255, 256, 257, 300, 1000, 3000]) {
      const record = `token${"\\".repeat(run)}: ${MARK}`;
      expect(redactPageLogConsoleText(record)).not.toContain(MARK);
    }
    for (const run of [10, 255, 256, 257, 300, 1000]) {
      expect(redactPageLogConsoleText(`token${" ".repeat(run)}${MARK}`.replaceAll("  ", " "))).not.toContain(MARK);
      expect(redactPageLogConsoleText(`token${"%20".repeat(run)}${MARK}`)).not.toContain(MARK);
    }
  });
});

describe("round 9 item 8: an ANSI escape separates, and never joins", () => {
  redactsAtEveryDepth([
    `ok\x1b[0msid=${MARK}`, `done\x1b[1mpw=${MARK}`, `user\x1b[1mpass: ${MARK}`, `x\x1b[0mBearer ${MARK}`, `x\x9b0mpw=${MARK}`, `token\x1b[0m${MARK} tail`, `pw\x1b[0m${MARK} tail`,
    `ok\x1b[0motp ${MARK}`, `ok\x1b[0msig=${MARK}`, `token\x1b[31m${MARK}\x1b[39m expires in 5m`, `x\x1b[Kpw=${MARK}`, `Bearer\x1b[0m${MARK} x`,
    `\x1b(B\x1b[mpass: ${MARK}`, `\x1b(Bpw=${MARK}`, `\x1b(Bsid=${MARK}`, `\x1b(BBearer ${MARK}`, `x\x1b)0pw=${MARK}`, `x\x1b(0sid=${MARK}`,
    `ok\x1b]0;title\x07sid=${MARK}`, `ok\x1b]8;;http://h/\x1b\\pw=${MARK}`, `x\x9d0;t\x9cpw=${MARK}`, `x\x1bPq\x1b\\pw=${MARK}`, `x\x90q\x9cpass: ${MARK}`,
  ]);
  it("keeps the escape in the output outside a redacted span", () => {
    expect(redactPageLogConsoleText(`ok\x1b[0msid=${MARK}`)).toBe("ok\x1b[0msid=[REDACTED]");
    expect(redactPageLogConsoleText(`\x1b(Bpw=${MARK}`)).toBe("\x1b(Bpw=[REDACTED]");
  });
  staysUnchanged(["\x1b[32mOK\x1b[0m build done in 3s", "\x1b[1m\x1b[31merror\x1b[0m: file not found", "\x1b]0;title\x07ready", "\x9b1mbold\x9b0m text", "\x1b(Bplain text\x1b[m"]);
});

describe("round 9 item 9: a URL after any CSI is projected", () => {
  const forms: readonly (readonly [string, string])[] = [
    ["\x1b[2Khttps://h/cb?x=QZ9&y=1", "\x1b[2Khttps://h/cb"],
    ["\x1b[0Khttps://h/cb?x=QZ9", "\x1b[0Khttps://h/cb"],
    ["\x1b[1Ahttps://h/p#frag=QZ9", "\x1b[1Ahttps://h/p"],
    ["\x1b[Hhttps://h/?x=QZ9", "\x1b[Hhttps://h/"],
    ["\x1b[34mhttps://a.b/x?y=1\x1b[0m ok", "\x1b[34mhttps://a.b/x\x1b[0m ok"],
    ["\x1b[2Khttps://h/cb?code=QZ9&state=1", "\x1b[2Khttps://h/cb[REDACTED]"],
  ];
  for (const [input, expected] of forms) {
    it(`projects ${JSON.stringify(input)}`, () => {
      const out = redactPageLogConsoleText(input);
      expect(out).not.toContain(MARK);
      expect(out).toBe(expected);
    });
  }
});

describe("round 9 item 10: the named character table for white space and ignorable characters", () => {
  // White space: a blank, so `api<ws>key` is the two-word name `api key`.
  const white = ["thinsp", "ThinSpace", "hairsp", "VeryThinSpace", "nbsp", "NonBreakingSpace", "ensp", "emsp", "emsp13", "emsp14", "numsp", "puncsp", "MediumSpace", "ThickSpace", "Tab", "NewLine"];
  // Ignorable: left out, so `tok<i>en` is `token`.
  const ignorable = ["ZeroWidthSpace", "NegativeVeryThinSpace", "NegativeThinSpace", "NegativeMediumSpace", "NegativeThickSpace", "shy", "zwj", "zwnj", "lrm", "rlm", "NoBreak", "ApplyFunction", "af", "InvisibleTimes", "it", "InvisibleComma", "ic"];
  redactsAtEveryDepth(white.map((name) => `api&${name};key=${MARK}`));
  redactsAtEveryDepth(white.map((name) => `access&${name};key: ${MARK}`));
  redactsAtEveryDepth(ignorable.map((name) => `tok&${name};en=${MARK}`));
  redactsAtEveryDepth([`api&thinsp;key=${MARK}`, `api&thinsp;key: ${MARK}`, `Session&thinsp;token ${MARK}`, `x&thinsp;pass: ${MARK}`]);
});

describe("round 9 item 11: Hangul fillers are read both as dropped and as blank", () => {
  const fillers = ["ㅤ", "ﾠ", "ᅟ", "ᅠ"];
  const forms: string[] = [];
  for (const filler of fillers) {
    forms.push(`pass${filler}word=${MARK}`, `token${filler}${MARK}`, `secret${filler}${filler}${MARK}`, `pw${filler}${MARK} tail`, `password${filler}${MARK} tail`, `x${filler}Bearer ${MARK}`, `tok${filler}en=${MARK}`, `pa${filler}ss: ${MARK}`);
  }
  forms.push(`pass\\u3164word=${MARK}`, `token\\u3164${MARK}`, `token&#12644;${MARK}`, `pass&#x3164;word=${MARK}`, `token%E3%85%A4${MARK}`, `token\\u115f${MARK} more`);
  redactsAtEveryDepth(forms);
  staysUnchanged(["plainㅤprose with a filler", "ㅤleading and trailingㅤ"]);
});

describe("round 9 item 12: the views each level reads", () => {
  it("a record that no view finds a key in is kept whole", () => {
    expect(redactPageLogConsoleText("loaded 12 modules in 30ms")).toBe("loaded 12 modules in 30ms");
  });
});

describe("round 9 self-review: forms found by the red team", () => {
  redactsAtEveryDepth([
    `stripekey_live=${MARK}`, `awskey1=${MARK}`, `dbkey_id=${MARK}`, `hmackeyBase64=${MARK}`, `usersid_1=${MARK}`, `dbpass1=${MARK}`, `dbpw_x=${MARK}`, `userotp2=${MARK}`,
    `awsKEYID=${MARK}`, `appKEYB64=${MARK}`, `<userpw>${MARK}</userpw>`, `<sshkey>${MARK}</sshkey>`,
    `smsCode=${MARK}`, `recoveryCode: ${MARK}`, `backupCode=${MARK}`, `twoFactorCode=${MARK}`, `verifyCode=${MARK}`, `inviteCode=${MARK}`, `resetCode=${MARK}`,
    `verification code: ${MARK}`, `mfa code=${MARK}`, `pin code: ${MARK}`, `one-time code: ${MARK}`, `2FA code: ${MARK}`, `PIN=${MARK}`, `pin: ${MARK}`,
    "license\tkey\t" + MARK, "api\tkey " + MARK,
    `/cb?scope=${"openid%20profile%20".repeat(20)}&amp;state=${MARK}`, `/cb?x=${"a".repeat(300)}&code=${MARK}`, `/cb?x=${"a".repeat(300)};state=${MARK}`,
    `to\x1b]8;;http://x\x1b\\ken=${MARK}`, `pa\x1bPq#0\x1b\\ss=${MARK}`, `to\x1bXabc\x1b\\ken=${MARK}`, `to\x1b^abc\x1b\\ken=${MARK}`, `to\x9d0;t\x1b\\ken=${MARK}`,
  ]);
  staysUnchanged(["keyboard shortcut", "ping the server", "pinned version"]);
  it("a query with many code= parameters costs at most 32 times more at 4096 characters than at 256", () => {
    const make = (size: number): string => `/cb?${"a&code=".repeat(Math.ceil(size / 7))}`.slice(0, size).replace(/code=$/u, "code=x");
    const time = (text: string): number => { let best = Infinity; for (let r = 0; r < 3; r += 1) { let n = 0; const t = performance.now(); while (performance.now() - t < 20 || n < 3) { redactPageLogConsoleText(text); n += 1; } best = Math.min(best, (performance.now() - t) / n); } return best; };
    expect(time(make(4096)) / time(make(256))).toBeLessThan(32);
  });
});
