import { describe, expect, it } from "vitest";

import { redactPageLogConsoleText } from "./page-logs.js";

/**
 * Round 8: the redactor stays linear, reads the forms the round-7 re-lens listed, and keeps plain text. Every value is
 * made up and carries the marker `QZ9`. A record "redacts" when no marker survives; the record is also tried stringified
 * once to three times, as the console shows nested values. Items 1 to 9 are the numbered items of the round-8 task.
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

describe("round 8 item 1: linear cost", () => {
  const ESCAPE8 = "%2525252525252541";
  /** The four lens shapes at a total length `size`. */
  const shapes: Record<string, (size: number) => string> = {
    "A: pwd run then backslashes": (size) => "pwd".repeat(Math.ceil(size / 6)).slice(0, size / 2) + "\\".repeat(size / 2),
    "B: shape A and the 8-level escape": (size) => shapes["A: pwd run then backslashes"]!(size - ESCAPE8.length) + ESCAPE8,
    "C: PwPw run then backslashes": (size) => "Pw".repeat(Math.ceil(size / 4)).slice(0, size / 2) + "\\".repeat(size / 2),
    "D: pwd run and the 8-level escape": (size) => "pwd".repeat(Math.ceil(size / 3)).slice(0, size - ESCAPE8.length) + ESCAPE8,
    "A with fillers, ANSI escapes and entities between the words": (size) => `${"pwd᠏\x1b[1m&NegativeMediumSpace;".repeat(Math.ceil(size / 6))}`.slice(0, size / 2) + "\\".repeat(size / 2),
    "B with ANSI and OSC escapes between the words": (size) => `${"pwd\x1b[1m\x1b]0;t\x07".repeat(Math.ceil(size / 6))}`.slice(0, size - ESCAPE8.length) + ESCAPE8,
    "token words with entities and fillers, then a blank run": (size) => `${"token͏&shy;&NegativeThinSpace;".repeat(Math.ceil(size / 6))}`.slice(0, size / 2) + " ".repeat(size / 2),
    "backslash run before a blank": (size) => `token${"\\".repeat(size - 9)} QZ9`,
    "backslash runs between credential words": (size) => "token\\\\\\\\\\\\\\\\ ".repeat(Math.ceil(size / 14)).slice(0, size),
    "escaped control characters": (size) => "pwd\\u001b\\u0000\\b\\f".repeat(Math.ceil(size / 6)).slice(0, size),
  };
  const time = (text: string): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      for (let index = 0; index < 10; index += 1) redactPageLogConsoleText(text);
      best = Math.min(best, (performance.now() - started) / 10);
    }
    return best;
  };
  /** Linear is 16 (4096 / 256); the bound is twice that. */
  const RATIO_BOUND = 32;
  for (const [name, make] of Object.entries(shapes)) {
    it(`shape ${name}: the cost of 4096 characters is at most ${RATIO_BOUND} times the cost of 256 (16 is linear)`, () => {
      const small = make(256);
      const large = make(4096);
      expect(small.length).toBeLessThanOrEqual(256);
      expect(large.length).toBeLessThanOrEqual(4096);
      time(small);
      const smallMs = time(small);
      const largeMs = time(large);
      const ratio = largeMs / Math.max(smallMs, 0.02);
      process.stdout.write(`round 8 linear ${name}: ${smallMs.toFixed(2)} ms at 256, ${largeMs.toFixed(2)} ms at 4096, ratio ${ratio.toFixed(1)}\n`);
      expect(ratio).toBeLessThan(RATIO_BOUND);
      expect(largeMs).toBeLessThan(100);
    });
  }
});

describe("round 8 item 2: a backslash before a blank separator", () => {
  const records = ["token\\ QZ9", "password\\  QZ9", "token\\\\ QZ9", "x-api-key\\ QZ9", "dbPass\\ QZ9", "mysql --password\\ QZ9", "token\\ is QZ9", "password\\ QZ9 more"];
  for (const record of records) {
    it(`redacts ${JSON.stringify(record)} at every depth`, () => {
      expect(leakingDepths(record)).toEqual([]);
    });
  }
});

describe("round 8 item 3: a credential word ends at a name boundary", () => {
  const kept = ["SIDEBAR x", "PASSPORT y", "OTPLIB z", "myKeyboard x", "PWA installed ok", "TESTS PASSED in 3s", "action SIGNUP_SUCCESS @ 10:15:20", "dispatch SIDEBAR_TOGGLE done",
    "Received SIGINT, shutting down", "Process exited with SIGKILL 9", "OTPS left 3"];
  for (const line of kept) {
    it(`keeps ${JSON.stringify(line)}`, () => {
      expect(redactPageLogConsoleText(line)).toBe(line);
    });
  }
  const redacted = ["PASS_word: QZ9", "pass2: QZ9", "dbPass: QZ9", "SID=QZ9", "otpCode: QZ9", "DB_PASS=QZ9", "DBPASS=QZ9", "userOTP: QZ9", "DBPass=QZ9", "adminPass: QZ9", "clientKey=QZ9", "client_key=QZ9", "x-key: QZ9", "\\nsid=QZ9", "connect.sid=QZ9", "Pass-word: QZ9", "otp.code: QZ9", "sig=QZ9", "SIG_x=QZ9", "clientKey1=QZ9"];
  for (const line of redacted) {
    it(`still redacts ${JSON.stringify(line)}`, () => {
      expect(leakingDepths(line)).toEqual([]);
    });
  }
});

describe("round 8 item 4: ANSI escapes are zero-width separators", () => {
  const forms: readonly (readonly [string, string])[] = [
    ["CSI before the word", "\x1b[1mpass: QZ9"],
    ["CSI around the word", "\x1b[32motp\x1b[0m: QZ9"],
    ["CSI before a scheme word", "\x1b[1mBearer QZ9"],
    ["CSI before the second key", "x \x1b[1mpw=QZ9; token=QZ9"],
    ["CSI before sid", "\x1b[1msid=QZ9"],
    ["CSI before sig", "\x1b[1msig=QZ9"],
    ["CSI before otp and a blank", "\x1b[1motp QZ9"],
    ["CSI in the middle of the key", "tok\x1b[0men=QZ9"],
    ["CSI between key and separator", "token\x1b[0m: QZ9"],
    ["OSC ended by BEL", "\x1b]0;window title\x07pass: QZ9"],
    ["OSC ended by ST", "\x1b]8;;http://h/\x1b\\pw=QZ9"],
    ["C1 CSI", "\x9b1mpass: QZ9"],
    ["C1 CSI in the middle of the key", "tok\x9b0men=QZ9"],
    ["CSI with intermediate bytes", "\x1b[1 qpw=QZ9"],
    ["CSI after the word, before the value", "pass: \x1b[1mQZ9"],
  ];
  for (const [name, record] of forms) {
    it(`${name}: redacts every value at every depth`, () => {
      expect(leakingDepths(record)).toEqual([]);
    });
  }
  it("both values of `x \\x1b[1mpw=A1; token=B2` go", () => {
    const out = redactPageLogConsoleText("x \x1b[1mpw=A1; token=B2");
    expect(out).not.toContain("A1");
    expect(out).not.toContain("B2");
  });
  it("keeps the escape in the output outside a redacted span", () => {
    expect(redactPageLogConsoleText("\x1b[1mpass: QZ9")).toBe("\x1b[1mpass: [REDACTED]");
    expect(redactPageLogConsoleText("ok \x1b[32mgreen\x1b[0m then token=QZ9")).toBe("ok \x1b[32mgreen\x1b[0m then token=[REDACTED]");
  });
  it("keeps prose with colour codes and no credential word", () => {
    for (const line of ["\x1b[32mOK\x1b[0m build done in 3s", "\x1b[1m\x1b[31merror\x1b[0m: file not found", "\x1b]0;title\x07ready", "\x9b1mbold\x9b0m text"]) {
      expect(redactPageLogConsoleText(line)).toBe(line);
    }
  });
});

describe("round 8 item 5: fillers are the Default_Ignorable_Code_Point set", () => {
  const forms: readonly (readonly [string, string])[] = [
    ["U+180F raw", `tok᠏en=${MARK}`],
    ["U+180E raw", `tok᠎en=${MARK}`],
    ["U+E0100 raw", `tok\u{E0100}en=${MARK}`],
    ["U+E0100 as \\u{E0100}", `tok\\u{E0100}en=${MARK}`],
    ["U+E0100 as a surrogate pair escape", `tok\\udb40\\udd00en=${MARK}`],
    ["U+180F as \\u180f", `tok\\u180fen=${MARK}`],
    ["U+E0001 raw", `tok\u{E0001}en=${MARK}`],
    ["U+2065 raw", `tok⁥en=${MARK}`],
    ["U+061C raw", `tok؜en=${MARK}`],
    ["U+1D173 raw", `tok\u{1D173}en=${MARK}`],
    ["&NegativeMediumSpace;", `tok&NegativeMediumSpace;en=${MARK}`],
    ["&NegativeThinSpace;", `tok&NegativeThinSpace;en=${MARK}`],
    ["&NegativeVeryThinSpace;", `tok&NegativeVeryThinSpace;en=${MARK}`],
    ["&NegativeThickSpace;", `tok&NegativeThickSpace;en=${MARK}`],
    ["&hairsp; in the gap", `token&hairsp;=${MARK}`],
  ];
  for (const [name, record] of forms) {
    it(`${name}: redacts at every depth`, () => {
      expect(leakingDepths(record)).toEqual([]);
    });
  }
  it("every Default_Ignorable_Code_Point of this engine's Unicode tables, raw and as \\u{...}, splits no key", () => {
    const leaked: string[] = [];
    let count = 0;
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const character = String.fromCodePoint(code);
      if (!/\p{Default_Ignorable_Code_Point}/u.test(character)) continue;
      count += 1;
      for (const record of [`tok${character}en=${MARK}`, `tok\\u{${code.toString(16)}}en=${MARK}`, `token${character}=${MARK}`]) {
        if (redactPageLogConsoleText(record).includes(MARK)) leaked.push(`U+${code.toString(16)}: ${JSON.stringify(record)}`);
      }
    }
    process.stdout.write(`round 8 default-ignorable code points checked: ${count}, leaks ${leaked.length}\n`);
    expect(count).toBeGreaterThan(3000);
    expect(leaked.slice(0, 10)).toEqual([]);
  });
  it("keeps prose that holds fillers and no credential word", () => {
    for (const line of ["he᠏llo wor\u{E0100}ld", "a⁥b cﾠd ㅤe", "plain&NegativeThinSpace;text &ensp; here"]) {
      expect(redactPageLogConsoleText(line)).toBe(line);
    }
  });
});

describe("round 8 item 6: escaped control characters at depths 1 to 3", () => {
  const words = ["token", "password", "secret", "session", "api_key", "jwt", "cookie", "passwd", "credential", "Authorization", "signature", "pwd"];
  const separators = ["=", ": ", " ", " -> ", " => ", " is ", ">"];
  // The C0 controls except VT (decoded to a space as before): the 31 characters 0x00-0x1f without 0x0b.
  const controls = Array.from({ length: 32 }, (_unused, code) => code).filter((code) => code !== 0x0b).map((code) => String.fromCharCode(code));
  // 10,416 records, up to four redactions each: about 20 s alone and 70 s on four shared cores, as in CI, against the
  // package's 30 s. round 14 times the same grid at 120 s and bounds its regular-expression calls (page-logs-r14.test.ts).
  it("the grid: every record that redacts as written redacts at depths 1 to 3 as well", () => {
    const failures: string[] = [];
    let rows = 0;
    let redactedAsWritten = 0;
    for (const word of words) {
      for (const separator of separators) {
        for (const control of controls) {
          const records = [`${word}${control}${separator}${MARK} tail`, `${word}${control}[0m${separator}${MARK} tail`, `x${control}pw${separator}${MARK} tail`, `${control}${word}${separator}${MARK}`];
          for (const record of records) {
            rows += 1;
            if (redactPageLogConsoleText(record).includes(MARK)) continue;
            redactedAsWritten += 1;
            for (const depth of [1, 2, 3]) {
              if (redactPageLogConsoleText(stringifyTimes(record, depth)).includes(MARK)) failures.push(`depth ${depth}: ${JSON.stringify(record)}`);
            }
          }
        }
      }
    }
    process.stdout.write(`round 8 control grid: ${rows} rows, ${redactedAsWritten} redact as written, ${failures.length} leak at depth 1-3\n`);
    expect(redactedAsWritten).toBeGreaterThan(rows / 2);
    expect(failures.slice(0, 10)).toEqual([]);
  }, 120_000);
  const forms = ["token\\u001b[0m: QZ9", "password\\u001b[0m QZ9", "token\\u0000=QZ9 tail", "token\\u0007=QZ9", "\\fpass=QZ9", "\\bpw=QZ9", "\\fBearer QZ9", "\\bBasic QZ9", "x\\bpw=QZ9 tail", "x\\fsid: QZ9"];
  for (const record of forms) {
    it(`redacts the escaped form ${JSON.stringify(record)}`, () => {
      expect(leakingDepths(record)).toEqual([]);
    });
  }
});

describe("round 8 item 7: `\\/` and a stray `%` inside a punctuated name", () => {
  const records = ["password<\\/b>: QZ9", "<b>password<\\/b> QZ9", "token\\/x: QZ9", "{\"token\\/value\":\"QZ9\"}", "token\\-x: QZ9", "token\\]=QZ9", "token\\[0\\]=QZ9", "token%: QZ9", "{\"token%\":\"QZ9\"}", "token%%: QZ9", "token%x: QZ9", "token\\%: QZ9", "token%1b: QZ9"];
  for (const record of records) {
    it(`redacts ${JSON.stringify(record)} at every depth`, () => {
      expect(leakingDepths(record)).toEqual([]);
    });
  }
});

describe("round 8 item 8: blank separators are the Unicode White_Space set", () => {
  it("NEL after the key", () => {
    for (const record of ["sid\x85QZ9 x", "token\x85QZ9 x", "token\x85QZ9", "password:\x85QZ9"]) {
      expect(leakingDepths(record)).toEqual([]);
    }
  });
  it("every White_Space code point, as a separator and as an escape", () => {
    const whiteSpace = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, ...Array.from({ length: 11 }, (_unused, index) => 0x2000 + index), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000];
    const leaked: string[] = [];
    for (const code of whiteSpace) {
      const character = String.fromCharCode(code);
      for (const record of [`token${character}${MARK}`, `token${character}${MARK} x`, `password${character}${character}${MARK}`, `token\\u${code.toString(16).padStart(4, "0")}${MARK} x`]) {
        if (leakingDepths(record).length > 0) leaked.push(`U+${code.toString(16)}: ${JSON.stringify(record)}`);
      }
    }
    expect(leaked).toEqual([]);
  });
});

describe("round 8 item 9: after a blank separator the whole value goes", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["token \\r0ckQZ9", "token [REDACTED]"],
    ["secret \\n\\t\\rQZ9", "secret [REDACTED]"],
    ["password \\tQZ9", "password [REDACTED]"],
    ["token \\nQZ9", "token [REDACTED]"],
    ["Bearer \\r0ckQZ9", "Bearer \\r[REDACTED]"],
    ["password=\\r0ckQZ9", "password=[REDACTED]"],
  ];
  for (const [input, expected] of cases) {
    it(`${JSON.stringify(input)} keeps no character of the value`, () => {
      expect(redactPageLogConsoleText(input)).toBe(expected);
    });
  }
});

describe("round 8 item 11: the lens inputs and the closed limits", () => {
  // Inputs of LENS-logs6 and LENS-logs7 that the round-7 corpus did not hold, and key forms that round 8 reads.
  const inputs = [
    "token → QZ9", "token | QZ9", "token﹕QZ9", "token∶QZ9", "token꞉QZ9", "token|QZ9", "token→QZ9", "token→QZ9 x",
    "api+key=QZ9", "password+is+QZ9", "api\\_key: QZ9", "API\\_KEY=QZ9", "private\\_key: QZ9", "api.key=QZ9", "access.key: QZ9", "client\\_key: QZ9",
    "CREDENTİAL=QZ9", "APİ_KEY=QZ9", "SESSİON=QZ9", "apı_key=QZ9",
    "token/a/b/c: QZ9", "secret/data/myapp/db: QZ9", `token${"?".repeat(30)}: QZ9`, `token_${"x".repeat(260)}=QZ9`, `token_${"a".repeat(1000)}=QZ9`, `{"${"a".repeat(3000)}_token":"QZ9"}`,
    "token/QZ9", "token?QZ9", "token#QZ9", "token~QZ9", "token*QZ9",
    "Password confirmation code: QZ9",
  ];
  for (const record of inputs) {
    it(`redacts ${JSON.stringify(record.length > 60 ? `${record.slice(0, 40)}...(${record.length})` : record)} at every depth and inside a record`, () => {
      expect(leakingDepths(record)).toEqual([]);
      expect(redactPageLogConsoleText(JSON.stringify({ msg: record }))).not.toContain(MARK);
    });
  }

  // Each documented limit is pinned as it behaves: the text stays. None of these names is a credential word followed by a
  // plain-ASCII value: they are names that are not credential words, names whose
  // short word has no name boundary, a record split in two, and an escape nested past 8 levels.
  const limits = [
    "key=QZ9", "code=QZ9", "refresh=QZ9",
    // Round 9 removed `pinCode`, `usersid`, `otpcode`, `USERSID`, `AWSKEY`, `clientKEY`, `hmacKEY` and `License key` from the limits: they are read now (page-logs-r9.test.ts).
    // Round 12 removed the escape nested past 8 levels and the dotted name `client.key`: the record is cut from the escape, and the value of the dotted name is read (page-logs-r12.test.ts).
  ];
  for (const record of limits) {
    it(`documented limit: ${JSON.stringify(record)} is kept as written`, () => {
      expect(redactPageLogConsoleText(record)).toBe(record);
    });
  }
  it("the redactor reads one record: a value in the record after the one with the key is for the page log (page-logs-r12.test.ts)", () => {
    expect(redactPageLogConsoleText("Your token is:")).toBe("Your token [REDACTED]");
    expect(redactPageLogConsoleText(MARK)).toBe(MARK);
  });
});

describe("round 8 self-review: forms found by the review", () => {
  const redacted = [
    "password\x9b:QZ9", "token\x1b[=QZ9", "token\x1b[\x1b[1m=QZ9",
    "api&period;key=QZ9", "access&plus;key=QZ9", "private&UnderBar;key=QZ9", "\\u{0000074}oken=QZ9", "\\x{0000074}oken=QZ9",
  ];
  for (const record of redacted) {
    it(`redacts ${JSON.stringify(record)} at every depth`, () => {
      expect(leakingDepths(record)).toEqual([]);
    });
  }
  it("a run of backslash-quote units costs the same at 256 and 4096 characters", () => {
    const time = (text: string): number => {
      const started = performance.now();
      redactPageLogConsoleText(text);
      return performance.now() - started;
    };
    const large = `token${"\\\"".repeat(2000)}=QZ9`.slice(0, 4096);
    time(large);
    const ms = Math.min(time(large), time(large), time(large));
    process.stdout.write(`round 8 backslash-quote run at 4096: ${ms.toFixed(2)} ms\n`);
    expect(ms).toBeLessThan(25);
  });
  it("keeps a colour-wrapped URL as a URL", () => {
    expect(redactPageLogConsoleText("\x1b[34mhttps://a.b/x?y=1\x1b[0m ok")).toBe("\x1b[34mhttps://a.b/x\x1b[0m ok");
  });
  it("documented limits of the review: Key followed by more name, and terminal escapes other than CSI and OSC", () => {
    // Round 9 reads `clientKey_id` (the `Key` ending) and the `ESC (` charset designators; `tok\x1b(Been` is `tokeen` once the designator is gone, so it is no key.
    for (const record of ["tok\x1b(Been=QZ9"]) expect(redactPageLogConsoleText(record)).toContain(MARK);
  });
});
