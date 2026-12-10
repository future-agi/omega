import { describe, expect, it } from "vitest";
import * as cliMain from "./cli-main.js";

// fw107b r10/r11 (fi-security's boundary conditions): masking over an ordered stream of writes. A protected spelling, or a
// command-line run that triggers the connect-store read, split at ANY position across writes must still be caught;
// ordinary text is not held; the store is read once, and only after a trigger.

type Sources = {
  always: readonly string[]; triggers: readonly string[]; gated: () => readonly string[]; placeholder: string;
  candidateRuns?: boolean; gatedFailClosed?: () => boolean; gatedVersion?: () => number; jsonMode?: boolean;
};
type Masker = { push(piece: string): string; flush(): string; readonly hasTriggered: boolean; readonly holding?: boolean };
/** Read through cli-main's namespace (it re-exports the class), so this file compiles where the class does not exist yet. */
const OutputMaskStream = (cliMain as unknown as { readonly OutputMaskStream?: new (sources: Sources) => Masker }).OutputMaskStream;

// Synthetic values (not credentials): the env value has a quote and a backslash (its JSON-escaped spelling differs),
// the stored key has + and = (its percent spelling differs).
const ENV = 'corr"ect-horse\\battery-staple';
const KEY = "Zq3vT8bLm2Xr7Kp1+Wn5Yc9Hd4Gf6Js0A==";
const TRIGGER = "typed-path-segment-0123456789";
/** Raw, JSON-escaped once to three times, percent-encoded with upper- and lower-case hex (what cli-main hands the masker). */
const spellings = (value: string): string[] => {
  const escaped1 = JSON.stringify(value).slice(1, -1);
  const escaped2 = JSON.stringify(escaped1).slice(1, -1);
  const escaped3 = JSON.stringify(escaped2).slice(1, -1);
  const percent = encodeURIComponent(value);
  return [...new Set([value, escaped1, escaped2, escaped3, percent, percent.split("%").map((part, index) => (index === 0 ? part : part.slice(0, 2).toLowerCase() + part.slice(2))).join("%")])];
};

function masker(gated: () => readonly string[] = () => spellings(KEY), triggers: readonly string[] = [TRIGGER]): Masker {
  expect(OutputMaskStream).toBeTypeOf("function");
  return new OutputMaskStream!({ always: spellings(ENV), triggers, gated, placeholder: "[redacted]" });
}

describe("a protected spelling split across writes never leaks", () => {
  for (const [label, secret, text] of [
    ["env value", ENV, (spelling: string) => `before ${spelling} after\n`],
    ["stored key after a trigger", KEY, (spelling: string) => `echo ${TRIGGER}: ${spelling} after\n`]
  ] as const) {
    it(`${label}: every spelling, split at every position into three writes`, () => {
      for (const spelling of spellings(secret)) {
        const full = text(spelling);
        for (let first = 0; first <= full.length; first += 1) {
          for (let second = first; second <= full.length; second += 3) {
            const stream = masker();
            const out = stream.push(full.slice(0, first)) + stream.push(full.slice(first, second)) + stream.push(full.slice(second)) + stream.flush();
            expect(out, `${JSON.stringify(spelling)} at ${first}/${second}`).not.toContain(spelling);
            expect(out).toContain("[redacted]");
            expect(out.endsWith(" after\n")).toBe(true);
          }
        }
      }
    });
  }

  it("a trigger split across writes still loads the stored keys, once", () => {
    let reads = 0;
    const full = `${TRIGGER} then ${KEY}\n`;
    for (let cut = 1; cut < TRIGGER.length; cut += 1) {
      reads = 0;
      const stream = masker(() => { reads += 1; return spellings(KEY); });
      const out = stream.push(full.slice(0, cut)) + stream.push(full.slice(cut)) + stream.flush();
      expect(out).not.toContain(KEY);
      expect(reads).toBe(1);
    }
  });
});

describe("ordinary output is written at once and reads nothing", () => {
  it("a prompt with no newline, a progress line and JSON pass through unheld, and nothing is read", () => {
    const stream = masker(() => { throw new Error("the store was read without a trigger"); });
    for (const text of ["Proceed? [y/N] ", "\r 42% ████░░░░", '{"ok":true,"id":"run_01HF8Z5K3Q9V7N2M4X6B8C0D1E"}\n']) {
      expect(stream.push(text)).toBe(text);
    }
    expect(stream.hasTriggered).toBe(false);
  });

  it("an exact replacement inside a JSON document keeps it valid", () => {
    const stream = masker();
    const json = JSON.stringify({ trigger: TRIGGER, key: KEY, env: ENV, nested: [KEY] });
    const out = stream.push(json) + stream.flush();
    expect(() => JSON.parse(out)).not.toThrow();
    expect(out).not.toContain(KEY);
    expect(out).not.toContain(JSON.stringify(ENV).slice(1, -1));
  });

  it("bounded work: repeated near-matches of a long protected value", () => {
    const stream = new OutputMaskStream!({ always: [`${"a".repeat(1000)}b`], triggers: [], gated: () => [], placeholder: "[redacted]" });
    const started = performance.now();
    for (let index = 0; index < 400; index += 1) stream.push("a".repeat(5000));
    stream.flush();
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

// A candidate run (16+ characters of A-Z a-z 0-9 + / = _ - holding a
// letter and a digit) also triggers the store read, so a saved key that reaches output from a file, stdin or config is
// masked; a store that is there but cannot be read fails closed; a key saved later is masked after the store's version
// changes.
describe("option B: a saved key that was never typed, a store that cannot be read, a key saved later", () => {
  const SHA = "3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8b9c0d1e2f";
  const optionB = (extra: Partial<Sources> = {}): Masker => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated: () => spellings(KEY), placeholder: "[redacted]", ...extra });
  };

  it("a saved key in every spelling, split at every position into three writes, is masked after exactly one read", () => {
    for (const spelling of spellings(KEY)) {
      const full = `from a file: ${spelling} done\n`;
      for (let first = 0; first <= full.length; first += 1) {
        for (let second = first; second <= full.length; second += 4) {
          let reads = 0;
          const stream = optionB({ gated: () => { reads += 1; return spellings(KEY); } });
          const out = stream.push(full.slice(0, first)) + stream.push(full.slice(first, second)) + stream.push(full.slice(second)) + stream.flush();
          expect(out, `${JSON.stringify(spelling)} at ${first}/${second}`).toBe("from a file: [redacted] done\n");
          expect(reads).toBe(1);
        }
      }
    }
  });

  it("text with no candidate run is written at once and reads nothing (S5 still holds there)", () => {
    const stream = optionB({ gated: () => { throw new Error("the store was read without a candidate run"); } });
    for (const text of ["Proceed? [y/N] ", "\r 42% ████░░░░", "the quick brown fox 0123\n", '{"ok":true,"count":12}\n', "Enter name: "]) {
      expect(stream.push(text)).toBe(text);
    }
    expect(stream.hasTriggered).toBe(false);
  });

  it("with no store a SHA is unchanged; with a store that cannot be read every candidate run is masked, at every split", () => {
    const line = `commit ${SHA} on main\n`;
    const absent = optionB({ gated: () => [], gatedFailClosed: () => false });
    expect(absent.push(line) + absent.flush()).toBe(line);
    for (let cut = 0; cut <= line.length; cut += 1) {
      const stream = optionB({ gated: () => [], gatedFailClosed: () => true });
      expect(stream.push(line.slice(0, cut)) + stream.push(line.slice(cut)) + stream.flush(), `cut ${cut}`).toBe("commit [redacted] on main\n");
    }
  });

  it("a key saved after the first read is masked once the store's version changes", () => {
    let version = 0;
    let saved: string[] = [];
    const stream = optionB({ gated: () => saved, gatedVersion: () => version });
    let out = stream.push(`run ${SHA}\n`);
    saved = spellings(KEY);
    version = 1;
    out += stream.push(`saved ${KEY}\n`) + stream.flush();
    expect(out).toBe(`run ${SHA}\nsaved [redacted]\n`);
  });
});

// No saved key's start is released as it is, at any delay or
// at the end of a stream; patterns longer than the old 1024 hold are held whole; a percent spelling in mixed-case hex is
// matched.
describe("r13: the end does not release a key's start; long patterns; mixed-case percent", () => {
  const optionB = (gated: () => readonly string[] = () => spellings(KEY)): Masker => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated, placeholder: "[redacted]" });
  };
  const mixedHex = (percent: string): string => percent.split("%").map((part, index) => (index === 0 ? part : (index % 2 === 0 ? part.slice(0, 1).toLowerCase() + part.slice(1, 2) : part.slice(0, 1) + part.slice(1, 2).toLowerCase()) + part.slice(2))).join("%");

  it("a stream that ends partway through a saved key writes [redacted] at every cut, before or after any read", () => {
    for (let cut = 1; cut < KEY.length; cut += 1) {
      // At true termination a held run that could start a saved key reads the store once, so
      // the key's start is [redacted] at every length, with or without a digit in it yet.
      const stream = optionB();
      const out = stream.push(`ends with ${KEY.slice(0, cut)}`) + stream.flush();
      expect(out, `cut ${cut}`).toBe("ends with [redacted]");
      // Once the store has been read (a candidate run earlier in the stream), every cut is [redacted].
      const read = optionB();
      const after = read.push(`id run_01HF8Z5K3Q9V7N2M4X\nends with ${KEY.slice(0, cut)}`) + read.flush();
      expect(after, `read, cut ${cut}`).toBe("id run_01HF8Z5K3Q9V7N2M4X\nends with [redacted]");
    }
  });

  it("a percent spelling in mixed-case hex, split at every position, is masked", () => {
    const mixed = mixedHex(encodeURIComponent(KEY));
    expect(mixed).not.toBe(encodeURIComponent(KEY));
    expect(mixed).not.toBe(encodeURIComponent(KEY).toLowerCase());
    const full = `GET /x?k=${mixed} ok\n`;
    for (let cut = 0; cut <= full.length; cut += 1) {
      const stream = optionB();
      expect(stream.push(full.slice(0, cut)) + stream.push(full.slice(cut)) + stream.flush(), `cut ${cut}`).toBe("GET /x?k=[redacted] ok\n");
    }
  });

  it("a 2000-character saved value (an OAuth access token's length), split anywhere, is masked whole", () => {
    const token = `eyJ${"A1b2C3d4E5".repeat(200)}`.slice(0, 2000);
    const full = `token ${token} ok\n`;
    for (let cut = 0; cut <= full.length; cut += 23) {
      const stream = optionB(() => [token]);
      expect(stream.push(full.slice(0, cut)) + stream.push(full.slice(cut)) + stream.flush(), `cut ${cut}`).toBe("token [redacted] ok\n");
    }
  });
});

// At true termination the store is read once only when the stream
// ends holding text that could start a saved key; a stream that ends with nothing held (no output, a newline, a space,
// punctuation) reads nothing, and an ordinary word that starts no saved key is written unchanged after the read.
describe("r17: the read at true termination", () => {
  const ALL_LETTERS = "qwertyuiopasdfghjklzxcvbnmQWERTY";
  const strict = (gated: () => readonly string[]): Masker => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated, placeholder: "[redacted]" });
  };

  it("a stream that ends with nothing held reads nothing: no output, a newline, a space, punctuation", () => {
    for (const text of ["", "done\n", "Proceed? [y/N] ", "Enter the run name: ", "saved.", "42%\n"]) {
      const stream = strict(() => { throw new Error(`read for ${JSON.stringify(text)}`); });
      expect(stream.push(text) + stream.flush(), JSON.stringify(text)).toBe(text);
      expect(stream.hasTriggered).toBe(false);
    }
  });

  it("a digitless start of a saved key at termination is [redacted] (one read)", () => {
    for (const [key, cut] of [[KEY, 2], [ALL_LETTERS, 8], [ALL_LETTERS, 20]] as const) {
      for (const lead of ["token: ", "token=", "Bearer ", ""]) {
        let reads = 0;
        const stream = strict(() => { reads += 1; return spellings(key); });
        expect(stream.push(`${lead}${key.slice(0, cut)}`) + stream.flush(), `${JSON.stringify(lead)} ${key.slice(0, 4)} cut ${cut}`).toBe(`${lead}[redacted]`);
        expect(reads).toBe(1);
      }
    }
  });

  it("an ordinary word at termination that starts no saved key is written unchanged after one bounded read", () => {
    // "fizZ" and "Zq" end in the first characters of KEY, but inside a word and shorter than TERMINAL_GLUED_PREFIX_MIN.
    for (const text of ["Press Enter to continue", "done in 12ms", "step 2/3", "fizZ", "buzzZq", " 42%"]) {
      let reads = 0;
      const stream = strict(() => { reads += 1; return spellings(KEY); });
      expect(stream.push(text) + stream.flush(), JSON.stringify(text)).toBe(text);
      expect(reads, JSON.stringify(text)).toBe(1);
    }
  });

  it("the start of a typed run at termination reads once", () => {
    let reads = 0;
    const typed = new OutputMaskStream!({ always: [], triggers: [TRIGGER], candidateRuns: true, gated: () => { reads += 1; return []; }, placeholder: "[redacted]" });
    typed.push(`echo ${TRIGGER.slice(0, 6)}`);
    typed.flush();
    expect(reads).toBe(1);
  });
});

// G1, a known value's start held right after a letter or
// digit at the end of a stream is [redacted] from TERMINAL_GLUED_PREFIX_MIN characters; G2, a saved key printed
// percent-encoded or JSON-escaped, never typed, is read for and masked at every split.
describe("r18: known values glued after a word; percent and JSON spellings of an untyped key", () => {
  const ENCODABLE = "Ab1+Cd2/Ef3=Gh4+Ij5";
  const QUOTED = 'Kl6"Mn7\\Op8"Qr9St0';
  const mixedHex = (percent: string): string => percent.split("%").map((part, index) => (index === 0 ? part : (index % 2 === 0 ? part.slice(0, 1).toLowerCase() + part.slice(1, 2) : part.slice(0, 1) + part.slice(1, 2).toLowerCase()) + part.slice(2))).join("%");
  const lowerHex = (percent: string): string => percent.split("%").map((part, index) => (index === 0 ? part : part.slice(0, 2).toLowerCase() + part.slice(2))).join("%");

  it("G1: an env value's start glued after a word at the end is [redacted] from 4 characters, up to all but one character", () => {
    expect(OutputMaskStream).toBeTypeOf("function");
    for (let cut = 1; cut < ENV.length; cut += 1) {
      const stream = new OutputMaskStream!({ always: spellings(ENV), triggers: [], candidateRuns: true, gated: () => [], placeholder: "[redacted]" });
      const out = stream.push(`abc${ENV.slice(0, cut)}`) + stream.flush();
      expect(out, `cut ${cut}`).toBe(cut >= 4 ? "abc[redacted]" : `abc${ENV.slice(0, cut)}`);
    }
  });

  it("G1: a saved key's start glued after a word, once the store was read (warm), is [redacted] from 4 characters", () => {
    for (let cut = 4; cut < KEY.length; cut += 1) {
      const stream = new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated: () => spellings(KEY), placeholder: "[redacted]" });
      const out = stream.push(`id run_01HF8Z5K3Q9V7N2M4X\nxyz${KEY.slice(0, cut)}`) + stream.flush();
      expect(out, `cut ${cut}`).toBe("id run_01HF8Z5K3Q9V7N2M4X\nxyz[redacted]");
    }
  });

  it("G2: an untyped saved key printed percent-encoded (upper, lower, mixed hex), split at every position, is read for once and masked", () => {
    const encoded = encodeURIComponent(ENCODABLE);
    for (const spelling of [encoded, lowerHex(encoded), mixedHex(encoded)]) {
      const full = `key ${spelling}\n`;
      for (let cut = 0; cut <= full.length; cut += 1) {
        let reads = 0;
        const stream = new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated: () => { reads += 1; return spellings(ENCODABLE); }, placeholder: "[redacted]" });
        const out = stream.push(full.slice(0, cut)) + stream.push(full.slice(cut)) + stream.flush();
        expect(out, `${spelling} cut ${cut}`).toBe("key [redacted]\n");
        expect(reads).toBe(1);
      }
    }
  });

  it("G2: an untyped saved key with a quote and a backslash, JSON-escaped once to three times, split at every position, is masked", () => {
    let escaped = QUOTED;
    for (let level = 1; level <= 3; level += 1) {
      escaped = JSON.stringify(escaped).slice(1, -1);
      const full = `{"k":"${escaped}"}\n`;
      for (let cut = 0; cut <= full.length; cut += 1) {
        const stream = new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated: () => spellings(QUOTED), placeholder: "[redacted]" });
        const out = stream.push(full.slice(0, cut)) + stream.push(full.slice(cut)) + stream.flush();
        expect(out, `level ${level} cut ${cut}`).toBe('{"k":"[redacted]"}\n');
      }
    }
    // The key printed raw, quotes and all, is one run too.
    const raw = new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated: () => spellings(QUOTED), placeholder: "[redacted]" });
    expect(raw.push(`raw ${QUOTED}\n`) + raw.flush()).toBe("raw [redacted]\n");
  });
});

// fw107b r20 (fi-security's proof obligation on r19): after the end of a stream (the command settled, or the process
// is exiting), another exit handler can still write. A spelling whose start the end wrote as [redacted] and whose rest
// arrives in one or more later writes is not written either; a later write that does not continue it is written whole.
// And text that only looks encoded passes byte for byte.
describe("r20: writes after the end; byte-exact non-matches", () => {
  const ENCODABLE = "Ab1+Cd2/Ef3=Gh4+Ij5";
  const ended = (gated: () => readonly string[] = () => spellings(KEY), always: readonly string[] = []): Masker => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always, triggers: [], candidateRuns: true, gated, placeholder: "[redacted]" });
  };

  it("a saved key cut at the end and completed by later exit-handler writes (one or two, every split) is never written", () => {
    for (let cut = 1; cut < KEY.length; cut += 1) {
      for (let second = cut; second <= KEY.length; second += 5) {
        const stream = ended();
        // The end: push then flush; each later write: push then flush (cli-main maskStream's ended branch).
        let out = stream.push(`key ${KEY.slice(0, cut)}`) + stream.flush();
        out += stream.push(KEY.slice(cut, second)) + stream.flush();
        out += stream.push(`${KEY.slice(second)} done\n`) + stream.flush();
        expect(out, `cut ${cut}/${second}`).toBe("key [redacted] done\n");
      }
    }
  });

  it("an env value cut at the end after a word (4+ bytes) and completed by a later write is never written", () => {
    for (let cut = 4; cut < ENV.length; cut += 1) {
      const stream = ended(() => [], spellings(ENV));
      const out = stream.push(`abc${ENV.slice(0, cut)}`) + stream.flush() + stream.push(`${ENV.slice(cut)}\n`) + stream.flush();
      expect(out, `cut ${cut}`).toBe("abc[redacted]\n");
    }
  });

  it("a later write that does not continue the redacted start is written whole", () => {
    const stream = ended();
    expect(stream.push(`key ${KEY.slice(0, 10)}`) + stream.flush()).toBe("key [redacted]");
    expect(stream.push("hello\n") + stream.flush()).toBe("hello\n");
  });

  it("an exempt start (1-3 bytes after a word, written as it is) completed by later writes: the rest is never written (always, cold, warm)", () => {
    const sources = [
      ["always (env value)", ENV, () => ended(() => [], spellings(ENV)), ""],
      ["cold store", KEY, () => ended(), ""],
      ["warm store", KEY, () => ended(), "id run_01HF8Z5K3Q9V7N2M4X\n"]
    ] as const;
    for (const [label, value, make, before] of sources) {
      for (const cut of [1, 2, 3]) {
        for (const pieces of [[value.slice(cut)], [value.slice(cut, cut + 5), value.slice(cut + 5)]]) {
          const stream = make();
          let out = stream.push(`${before}abc${value.slice(0, cut)}`) + stream.flush();
          // The exempt start is out already (it cannot be recalled); the rest of the value never follows it.
          expect(out, `${label} cut ${cut}`).toBe(`${before}abc${value.slice(0, cut)}`);
          for (const [index, piece] of pieces.entries()) {
            out += stream.push(index === pieces.length - 1 ? `${piece}\n` : piece) + stream.flush();
          }
          expect(out, `${label} cut ${cut} in ${pieces.length}`).toBe(`${before}abc${value.slice(0, cut)}[redacted]\n`);
          expect(out).not.toContain(value.slice(cut));
        }
      }
    }
  });

  it("a later write that continues the pending start and then diverges: the continuing bytes are dropped, the rest is written", () => {
    const replaced = ended();
    let out = replaced.push(`key ${KEY.slice(0, 10)}`) + replaced.flush();
    out += replaced.push(`${KEY.slice(10, 14)}XYZ unrelated\n`) + replaced.flush();
    expect(out).toBe("key [redacted]XYZ unrelated\n");
    const exempt = ended();
    out = exempt.push(`abc${KEY.slice(0, 3)}`) + exempt.flush();
    out += exempt.push(`${KEY.slice(3, 7)}XYZ\n`) + exempt.flush();
    expect(out).toBe(`abc${KEY.slice(0, 3)}[redacted]XYZ\n`);
  });

  it("encoded-looking text that is no saved key's spelling is written byte for byte at every split, after the read", () => {
    for (const text of ["%41%42%43%44%45%46%47%48%49%4A%4B%4C 1\n", '{"k":"x\\\"y12345678901234567"}\n', "id%2Frun%2F0123456789abcdef\n"]) {
      for (let cut = 0; cut <= text.length; cut += 1) {
        const stream = ended(() => spellings(ENCODABLE));
        expect(stream.push(text.slice(0, cut)) + stream.push(text.slice(cut)) + stream.flush(), `${JSON.stringify(text)} cut ${cut}`).toBe(text);
      }
    }
  });
});

// fw107b r21 (fi-security's r20 source review): (1) no character before a spelling can change whether it matches: a raw
// key starting with A-F right after "%" or "%2" is masked at every split, at the end and across later writes, for
// env (always) and saved (warm) values, alongside genuine mixed-case percent spellings; (2) failing closed, a run that
// keeps going after the end keeps the pending state bounded.
describe("r21: escape context outside a spelling; bounded pending state", () => {
  const HEXFIRST = ["Babc1234567890XYZ", "Ff0123456789abcdefGH", "D3adBeef0123456789xyz"];

  it("a raw value starting with A-F right after '%' or '%2', split at every position, is masked (env and warm store)", () => {
    expect(OutputMaskStream).toBeTypeOf("function");
    for (const value of HEXFIRST) {
      for (const lead of ["%", "%2", "x%2", "%%2"]) {
        const full = `${lead}${value}\n`;
        for (let cut = 0; cut <= full.length; cut += 1) {
          const always = new OutputMaskStream!({ always: [value], triggers: [], candidateRuns: true, gated: () => [], placeholder: "[redacted]" });
          expect(always.push(full.slice(0, cut)) + always.push(full.slice(cut)) + always.flush(), `always ${lead}${value} cut ${cut}`).toBe(`${lead}[redacted]\n`);
          const warm = new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated: () => spellings(value), placeholder: "[redacted]" });
          const out = warm.push("id run_01HF8Z5K3Q9V7N2M4X\n") + warm.push(full.slice(0, cut)) + warm.push(full.slice(cut)) + warm.flush();
          expect(out, `warm ${lead}${value} cut ${cut}`).toBe(`id run_01HF8Z5K3Q9V7N2M4X\n${lead}[redacted]\n`);
        }
      }
    }
  });

  it("its start at the end after '%2' (4+ bytes) is [redacted] and a later write's rest of it is not written", () => {
    for (const value of HEXFIRST) {
      for (let cut = 4; cut < value.length; cut += 1) {
        const stream = new OutputMaskStream!({ always: [value], triggers: [], candidateRuns: true, gated: () => [], placeholder: "[redacted]" });
        let out = stream.push(`%2${value.slice(0, cut)}`) + stream.flush();
        expect(out, `${value} cut ${cut}`).toBe("%2[redacted]");
        out += stream.push(`${value.slice(cut)} done\n`) + stream.flush();
        expect(out, `${value} cut ${cut} later`).toBe("%2[redacted] done\n");
      }
    }
  });

  it("genuine percent spellings still match in mixed case right after a '%' or '%2' too", () => {
    const value = "Ab1+Cd2/Ef3=Gh4+Ij5";
    const upper = encodeURIComponent(value);
    const mixed = upper.split("%").map((part, index) => (index === 0 ? part : (index % 2 === 0 ? part.slice(0, 1).toLowerCase() + part.slice(1, 2) : part.slice(0, 1) + part.slice(1, 2).toLowerCase()) + part.slice(2))).join("%");
    for (const spelling of [upper, mixed]) {
      for (const lead of ["", "%", "%2"]) {
        const full = `${lead}${spelling}\n`;
        for (let cut = 0; cut <= full.length; cut += 1) {
          const stream = new OutputMaskStream!({ always: spellings(value), triggers: [], candidateRuns: true, gated: () => [], placeholder: "[redacted]" });
          expect(stream.push(full.slice(0, cut)) + stream.push(full.slice(cut)) + stream.flush(), `${lead}${spelling} cut ${cut}`).toBe(`${lead}[redacted]\n`);
        }
      }
    }
  });

  it("failing closed, a run that goes on for 2 MB of later writes after the end is not written and the pending state stays bounded", () => {
    const stream = new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated: () => [], gatedFailClosed: () => true, placeholder: "[redacted]" });
    let out = stream.push("token: abcdef0123456789abcdef") + stream.flush();
    expect(out).toBe("token: [redacted]");
    let longestPending = 0;
    for (let index = 0; index < 400; index += 1) {
      out += stream.push("a1b2c3d4e5".repeat(500)) + stream.flush();
      const pending = (stream as unknown as { pending?: { text: string } }).pending;
      longestPending = Math.max(longestPending, pending?.text.length ?? 0);
    }
    out += stream.push(" end\n") + stream.flush();
    expect(out).toBe("token: [redacted] end\n");
    expect(longestPending).toBeLessThanOrEqual(2);
  });
});

// fw107b r21 (the r19 review, both lenses): bounded work and state with overlapping complete matches (SEC-03/OPS-01),
// always-on values longer than 8192 bytes held like any other (SEC-02/OPS-02), and JSON kept valid (SEC-05/OPS-06).
describe("r21: overlapping matches, long always-on values, JSON", () => {
  it("1 MiB of a credential's repeated character finishes quickly and never writes the credential", () => {
    expect(OutputMaskStream).toBeTypeOf("function");
    const started = performance.now();
    const stream = new OutputMaskStream!({ always: ["aaaaaaaa"], triggers: [], gated: () => [], placeholder: "[redacted]" });
    const out = stream.push("a".repeat(1 << 20)) + stream.push("done\n") + stream.flush();
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(out).not.toContain("aaaaaaaa");
    expect(out.endsWith("done\n")).toBe(true);
  });

  it("a chain of two overlapping credentials over 200 KB in 20 writes holds a bounded tail and writes neither", () => {
    const stream = new OutputMaskStream!({ always: ["aaaaaaaa", "aaaaaaaaa"], triggers: [], gated: () => [], placeholder: "[redacted]" });
    let out = "";
    let longestHeld = 0;
    for (let index = 0; index < 20; index += 1) {
      out += stream.push("a".repeat(10_000));
      longestHeld = Math.max(longestHeld, ((stream as unknown as { held: string }).held ?? "").length);
    }
    out += stream.flush();
    expect(out).not.toContain("aaaaaaaa");
    expect(longestHeld).toBeLessThanOrEqual(2 * 9 + 16);
  });

  it("an env value of 9000 bytes split in two writes (and at every 500th position) is masked", () => {
    const value = `a1${"b".repeat(8998)}`;
    for (let cut = 1; cut < value.length; cut += 500) {
      const stream = new OutputMaskStream!({ always: [value], triggers: [], candidateRuns: true, gated: () => [], placeholder: "[redacted]" });
      const out = stream.push(`x ${value.slice(0, cut)}`) + stream.push(`${value.slice(cut)}\n`) + stream.flush();
      expect(out, `cut ${cut}`).toBe("x [redacted]\n");
    }
  });

  it("JSON mode (contract r5): a bare-number collision is quoted, string content is replaced in place; a quote-holding value fails closed", () => {
    const line = '{"count":12345678,"list":[12345678],"s":"x12345678y"}\n';
    for (let cut = 0; cut <= line.length; cut += 1) {
      const stream = new OutputMaskStream!({ always: ["12345678"], triggers: [], gated: () => [], placeholder: "[redacted]", jsonMode: true });
      const out = stream.push(line.slice(0, cut)) + stream.push(line.slice(cut)) + stream.flush();
      expect(JSON.parse(out), `cut ${cut}`).toEqual({ count: "[redacted]", list: ["[redacted]"], s: "x[redacted]y" });
    }
    // A value holding a quote is outside the parse promise: masked, and in JSON mode the stream fails
    // closed (sticky "unparseable-json"), never written as malformed JSON that looks like success.
    const quoted = '{"a":"1234567"}\n';
    for (let cut = 0; cut <= quoted.length; cut += 1) {
      const stream = new OutputMaskStream!({ always: ['1234567"'], triggers: [], gated: () => [], placeholder: "[redacted]", jsonMode: true }) as Masker & { readonly failure?: string };
      const out = stream.push(quoted.slice(0, cut)) + stream.push(quoted.slice(cut)) + stream.flush();
      expect(out, `cut ${cut}`).not.toContain('1234567"');
      expect(stream.failure, `cut ${cut}`).toBe("unparseable-json");
    }
  });
});

// fw107b r21, found by the property test: a key's start right after a replaced spelling is not a word's last letters,
// so the end does not release it even when the replaced spelling ended in a letter or digit; and failing closed, what a
// flush leaves pending for a run is bounded.
describe("r21 property regressions", () => {
  it("a key's first byte right after another copy of a key, at the end, is [redacted]", () => {
    expect(OutputMaskStream).toBeTypeOf("function");
    const value = "G933SS+27f3D4DBa9B9B0DcbB45FD8B4CDF5FD2F";
    const stream = new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated: () => spellings(value), placeholder: "[redacted]" });
    const encoded = encodeURIComponent(value);
    const out = stream.push(`x ${encoded}${value.slice(0, 1)}`) + stream.flush();
    expect(out).toBe("x [redacted][redacted]");
  });

  it("failing closed, a run left at the end is pending as at most its last two characters", () => {
    const stream = new OutputMaskStream!({ always: [], triggers: [], candidateRuns: true, gated: () => [], gatedFailClosed: () => true, placeholder: "[redacted]" });
    expect(stream.push(`log ${"ab12".repeat(1000)}`) + stream.flush()).toBe("log [redacted]");
    expect(((stream as unknown as { pending?: { text: string } }).pending?.text ?? "").length).toBeLessThanOrEqual(2);
  });
});

// fw107b r21, found by the property test: a stream that ends inside an always-on value longer than 8192 bytes, then
// written to by another exit handler, never writes the value's later bytes (its segments continue the pending start).
describe("r21: the end inside a long value", () => {
  it("a 9000-byte value cut at the end, then written by later writes, never shows 8 of its bytes", () => {
    expect(OutputMaskStream).toBeTypeOf("function");
    const hex = Array.from({ length: 8998 }, (_, index) => "0123456789ABCDEF"[(index * 7 + 3) % 16]).join("");
    for (const value of [`A1${hex}`, `a1${"b".repeat(8998)}`]) {
      for (const cut of [1, 100, 4499, 4500, 4501, 5000, 8191, 8192, 8193, 8999]) {
        for (const parts of [1, 2]) {
          const stream = new OutputMaskStream!({ always: [value], triggers: [], candidateRuns: true, gated: () => [], placeholder: "[redacted]" });
          const middle = cut + Math.floor((value.length - cut) / 2);
          const late = parts === 1 ? [`${value.slice(cut)}\n`] : [value.slice(cut, middle), "", `${value.slice(middle)}\n`];
          let out = stream.push(`x ${value.slice(0, cut)}`) + stream.flush();
          let longestPending = 0;
          for (const write of late) {
            out += stream.push(write) + stream.flush();
            longestPending = Math.max(longestPending, ((stream as unknown as { pending?: { text: string } }).pending?.text ?? "").length);
          }
          const label = `${value.slice(0, 2)} cut ${cut} in ${parts}`;
          expect(out.replaceAll("[redacted]", ""), label).toBe("x \n");
          expect(out.startsWith("x [redacted]"), label).toBe(true);
          expect(longestPending, label).toBeLessThanOrEqual(8192);
        }
      }
    }
  });
});

// fw107b r21, the pre-commit review of the r21 masker (2 lenses): every occurrence found (overlaps merged), a placeholder
// at the end is a replaced boundary, a known match is not a run, JSON stays parseable, a percent spelling's case may
// differ only in its own escapes, work stays linear for one-byte writes, and the closed failures are observable.
describe("r21 review: overlaps, boundaries, JSON, escapes' case, work, closed failures", () => {
  type Failing = Masker & { readonly failure?: string };
  const make = (always: readonly string[], extra: Partial<Sources> = {}): Failing => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", ...extra }) as Failing;
  };
  const splits = (text: string): string[][] => Array.from({ length: text.length + 1 }, (_, cut) => [text.slice(0, cut), text.slice(cut)]);
  const run = (stream: Masker, writes: readonly string[], late: readonly string[] = []): string => {
    let out = "";
    for (const write of writes) out += stream.push(write);
    out += stream.flush();
    for (const write of late) out += stream.push(write) + stream.flush();
    return out;
  };

  it("R21-QUOTED-OVERLAP: overlapping copies of a value with a quote at each end never rebuild it", () => {
    const value = '"Abc1234"';
    const line = `${value}Abc1234"\n`;
    for (const writes of splits(line)) {
      const out = run(make([value]), writes);
      expect(out, JSON.stringify(writes)).not.toContain(value);
      expect(out, JSON.stringify(writes)).not.toContain("Abc1234");
    }
  });

  it("R21-FLUSH-BOUNDARY: a key's first byte right after a placeholder written at the end is [redacted]", () => {
    const first = make(["Babc1234567890XYZ"]);
    expect(run(first, ["abcBabc"], ["B"])).toBe("abc[redacted][redacted]");
    const second = make(["ABCDEFGH"]);
    expect(run(second, ["abcABCD"], ["A"])).toBe("abc[redacted][redacted]");
  });

  it("R21-KNOWN-MATCH-NOT-A-RUN: unrelated output after a self-overlapping value at the end is written (readable store)", () => {
    expect(run(make(["aaaaaaaa"]), ["aaaaaaaa"], ["done\n"])).toBe("[redacted]done\n");
    expect(run(make(["abcdabcd"]), ["abcdabcd"], ["done\n"])).toBe("[redacted]done\n");
  });

  it("R21-JSON (JSON mode, contract r5): number tokens and string content keep the line valid; quote-holding values fail closed", () => {
    const inDomain: readonly string[] = ['{"n":-12345678}\n', '{"n":123456789,"m":1e12345678,"f":1.12345678}\n', '{"s":"x:12345678}","n":[ 12345678 ]}\n', '{"n":   12345678 }\n'];
    for (const line of inDomain) {
      expect(() => JSON.parse(line)).not.toThrow();
      for (const writes of splits(line)) {
        const stream = make(["12345678"], { jsonMode: true });
        const out = run(stream, writes);
        expect(() => JSON.parse(out), `${JSON.stringify(writes)} -> ${out}`).not.toThrow();
        expect(out, JSON.stringify(writes)).not.toContain("12345678");
        expect(stream.failure).toBeUndefined();
      }
    }
    // Outside the parse promise (values holding a backslash or quotes): never leaked, in JSON mode a closed failure; as
    // free text, the bare placeholder.
    const outOfDomain: readonly (readonly [string, string])[] = [
      ["1234567\\\\\"", `${JSON.stringify({ a: "1234567\\" })}\n`],
      ['"tok1234567"', `${JSON.stringify({ a: "x", b: "y" }).replace('"x"', '"tok1234567"')}\n`]
    ];
    for (const [value, line] of outOfDomain) {
      for (const writes of splits(line)) {
        const json = make([value], { jsonMode: true });
        const out = run(json, writes);
        expect(out, JSON.stringify(writes)).not.toContain(value);
        expect(json.failure, JSON.stringify(writes)).toBe("unparseable-json");
        const text = run(make([value]), writes);
        expect(text, JSON.stringify(writes)).not.toContain(value);
      }
    }
  });

  it("R21-ESCAPE-CASE: only the hex of a percent spelling's own escapes may differ in case", () => {
    const value = "AbcDef12+XYZ";
    const always = spellings(value);
    expect(run(make(always), ["abcdef12%2BXYZ\n"])).toBe("abcdef12%2BXYZ\n");
    expect(run(make(always), ["ABCDEF12%2bXYZ\n"])).toBe("ABCDEF12%2bXYZ\n");
    for (const writes of splits("AbcDef12%2bXYZ\n")) expect(run(make(always), writes)).toBe("[redacted]\n");
  });

  it("R21-LINEAR: one-byte writes of a long value's long start stay fast", () => {
    const stream = make([`${"a".repeat(8000)}b`]) as Masker & { readonly failure?: string };
    const started = performance.now();
    let out = "";
    for (let index = 0; index < 100_000; index += 1) out += stream.push("a");
    out += stream.push("\n") + stream.flush();
    expect(performance.now() - started).toBeLessThan(5_000);
    // r32 round 6 (R32S6-SEC-LONG-START-*): the start at each cut is followed exactly, so the run is decided, fast, without
    // failing closed: never the value whole, and no start of 4+ bytes of it right before a placeholder.
    expect(out.endsWith("\n")).toBe(true);
    expect(/a{4}\[redacted/.test(out) || out.includes("a".repeat(8000) + "b")).toBe(false);
  });

  it("R21-MATCHES-MAX: at the bound the write is masked as usual; one more and it fails closed, observably, with nothing raw before", () => {
    const at = make(["aaaaaaaa"]);
    expect(at.push("x ") + at.push(`${"a".repeat(100_007)}\n`) + at.flush()).toBe("x [redacted]\n");
    expect(at.failure).toBeUndefined();
    const over = make(["aaaaaaaa"]);
    expect(over.push("x ") + over.push(`${"a".repeat(100_008)}\n`) + over.flush()).toBe("x [redacted]\n");
    expect(over.failure).toBe("too-many-matches");
  });

  it("R21-TOO-LARGE: spellings over the total bound withhold the output (one placeholder) and fail closed", () => {
    const stream = make(["b".repeat(2 * 1024 * 1024 + 1)]);
    expect(stream.failure).toBe("too-large");
    expect(stream.push("hello\n") + stream.push("world\n") + stream.flush()).toBe("[redacted]");
  });

  it("R21-SEGMENT-START: a later segment's start at the end gets no glued-word exemption", () => {
    let state = 7;
    const value = Array.from({ length: 9000 }, () => { state = (state * 1103515245 + 12345) % 2147483648; return "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[(state >>> 16) & 31]; }).join("");
    const second = value.slice(4500, 4503);
    expect(run(make([value]), [`xy${second}`])).toBe("xy[redacted]");
    expect(run(make([value]), [`xy${value.slice(0, 3)}`])).toBe(`xy${value.slice(0, 3)}`);
  });
});

// fw107b r21 (contract r2): the quotes around a placeholder are JSON structure; a quote-starting value's first byte
// right after a placeholder at the end is itself [redacted], never written as it is.
describe("r21: a quote-starting value at the end after a placeholder", () => {
  it("its first byte (a quote) right after a replaced copy is [redacted]", () => {
    expect(OutputMaskStream).toBeTypeOf("function");
    const value = '"Abc1234xyz"';
    const stream = new OutputMaskStream!({ always: [value], triggers: [], gated: () => [], placeholder: "[redacted]" });
    expect(stream.push(`x ${value}"`) + stream.flush()).toBe("x [redacted][redacted]");
    const json = new OutputMaskStream!({ always: [value], triggers: [], gated: () => [], placeholder: "[redacted]" });
    // Free text: the bare placeholder, no byte that is not in the text (contract r5).
    expect(json.push(`{"a":${value}`) + json.flush()).toBe('{"a":[redacted]');
    const late = new OutputMaskStream!({ always: [value], triggers: [], gated: () => [], placeholder: "[redacted]" });
    expect(late.push(`{"a":${value}`) + late.push("}\n") + late.flush()).toBe('{"a":[redacted]}\n');
  });
});

// fw107b r23 (the review of the r21 rework, operator lens): a percent copy that overlaps a replaced start across an end,
// number tokens longer than the hold, \u escapes, escapes split without any match, and linear work on long numeric and
// pending starts.
describe("r23 review: prime crossings, long numbers, escapes, linear late writes", () => {
  type Failing = Masker & { readonly failure?: string };
  const make = (always: readonly string[], jsonMode = false): Failing => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", jsonMode }) as Failing;
  };
  const splits = (text: string): string[][] => Array.from({ length: text.length + 1 }, (_, cut) => [text.slice(0, cut), text.slice(cut)]);

  it("R21-OPS-PERCENT-PRIME-CROSSING: an overlapping mixed-case percent copy after a replaced start never releases its start", () => {
    const stream = make(spellings("Ab12/Ab12/"));
    const out = stream.push("Ab12") + stream.flush() + stream.push("%2fAb12%2FAb12%2f!\n") + stream.flush();
    expect(out).not.toContain("Ab12");
    expect(out.endsWith("!\n")).toBe(true);
  });

  it("R21-OPS-NUMBER-TAIL-CUT: a number token longer than the hold, holding the value, stays one quoted placeholder", () => {
    for (const digits of [100, 9000]) {
      const line = `{"n":12345678${"9".repeat(digits)},"m":${"9".repeat(digits)}12345678}\n`;
      for (const writes of [[line], [line.slice(0, 13 + digits), line.slice(13 + digits)], [line.slice(0, 20), line.slice(20)]]) {
        const stream = make(["12345678"], true);
        const out = writes.map((write) => stream.push(write)).join("") + stream.flush();
        expect(out, `${digits} ${writes.length}`).not.toContain("12345678");
        expect(JSON.parse(out), `${digits} ${writes.length}`).toEqual({ n: "[redacted]", m: "[redacted]" });
      }
    }
  });

  it("R21-OPS-UNICODE-ESCAPE-JSON: a match starting inside a \\u escape's digits keeps the line valid at every split", () => {
    for (const line of ['{"s":"\\u12345678"}\n', `${JSON.stringify({ s: "\u0001" + "2345678 ok" })}\n`, '{"s":"x\\\\12345678"}\n']) {
      expect(() => JSON.parse(line)).not.toThrow();
      for (const writes of splits(line)) {
        const stream = make(["12345678"], true);
        const out = writes.map((write) => stream.push(write)).join("") + stream.flush();
        expect(out, JSON.stringify(writes)).not.toContain("12345678");
        expect(() => JSON.parse(out), `${JSON.stringify(writes)} -> ${out}`).not.toThrow();
      }
    }
  });

  it("R21-OPS-ORDINARY-ESCAPE-DOUBLE: JSON with no match is written byte for byte when a write ends after a backslash", () => {
    for (const line of ['{"s":"hello\\n"}\n', '{"s":"a\\"b\\\\c\\u0041"}\n']) {
      for (const writes of splits(line)) {
        const stream = make(["zzzzzzzz"]);
        expect(writes.map((write) => stream.push(write)).join("") + stream.flush()).toBe(line);
      }
    }
  });

  it("R21-OPS-NUMERIC-PREFIX-QUADRATIC: one-byte writes of a long numeric value's start stay fast", () => {
    const stream = make([`${"1".repeat(8000)}2`]) as Masker & { readonly failure?: string };
    const started = performance.now();
    let out = "";
    for (let index = 0; index < 100_000; index += 1) out += stream.push("1");
    out += stream.push("\n") + stream.flush();
    expect(performance.now() - started).toBeLessThan(5_000);
    // r32 round 6 (R32S6-SEC-LONG-START-*): the start at each cut is followed exactly, so the run is decided, fast, without
    // failing closed: never the value whole, and no start of 4+ bytes of it right before a placeholder.
    expect(out.endsWith("\n")).toBe(true);
    expect(/1{4}\[redacted/.test(out) || out.includes("1".repeat(8000) + "2")).toBe(false);
  });

  it("R21-OPS-PENDING-PREFIX-QUADRATIC: a long start continued one byte at a time after the end stays fast and unwritten", () => {
    const value = `${"a".repeat(8000)}b`;
    const stream = make([value]);
    const started = performance.now();
    let out = stream.push("x a") + stream.flush();
    for (let index = 1; index < 8000; index += 1) out += stream.push("a") + stream.flush();
    out += stream.push("b done\n") + stream.flush();
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(out).not.toContain("aaaa");
    expect(out.endsWith(" done\n")).toBe(true);
  });
});

// fw107b r23 (the review of the r21 rework, security lens).
describe("r23 review: repair bytes, shared prefixes, the occurrence guard, malformed escapes", () => {
  type Failing = Masker & { readonly failure?: string };
  const make = (always: readonly string[]): Failing => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]" }) as Failing;
  };
  const splits = (text: string): string[][] => Array.from({ length: text.length + 1 }, (_, cut) => [text.slice(0, cut), text.slice(cut)]);

  it("R21-JSON-REPAIR-RECONSTRUCTS: a quote the masker would write never forms another protected value with the text after it", () => {
    const first = '01234567"JUNK';
    const second = '"TAIL12345"';
    const line = `start "${first}TAIL12345"\n`;
    for (const writes of splits(line)) {
      const stream = make([first, second]);
      const out = writes.map((write) => stream.push(write)).join("") + stream.flush();
      expect(out, JSON.stringify(writes)).not.toContain(second);
      expect(out, JSON.stringify(writes)).not.toContain("01234567");
    }
  });

  it("R21-LATER-SEGMENT-SHARED-PREFIX: a later segment's start gets no end exemption when another value shares it", () => {
    const long = `${"A".repeat(4500)}BCD${"X".repeat(4497)}`;
    expect(make([long, "BCDEFGHI"]).push("xyBCD") + "").toBe("xy");
    const stream = make([long, "BCDEFGHI"]);
    expect(stream.push("xyBCD") + stream.flush()).toBe("xy[redacted]");
  });

  it("R21-MATCH-GUARD-COUNTS-REJECTED: a flood of literal-case near misses is written as it is; exact percent copies count once", () => {
    const value = "AbcDef12+XYZ";
    const near = "abcdef12%2BXYZ\n".repeat(100_001);
    const stream = make(spellings(value));
    expect(stream.push(near) + stream.flush()).toBe(near);
    expect(stream.failure).toBeUndefined();
    const exact = make(spellings(value));
    expect(exact.push(`${"AbcDef12%2BXYZ\n".repeat(100_000)}`) + exact.flush()).toBe("[redacted]\n".repeat(100_000));
    expect(exact.failure).toBeUndefined();
  });

  it("R21-INVALID-PERCENT: a malformed % sequence's letters keep their case; only valid escapes' hex may differ", () => {
    const value = "Ab1%qACdef";
    expect(make(spellings(value)).push("Ab1%qaCdef\n")).toBe("Ab1%qaCdef\n");
    expect(make(spellings(value)).push("Ab1%qACdef\n")).toBe("[redacted]\n");
  });
});

// No JSON repair bytes: JSON mode fails closed.
describe("r24 review: triggers, bounds, segments' escapes, admission, JSON mode", () => {
  type Failing = Masker & { readonly failure?: string; readonly held?: string };
  const make = (always: readonly string[], extra: Partial<Sources> = {}): Failing => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", ...extra }) as Failing;
  };

  it("R23-HEX-DEDUPE-DROPS-A-READ-TRIGGER: a typed segment seen in another case of its escapes still reads the store", () => {
    const stream = make(["Abcdefghijkl%abMN"], { triggers: ["Abcdefghijkl%ABMN"], candidateRuns: true, gated: () => ["Zyxwvutsrqponmlkjihgfedcba"] });
    const out = stream.push("Abcdefghijkl%abMN Zyxwvutsrqponmlkjihgfedcba\n") + stream.flush();
    expect(stream.hasTriggered).toBe(true);
    expect(out).toBe("[redacted] [redacted]\n");
  });

  it("R23-QUOTED-OVERLAP-HOLD-IS-UNBOUNDED: overlapping copies of a quote-bookended value keep the held text bounded", () => {
    const value = '"Abc1234"';
    const stream = make([value]);
    let out = stream.push(value);
    let longest = 0;
    for (let index = 0; index < 5; index += 1) {
      out += stream.push('Abc1234"'.repeat(2000));
      longest = Math.max(longest, stream.held?.length ?? 0);
    }
    out += stream.flush();
    expect(longest).toBeLessThanOrEqual(2 * 8192);
    expect(out).not.toContain("Abc1234");
  });

  it("R23-SEGMENTATION-LOSES-PERCENT-ESCAPE-CASE: an escape near a segment boundary of a long value matches in either case", () => {
    for (let offset = 4494; offset <= 4504; offset += 1) {
      const value = `${"Q".repeat(offset)}%AB${"W".repeat(9000 - offset - 3)}`;
      const stream = make(spellings(value));
      const out = stream.push(`${value.replace("%AB", "%ab")}\n`) + stream.flush();
      expect(out, `offset ${offset}`).not.toContain("QQQQQQQQ");
      expect(out, `offset ${offset}`).not.toContain("WWWWWWWW");
    }
  });

  it("R23-ESCAPE-FILLER: no filler is written; a match from inside a held \\u escape takes the escape", () => {
    const stream = make(["ABCDtail1234", "0000safeKey5678"], { jsonMode: true });
    const out = stream.push('{"s":"\\u') + stream.push('ABCDtail1234"}\n') + stream.flush();
    expect(out).not.toContain("0000");
    expect(out).not.toContain("ABCDtail1234");
    expect(JSON.parse(out)).toEqual({ s: "[redacted]" });
  });

  it("R23-EXACT-SHARED-SEGMENT: a later segment equal to another whole value gets no end exemption", () => {
    const stream = make([`${"A".repeat(4500)}${"B".repeat(4500)}`, "B".repeat(4500)]);
    expect(stream.push("xyBBB") + stream.flush()).toBe("xy[redacted]");
  });

  it("R23-PRIMED-FOLDED-NEAR-MISS: a literal-case near miss after a replaced start is written", () => {
    const stream = make(["Abcd%2BXYZ1234"]);
    const out = stream.push("Ab") + stream.flush() + stream.push("Cd%2BXYZ") + stream.flush();
    expect(out).toBe("[redacted]Cd%2BXYZ");
  });

  it("R23-OPS-ADMISSION-FAILURE-AFTER-MATCH-FAILURE: spellings too large after an earlier failure still withhold", () => {
    let version = 1;
    let saved: readonly string[] = [];
    const stream = make(["aaaaaaaa"], { gated: () => saved, gatedVersion: () => version });
    expect(stream.push(`${"a".repeat(100_008)}\n`)).toBe("[redacted]\n");
    expect(stream.failure).toBe("too-many-matches");
    saved = ["\\".repeat(3 * 1024 * 1024)];
    version = 2;
    const out = stream.push("aaaaaaaa\n") + stream.push("more aaaaaaaa\n") + stream.flush();
    expect(out).not.toContain("aaaaaaaa");
    expect(stream.failure).toBe("too-large");
  });

  it("R23-OPS-SYNTHESIZED-QUOTE: a quote that would start another value is not written; in JSON mode the stream fails closed", () => {
    const stream = make(["12345678", '","z":0}'], { jsonMode: true });
    const out = stream.push('{"n":12345678,"z":0}\n') + stream.flush();
    expect(out).not.toContain("12345678");
    expect(out).not.toContain('","z":0}');
    expect(stream.failure).toBe("unparseable-json");
  });

  it("R23-OPS-NUMBER-CONTINUATION-AT-FLUSH: a number token replaced at the end swallows its later digits", () => {
    const stream = make(["12345678"], { jsonMode: true });
    const out = stream.push('{"n":123456789') + stream.flush() + stream.push("0}\n") + stream.flush();
    expect(JSON.parse(out)).toEqual({ n: "[redacted]" });
  });

  it("R23-OPS-DUPLICATE-MATCH-CHECK-IS-QUADRATIC: many nested percent values over one-byte writes stay fast", () => {
    const values = Array.from({ length: 512 }, (_, index) => "%".repeat(16 + index));
    const stream = make(values);
    const started = performance.now();
    let out = "";
    for (let index = 0; index < 20_000; index += 1) out += stream.push("%");
    out += stream.push("\n") + stream.flush();
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(out).not.toContain("%".repeat(16));
  });

  it("R23-OPS-TOP-LEVEL-JSON-NUMBER and R23-WHITESPACE (outside the parse promise): masked; in JSON mode a closed failure", () => {
    const root = make(["12345678"], { jsonMode: true });
    expect(root.push("12345678\n") + root.flush()).not.toContain("12345678");
    expect(root.failure).toBe("unparseable-json");
    const spaced = make(['"Abc1234"'], { jsonMode: true });
    const out = spaced.push('{"a":"Abc1234" ') + spaced.push("}\n") + spaced.flush();
    expect(out).not.toContain("Abc1234");
    expect(spaced.failure).toBe("unparseable-json");
    const text = make(['"Abc1234"']);
    expect(text.push('{"a":"Abc1234" ') + text.push("}\n") + text.flush()).toBe("{\"a\":[redacted] }\n");
  });
});

// fw107b r24 (its pre-commit review, both lenses).
describe("r24 pre-commit review: quote checks, run hold, escapes at an end, fail-closed runs in JSON mode, near-miss work", () => {
  type Failing = Masker & { readonly failure?: string; readonly held?: string };
  const make = (always: readonly string[], extra: Partial<Sources> = {}): Failing => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", ...extra }) as Failing;
  };

  it("R24-PERCENT-QUOTE-SYNTHESIS: a quote that would start another value in another case of its escapes is not written", () => {
    for (const [second, line] of [['","z%AB":0}', '{"n":12345678,"z%ab":0}\n'], ['","k":"%2Bfoo999', '{"n":12345678,"k":"%2bfoo999"}\n']] as const) {
      const stream = make(["12345678", second], { jsonMode: true });
      const out = stream.push(line) + stream.flush();
      expect(out).not.toContain("12345678");
      expect(out.toLowerCase()).not.toContain(second.toLowerCase());
      expect(stream.failure).toBe("unparseable-json");
    }
  });

  it("R24-RUN-HOLD-CAP: failing closed, a run that outgrows the hold is replaced whole, its rest unwritten", () => {
    const key = "Abc1234567890XYZ";
    const stream = make([], { candidateRuns: true, gatedFailClosed: () => true });
    let out = stream.push(key + "q".repeat(8192 - key.length));
    for (let index = 0; index < 64; index += 1) out += stream.push("q");
    out += stream.push(" done\n") + stream.flush();
    expect(out).not.toContain("Abc1");
    expect(out.endsWith(" done\n")).toBe(true);
  });

  it("R24-RUN-HOLD-CAP: before the read, a run that outgrows the hold is read for, so a cold key is masked whole", () => {
    const key = `${"A".repeat(9000)}1`;
    const stream = make([], { candidateRuns: true, gated: () => [key] });
    const out = stream.push("A".repeat(8196)) + stream.push(`${"A".repeat(804)}1 done\n`) + stream.flush();
    expect(stream.hasTriggered).toBe(true);
    expect(out).not.toContain("AAAA");
  });

  it("R24-FLUSH-SPLITS-UNICODE-ESCAPE: an end after a whole \\u escape whose digits start a value keeps JSON valid", () => {
    const stream = make(["ABCDtail1234"], { jsonMode: true });
    const out = stream.push('{"s":"\\uABCD') + stream.flush() + stream.push('tail1234"}\n') + stream.flush();
    expect(out).not.toContain("ABCDtail1234");
    expect(JSON.parse(out)).toEqual({ s: "[redacted]" });
  });

  it("R24-REPLACEMENT-AFTER-FLUSHED-ESCAPE: a match right after a backslash already written fails closed in JSON mode", () => {
    const stream = make(["nAbcdef123"], { jsonMode: true });
    const out = stream.push('{"s":"\\') + stream.flush() + stream.push('nAbcdef123"}\n') + stream.flush();
    // The closed failure: what was written stays, then one placeholder; the document is incomplete (N3, exit 1).
    expect(out).not.toContain("nAbcdef123");
    expect(stream.failure).toBe("unparseable-json");
  });

  it("R24-CANDIDATE-FALLBACK-BYPASSES-JSON: failing closed in JSON mode, a run outside a string fails the stream closed", () => {
    const stream = make([], { candidateRuns: true, gatedFailClosed: () => true, jsonMode: true });
    const out = stream.push('{"n":1e1234567890123456}\n') + stream.push('{"later":1}\n') + stream.flush();
    expect(out).not.toContain("1e1234567890123456");
    expect(out).not.toContain("later");
    expect(stream.failure).toBe("unparseable-json");
    const inside = make([], { candidateRuns: true, gatedFailClosed: () => true, jsonMode: true });
    expect(JSON.parse(inside.push('{"s":"Abc1234567890XYZ"}\n') + inside.flush())).toEqual({ s: "[redacted]" });
  });

  it("R24-NEAR-MISS-WORK-BUDGET: 512 values sharing one folded form, against literal-case near misses, leave ordinary output as it is", () => {
    // Value i: ten letters, A where bit j of i is set, else a (bit 9 is never set), then %2BXYZ12345. The line has ten A's:
    // no value occurs, and every value differs from it in a literal letter, found within ten bytes.
    const values = Array.from({ length: 512 }, (_, index) => `${Array.from({ length: 10 }, (_, bit) => (((index >> bit) & 1) === 1 ? "A" : "a")).join("")}%2BXYZ12345`);
    const text = "AAAAAAAAAA%2BXYZ12345\n".repeat(200);
    const stream = make(values);
    expect(stream.push(text) + stream.flush()).toBe(text);
    expect(stream.failure).toBeUndefined();
  });

});

describe("r25 review: synthesized quotes, run tails, numeric continuations, the stream's work, object keys", () => {
  type Failing = Masker & { readonly failure?: string };
  const make = (always: readonly string[], extra: Partial<Sources> = {}): Failing => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", ...extra }) as Failing;
  };

  it("R24-HEAD-SYNTHESIZED-QUOTE-RELEASES-PROTECTED-PREFIX: with a quote-holding value protected, a number match fails closed, no quote written", () => {
    const second = 'n":"safeKey5678';
    const stream = make(["12345678", ...spellings(second)], { jsonMode: true });
    const out = stream.push(`${JSON.stringify({ n: 12345678, s: second })}\n`) + stream.flush();
    expect(out).not.toContain('n":"');
    expect(out).not.toContain("12345678");
    expect(out).not.toContain("safeKey5678");
    expect(stream.failure).toBe("unparseable-json");
    // With no quote in any protected spelling, the number is still replaced as a quoted value.
    const plain = make(["12345678"], { jsonMode: true });
    expect(JSON.parse(plain.push(`${JSON.stringify({ n: 12345678, s: "x" })}\n`) + plain.flush())).toEqual({ n: "[redacted]", s: "x" });
    expect(plain.failure).toBeUndefined();
  });

  it("fi-security (a): no quote is written before the read, with a store that cannot be read, or once a read brings a quote in", () => {
    // (TRIGGER holds 0123456789, so the number is one it does not hold.)
    const line = `${JSON.stringify({ n: 87654321 })}\n`;
    // Before the read: the saved keys are not known, so the set is not quote-free; no read is made for it.
    const cold = make(["87654321"], { jsonMode: true, triggers: [TRIGGER] });
    const coldOut = cold.push(line) + cold.flush();
    expect(cold.hasTriggered).toBe(false);
    expect(coldOut).not.toContain("87654321");
    expect(cold.failure).toBe("unparseable-json");
    // After the read of a quote-free store: quoted.
    const warm = make(["87654321"], { jsonMode: true, triggers: [TRIGGER], gated: () => spellings(KEY) });
    const warmOut = warm.push(`${JSON.stringify({ path: TRIGGER })}\n`) + warm.push(line) + warm.flush();
    expect(warm.hasTriggered).toBe(true);
    expect(warmOut.split("\n").filter(Boolean).map((part) => JSON.parse(part) as unknown)).toEqual([{ path: TRIGGER }, { n: "[redacted]" }]);
    // A read that brings a quote-holding saved key: fails closed.
    const quoting = make(["87654321"], { jsonMode: true, triggers: [TRIGGER], gated: () => spellings('ab"cdef0876543219') });
    quoting.push(`${JSON.stringify({ path: TRIGGER })}\n`);
    expect(quoting.push(line) + quoting.flush()).not.toContain("87654321");
    expect(quoting.failure).toBe("unparseable-json");
    // A store that cannot be read: fails closed.
    const unreadable = make(["87654321"], { jsonMode: true, triggers: [TRIGGER], gatedFailClosed: () => true });
    unreadable.push(`${JSON.stringify({ path: TRIGGER })}\n`);
    expect(unreadable.push(line) + unreadable.flush()).not.toContain("87654321");
    expect(unreadable.failure).toBe("unparseable-json");
    // A refresh (the store changed) that brings a quote in: quoted before it, closed after it.
    let version = 1;
    let saved: readonly string[] = spellings(KEY);
    const refreshing = make(["87654321"], { jsonMode: true, triggers: [TRIGGER], gated: () => saved, gatedVersion: () => version });
    let out = refreshing.push(`${JSON.stringify({ path: TRIGGER })}\n`) + refreshing.push(line);
    expect(out.split("\n").filter(Boolean).map((part) => JSON.parse(part) as unknown)).toEqual([{ path: TRIGGER }, { n: "[redacted]" }]);
    version = 2;
    saved = [...spellings(KEY), ...spellings('zz"quoted-key-0876543219')];
    out += refreshing.push(line) + refreshing.flush();
    expect(out).not.toContain("87654321");
    expect(refreshing.failure).toBe("unparseable-json");
  });

  it("R24-OPS-OVERFLOW-RUN-TAIL-DROPS-ESCAPE: the rest of an overflowing run goes on through an escaped quote; JSON stays valid", () => {
    const stream = make([], { candidateRuns: true, gatedFailClosed: () => true, jsonMode: true });
    const out = stream.push(`{"s":"A1${"q".repeat(8191)}`) + stream.push('\\"abc"}\n') + stream.flush();
    expect(JSON.parse(out)).toEqual({ s: "[redacted]" });
    expect(stream.failure).toBeUndefined();
    // A run that leaves its string (a quote between run characters) fails closed in JSON mode.
    const leaving = make([], { candidateRuns: true, gatedFailClosed: () => true, jsonMode: true });
    const left = leaving.push(`{"s":"A1${"q".repeat(8191)}`) + leaving.push('abc"def"}\n') + leaving.flush();
    expect(left).not.toContain("def");
    expect(leaving.failure).toBe("unparseable-json");
  });

  it("R24-OPS-RUN-TAIL-ARMED-BEFORE-REPLACEMENT: a run held back by the number hold keeps its placeholder", () => {
    const stream = make(["9".repeat(8192)], { candidateRuns: true, gatedFailClosed: () => true });
    const out = stream.push(`A1${"7".repeat(8191)}`) + stream.push(" done\n") + stream.flush();
    expect(out).toBe("[redacted] done\n");
  });

  it("R24-HEAD-NUMERIC-PENDING-CONTINUATION-FAILS-NORMAL-JSON: an end inside a protected number, continued later, stays valid", () => {
    const stream = make(["12345678"], { jsonMode: true });
    const out = stream.push('{"n":1234') + stream.flush() + stream.push("5678}\n") + stream.flush();
    expect(JSON.parse(out)).toEqual({ n: "[redacted]" });
    expect(stream.failure).toBeUndefined();
  });

  it("R24-OPS-SELF-OVERLAPPING-LATE-BYTES-REPRIME-WHOLE-PATTERN: replays are charged to the stream; past the allowance it fails closed", () => {
    const stream = make(["a".repeat(8192)]);
    let out = stream.push("a".repeat(8191)) + stream.flush();
    for (let index = 0; index < 4000; index += 1) out += stream.push("a") + stream.flush();
    expect(out).not.toContain("aaaa");
    expect(stream.failure).toBe("too-much-work");
  });

  it("R24-OPS-LATE-LITERAL-NEAR-MISS-STILL-HITS-WORK-GUARD: past the stream's allowance the write fails closed (declared regime), never raw", () => {
    const values = Array.from({ length: 512 }, (_, index) => `${"G".repeat(1000)}${Array.from({ length: 10 }, (_, bit) => (((index >> bit) & 1) === 1 ? "A" : "a")).join("")}%2BXYZ12345`);
    const stream = make(values);
    const out = stream.push(`${"G".repeat(1000)}AAAAAAAAAA%2BXYZ12345\n`.repeat(200)) + stream.push("later\n") + stream.flush();
    expect(out).toBe("[redacted]");
    expect(stream.failure).toBe("too-much-work");
    // Ordinary output, one byte at a time, stays within the allowance.
    const ordinary = make(spellings(KEY));
    const text = "ordinary output, nothing protected in it 0123456789\n".repeat(200);
    let written = "";
    for (const character of text) written += ordinary.push(character);
    expect(written + ordinary.flush()).toBe(text);
    expect(ordinary.failure).toBeUndefined();
  });

  it("fi-security (3): in JSON mode a match in an object's key fails closed; in a value it is masked in place", () => {
    const keyed = make(["metadata"], { jsonMode: true });
    const keyOut = keyed.push('{"metadata":{"a":1}}\n') + keyed.flush();
    expect(keyOut).not.toContain("metadata");
    expect(keyed.failure).toBe("unparseable-json");
    const pretty = make(["metadata"], { jsonMode: true });
    expect(pretty.push(`${JSON.stringify({ x: 1, metadata: 2 }, null, 2)}\n`) + pretty.flush()).not.toContain("metadata");
    expect(pretty.failure).toBe("unparseable-json");
    const valued = make(["metadata"], { jsonMode: true });
    expect(JSON.parse(valued.push('{"k":"metadata","l":["metadata"]}\n') + valued.flush())).toEqual({ k: "[redacted]", l: ["[redacted]"] });
    expect(valued.failure).toBeUndefined();
    // Where the place cannot be known (too deep, or a closing bracket out of place), it fails closed.
    const deep = make(["metadata"], { jsonMode: true });
    expect(deep.push(`${"[".repeat(513)}"metadata"${"]".repeat(513)}\n`) + deep.flush()).not.toContain("metadata");
    expect(deep.failure).toBe("unparseable-json");
    const stray = make(["metadata"], { jsonMode: true });
    expect(stray.push('}\n{"k":"metadata"}\n') + stray.flush()).not.toContain("metadata");
    expect(stray.failure).toBe("unparseable-json");
    // Free text has no JSON promise: masked in place.
    const free = make(["metadata"]);
    expect(free.push('{"metadata":1}\n') + free.flush()).toBe('{"[redacted]":1}\n');
  });

  it("R25-NUMERIC-REPLACEMENT-BYPASSES-UNKNOWN-JSON-POSITION: a number at an unknown position fails closed, also at an end", () => {
    const deep = make(["12345678"], { jsonMode: true });
    expect(deep.push(`${"[".repeat(513)}12345678${"]".repeat(513)}\n`) + deep.flush()).not.toContain("12345678");
    expect(deep.failure).toBe("unparseable-json");
    const stray = make(["12345678"], { jsonMode: true });
    expect(stray.push("]\n[12345678]\n") + stray.flush()).not.toContain("12345678");
    expect(stray.failure).toBe("unparseable-json");
    const ended = make(["12345678"], { jsonMode: true });
    const out = ended.push(`${"[".repeat(513)}1234`) + ended.flush() + ended.push(`5678${"]".repeat(513)}\n`) + ended.flush();
    expect(out).not.toContain("1234");
    expect(ended.failure).toBe("unparseable-json");
  });

  it("R25-OPS-NUMERIC-PENDING-RESCANS-UNCHARGED: a protected number continued a byte at a time after an end stays valid and linear", () => {
    const stream = make(["1".repeat(8192)], { jsonMode: true });
    let out = stream.push('{"n":1111') + stream.flush();
    for (let index = 4; index < 8192; index += 1) out += stream.push("1") + stream.flush();
    out += stream.push("}\n") + stream.flush();
    expect(JSON.parse(out)).toEqual({ n: "[redacted]" });
    expect(stream.failure).toBeUndefined();
  });

  it("R25-JSON-WORK-FAILURE-EMITS-A-SECOND-PLACEHOLDER-LATER: a JSON-mode closed failure writes one placeholder, then nothing", () => {
    const values = Array.from({ length: 512 }, (_, index) => `${"G".repeat(1000)}${Array.from({ length: 10 }, (_, bit) => (((index >> bit) & 1) === 1 ? "A" : "a")).join("")}%2BXYZ12345`);
    const stream = make(values, { jsonMode: true });
    const out = stream.push(`{"s":"${"G".repeat(1000)}AAAAAAAAAA%2BXYZ12345"}\n`.repeat(200)) + stream.push('{"later":1}\n') + stream.flush();
    expect(out).toBe("[redacted]");
    expect(stream.failure).toBe("too-much-work");
  });

  it("the work meter leaves ordinary one-byte output alone: a progress bar of key characters held as a run before the read", () => {
    const stream = make([], { candidateRuns: true, triggers: [TRIGGER], gated: () => spellings(KEY) });
    let out = stream.push("[");
    for (let index = 0; index < 9000; index += 1) out += stream.push("=");
    out += stream.push("] done\n") + stream.flush();
    expect(out).toBe(`[${"=".repeat(9000)}] done\n`);
    expect(stream.failure).toBeUndefined();
  });

  it("R25-HEAD-RUNWHOLE-READS-CLEARED-PENDING: failing closed, a flushed known prefix then unrelated text: the text is written, no throw", () => {
    const stream = make(["abcdefgh"], { gatedFailClosed: () => true });
    const out = stream.push("abcd") + stream.flush() + stream.push("! ordinary\n") + stream.flush();
    expect(out).toBe("[redacted]! ordinary\n");
    expect(stream.failure).toBeUndefined();
    const run = make(["Abcd1234EFGH5678"], { candidateRuns: true, gatedFailClosed: () => true });
    const continued = run.push("Abcd") + run.flush() + run.push("1234EFGH5678 done\n") + run.flush();
    expect(continued).toBe("[redacted] done\n");
    expect(run.failure).toBeUndefined();
  });

  it("R26-KNOWN-MATCH-SPLITS-UNREADABLE-CANDIDATE: failing closed, a known value inside a candidate run takes the whole run", () => {
    const inside = make(["abcdefgh"], { candidateRuns: true, gatedFailClosed: () => true });
    const out = inside.push("ORCHIDAAabcdefgh1\n") + inside.flush();
    expect(out).toBe("[redacted]\n");
    const command = make(["efghijkl"], { candidateRuns: true, gatedFailClosed: () => true });
    const printed = command.push("Unknown command: R7vK2nQ9efghijklT4mX8pL\n") + command.flush();
    expect(printed).toBe("Unknown command: [redacted]\n");
    // At the end, a known start inside a candidate run does not leave the run's head written.
    const ended = make(["efghijklmnop"], { candidateRuns: true, gatedFailClosed: () => true });
    const tail = ended.push("key R7vK2nQ9ABefgh") + ended.flush();
    expect(tail).not.toContain("R7vK");
    expect(tail).toBe("key [redacted]");
  });

  it("R26-HEAD-HELD-PREFIX-CUT-SPLITS-UNREADABLE-CANDIDATE: a held known start never lets a candidate run's head out", () => {
    const whole = make(["abcdefgh1!XYZ"], { candidateRuns: true, gatedFailClosed: () => true });
    const out = whole.push("ORCHIDAAabcdefgh1!") + whole.flush();
    expect(out).not.toContain("ORCH");
    expect(out).toBe("[redacted]");
    const split = make(["abcdefgh1!XYZ"], { candidateRuns: true, gatedFailClosed: () => true });
    const later = split.push("ORCHIDAAabcd") + split.push("efgh1!") + split.push(" next\n") + split.flush();
    expect(later).not.toContain("ORCH");
    expect(later.endsWith(" next\n")).toBe(true);
  });

  it("R26-OPS-JSON-FAILURE-BYPASSES-EXCEEDED-WORK-METER: a write past the allowance fails as too-much-work even when it also fails JSON", () => {
    const stream = make(["metadata"], { jsonMode: true });
    const line = `${'{"s":"ordinary"}\n'.repeat(40)}{"metadata":0}\n`;
    // Bring the stream's meter just under its allowance for this write (private state, set directly for the test).
    const meter = stream as unknown as { work: number; pushed: number };
    meter.work = 256 * (meter.pushed + line.length) + (1 << 22) - 2 * line.length;
    const out = stream.push(line) + stream.push('{"later":1}\n') + stream.flush();
    expect(out).toBe("[redacted]");
    expect(stream.failure).toBe("too-much-work");
  });

  it("R28-HEAD-KNOWN-CROSSING-MOVES-CUT-BACK-INTO-UNREADABLE-CANDIDATE: candidate runs and known ranges are planned together", () => {
    const two = make(["abcdefgh1!XYZ", "XYZmore!!"], { candidateRuns: true, gatedFailClosed: () => true });
    expect(two.push("ORCHIDAAabcdefgh1!XYZ") + two.flush()).not.toContain("ORCH");
    const chained = make(["abcdefgh1!QRSTUVAA", "abcdefgh2!XYZ"], { candidateRuns: true, gatedFailClosed: () => true });
    let out = chained.push("ORCHIDAAabcdefgh1!QRSTUVAAabcdefgh2!");
    expect(out).not.toContain("ORCH");
    out += chained.flush();
    expect(out).not.toContain("ORCH");
  });

  it("R28-HEAD-CANDIDATE-CUT-REPAIR-RETAINS-UNBOUNDED-HELD-TEXT: a long ended candidate before a held known start is written replaced, held text stays bounded", () => {
    for (const [known, text] of [["abcdefgh1!XYZ", `A1${"q".repeat(100_000)}abcdefgh1!`], ["B!XYZabc", `A1${"B".repeat(20_000)}!`]] as const) {
      const stream = make([known], { candidateRuns: true, gatedFailClosed: () => true });
      const out = stream.push(text);
      expect((stream as unknown as { held: string }).held.length).toBeLessThanOrEqual(2 * 8192);
      expect(out).not.toContain("A1qq");
      expect(out).not.toContain("A1BB");
      expect(out + stream.flush()).not.toContain("A1");
    }
  });
});


// A source-side
// redactor that replaced part of a protected value leaves that value's start glued to its marker. A start of 4 or more
// bytes of a protected spelling right before a marker head ([redacted, <redacted, [secret, ***, two bullets; ASCII case
// ignored) is replaced; a head cut by the end of the text is held with that start. And the flush cut is stable: no
// widening reopens a protected range.
describe("r30: a protected start glued to a redaction marker, and a stable flush cut", () => {
  const VALUE = "ORCHIDAA/sk-abcdefghijklmnopqrstuv";
  const BULLETS = "â\u0080¢".repeat(4); // four U+2022, as the masker reads output bytes
  const markers = ["[redacted]", "[REDACTED]", "[redacted:sha256:0123456789ab]", "[REDACTED:SENSITIVE_ENV]", "[REDACTED_TOKEN]", "[REDACTED:email]", "[redacted private key]", "[redacted-key]", "<redacted>", "<REDACTED>", "[secret]", "***", BULLETS];
  const make = (always: readonly string[] = spellings(VALUE), extra: Partial<Sources> = {}): Masker => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", ...extra });
  };
  const all = (stream: Masker, pieces: readonly (string | null)[]): string => {
    let out = "";
    for (const piece of pieces) out += piece === null ? stream.flush() : stream.push(piece);
    return out + stream.flush();
  };

  for (const marker of markers) {
    it(`a start before ${JSON.stringify(marker)} is replaced; the marker stays`, () => {
      const out = all(make(), [`x ORCHIDAA/${marker} y\n`]);
      expect(out).not.toContain("ORCH");
      expect(out).toContain(marker);
      expect(out).toBe(`x [redacted]${marker} y\n`);
    });
  }

  it("the percent spelling's start (upper- and lower-case hex) before a marker is replaced", () => {
    for (const start of ["ORCHIDAA%2F", "ORCHIDAA%2f", "ORCHIDAA%2Fsk-ab"]) {
      const out = all(make(), [`x ${start}[redacted] y\n`]);
      expect(out, start).not.toContain("ORCH");
    }
  });

  it("start and marker split across two and three writes, at every position (bullets split inside their bytes too)", () => {
    for (const marker of ["[redacted]", "<REDACTED>", "[secret]", "***", BULLETS]) {
      const text = `x ORCHIDAA/${marker} y\n`;
      for (let i = 0; i <= text.length; i += 1) {
        const two = all(make(), [text.slice(0, i), text.slice(i)]);
        expect(two, `${marker} at ${i}`).not.toContain("ORCH");
        expect(two, `${marker} at ${i}`).toBe(`x [redacted]${marker} y\n`);
        for (let j = i; j <= text.length; j += 1) {
          expect(all(make(), [text.slice(0, i), text.slice(i, j), text.slice(j)]), `${marker} at ${i},${j}`).not.toContain("ORCH");
        }
      }
    }
  });

  it("a marker cut by the end of the stream: the start is still replaced", () => {
    for (const tail of ["[", "[red", "[redacted", "<red", "*", "**", "[sec", "â\u0080"]) {
      const out = all(make(), [`x ORCHIDAA/${tail}`]);
      expect(out, tail).not.toContain("ORCH");
      expect(out.endsWith(tail), tail).toBe(true);
    }
  });

  it("a marker cut by the end of a write, completed by the next: held, then replaced", () => {
    const stream = make();
    const first = stream.push("x ORCHIDAA/[reda");
    expect(first).not.toContain("ORCH");
    const out = first + stream.push("cted] y\n") + stream.flush();
    expect(out).toBe("x [redacted][redacted] y\n");
  });

  it("repeated and adjacent markers, and more than one glued start in one write", () => {
    const out = all(make(), ["x ORCHIDAA/[redacted][redacted] ORCHIDAA/sk-[secret] ORCHIDAA/sk-abc*** y\n"]);
    expect(out).not.toContain("ORCH");
    expect(out).toBe("x [redacted][redacted][redacted] [redacted][secret] [redacted]*** y\n");
  });

  it("no new exemption below 4 bytes, and no change where no protected start is glued", () => {
    expect(all(make(["ORC/sk-abcdefghijklmnopqrstuv"]), ["x ORC[redacted] y\n"])).toBe("x ORC[redacted] y\n");
    expect(all(make(), ["x ORCHID-not [redacted] y\n"])).toBe("x ORCHID-not [redacted] y\n");
    expect(all(make(), ["x ORCHIDAA/ [redacted] y\n"])).toBe("x ORCHIDAA/ [redacted] y\n");
    expect(all(make(), ["plain [redacted] and *** and <redacted>\n"])).toBe("plain [redacted] and *** and <redacted>\n");
  });

  it("JSON mode: a glued start inside a string is replaced and the document still parses", () => {
    const out = all(make(spellings(VALUE), { jsonMode: true }), ['{"s":"ORCHIDAA/[redacted]","n":1}\n']);
    expect(out).not.toContain("ORCH");
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("R29-HEAD-FLUSH-WIDENING (escape): the escape move at flush never reopens a known occurrence", () => {
    const stream = make(["ORCHIDAA\\", "u1234XYZ"], { jsonMode: true });
    const out = all(stream, ['{"s":"ORCHIDAA\\u1234', null, '"}\n', null]);
    expect(out).not.toContain("ORCH");
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("R29-HEAD-FLUSH-WIDENING (number, unreadable store): the number widening at flush never reopens a candidate run", () => {
    for (const pieces of [["ORCHIDAA12345678.1234", null], ["ORCHIDAA1234", "5678.1234", null], ["ORCHIDAA12345678.", "1234"]] as const) {
      const out = all(make(["1234XYZW", "99999999"], { candidateRuns: true, gatedFailClosed: () => true }), pieces);
      expect(out, pieces.join("|")).not.toContain("ORCH");
      expect(out, pieces.join("|")).not.toContain("12345678");
    }
  });
});

// A value cut short and followed by an ellipsis leaves no start.
describe("r32: truncation suffixes, overlapping marker heads, trigger prefixes, bounded marker work", () => {
  const VALUE = "ORCHIDAA/sk-abcdefghijklmnopqrstuv";
  const make = (always: readonly string[] = spellings(VALUE), extra: Partial<Sources> = {}): Masker => {
    expect(OutputMaskStream).toBeTypeOf("function");
    return new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", ...extra });
  };
  const all = (stream: Masker, pieces: readonly (string | null)[]): string => {
    let out = "";
    for (const piece of pieces) out += piece === null ? stream.flush() : stream.push(piece);
    return out + stream.flush();
  };
  const ELLIPSIS = "â\u0080¦"; // U+2026 as its UTF-8 bytes

  it("R31-SEC-CLI-OWNED-TRUNCATION: a value cut short and followed by ... or … leaves no start (the os inlineText case)", () => {
    const credential = `ORCHIDAA${"z".repeat(172)}`;
    for (const suffix of ["...", ELLIPSIS, "... (+23 more characters)", "...[truncated 20 chars]"]) {
      const out = all(make([credential]), [`id ${credential.slice(0, 157)}${suffix} total 1\n`]);
      expect(out, suffix).not.toContain("ORCH");
      expect(out, suffix).toBe(`id [redacted]${suffix} total 1\n`);
    }
  });

  it("a registered value's common start is masked before an ellipsis; the same text with no such registered value is not", () => {
    expect(all(make(["sk-proj-Q7vK2nX9mL4pR8tW"]), ["export OPENAI_API_KEY=sk-proj-...\n"])).toBe("export OPENAI_API_KEY=[redacted]...\n");
    expect(all(make(), ["export OPENAI_API_KEY=sk-proj-...\n"])).toBe("export OPENAI_API_KEY=sk-proj-...\n");
    expect(all(make(), ["Loading... 1.5 ../x ok…\n"])).toBe("Loading... 1.5 ../x ok…\n");
  });

  it("every split of a start and either ellipsis, partial at a write end and at the stream end, raw and percent spellings", () => {
    const text = `x ORCHIDAA/sk-ab${ELLIPSIS} y ORCHIDAA%2fsk... z\n`;
    for (let i = 0; i <= text.length; i += 1) {
      for (let j = i; j <= text.length; j += 1) {
        const out = all(make(), [text.slice(0, i), text.slice(i, j), text.slice(j)]);
        expect(out, `at ${i},${j}`).not.toContain("ORCH");
      }
    }
    for (const tail of ["..", ".", "â\u0080", "â"]) expect(all(make(), [`x ORCHIDAA/sk-ab${tail}`]), tail).toBe(`x [redacted]${tail}`);
  });

  it("JSON mode: a start before an ellipsis inside a string is replaced and the document parses", () => {
    const out = all(make(spellings(VALUE), { jsonMode: true }), ['{"s":"ORCHIDAA/sk-ab...","n":1.5}\n']);
    expect(out).toBe('{"s":"[redacted]...","n":1.5}\n');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("R31-OPS-OVERLAPPING-PARTIAL-MARKERS: a value holding marker bytes, split inside them, loses no earlier head", () => {
    for (const [value, text] of [["ORCHIDAA***TAILVALUE", "ORCHIDAA*** ordinary\n"], [`ORCHIDAA${"â\u0080¢".repeat(2)}TAILVALUE`, `ORCHIDAA${"â\u0080¢".repeat(2)} ordinary\n`], ["ORCHIDAA...TAILVALUE1", "ORCHIDAA... ordinary\n"]] as const) {
      for (let i = 0; i <= text.length; i += 1) {
        for (const pieces of [[text.slice(0, i), text.slice(i)], [text.slice(0, i), "", text.slice(i)], [text.slice(0, i), text.slice(i), null]] as const) {
          expect(all(make([value]), pieces), `${value} at ${i}`).not.toContain("ORCH");
        }
      }
    }
  });

  it("R31-*-ARGV-TRIGGER: with no protected value, text sharing a start with a command-line segment is unchanged", () => {
    const stream = (jsonMode = false): Masker => make([], { triggers: ["documentation-example"], candidateRuns: true, jsonMode });
    expect(all(stream(), ["documentation***\n"])).toBe("documentation***\n");
    expect(all(stream(), ["documen", "tation**", "* and **bold** and docum...\n"])).toBe("documentation*** and **bold** and docum...\n");
    expect(all(stream(true), ['{"documentation***":1}\n'])).toBe('{"documentation***":1}\n');
  });

  it("R31-*-MARKER-RANGE-MERGING: 60000 glued markers in one write are masked without failing", () => {
    const out = all(make(), [`${"ORCHIDAA/[redacted] ".repeat(60_000)}\n`]);
    expect(out).not.toContain("ORCH");
    expect(out.startsWith("[redacted][redacted] [redacted][redacted] ")).toBe(true);
  });

  it("R31-OPS-PERCENT-MARKER-PREFIX-PROBES: many long percent patterns probed at every marker are charged: too-much-work", () => {
    const patterns = Array.from({ length: 500 }, (_, index) => `%2B${"A".repeat(1017)}F${String(index).padStart(3, "0")}Z`);
    const stream = make(patterns) as Masker & { readonly failure?: string };
    const out = all(stream, [`${`%2b${"A".repeat(1017)}f[redacted] `.repeat(200)}\n`]);
    expect(stream.failure).toBe("too-much-work");
    expect(out).toBe("[redacted]");
  });
});

// fw107b r32 pre-commit review (R32-*-SHORT-PERCENT-PATTERN-VISITS, R32-OPS-COMPLETE-MATCH-BEFORE-MARKER-IS-COUNTED-TWICE).
describe("r32 pre-commit: every percent pattern visit is charged; a whole match before a marker counts once", () => {
  it("many short percent patterns visited at every marker end in too-much-work", () => {
    expect(OutputMaskStream).toBeTypeOf("function");
    const patterns = ["%2BAAAAFZ", ...Array.from({ length: 50_000 }, (_, index) => `%2B${String(index).padStart(5, "0")}`)];
    const stream = new OutputMaskStream!({ always: patterns, triggers: [], gated: () => [], placeholder: "[redacted]" }) as Masker & { readonly failure?: string };
    stream.push(`${"%2bAAAAf[redacted] ".repeat(10_000)}`);
    stream.flush();
    expect(stream.failure).toBe("too-much-work");
  });

  it("50001 whole values each followed by a marker are 50001 occurrences, under the bound", () => {
    const stream = new OutputMaskStream!({ always: ["ORCHIDAA"], triggers: [], gated: () => [], placeholder: "[redacted]" }) as Masker & { readonly failure?: string };
    const out = stream.push("ORCHIDAA[redacted] ".repeat(50_001)) + stream.flush();
    expect(stream.failure).toBeUndefined();
    expect(out).toBe("[redacted][redacted] ".repeat(50_001));
  });
});

describe("r32 pre-commit 2: the end-of-text percent check charges every pattern visit (R32S2-*-TERMINAL-PERCENT-PROBES)", () => {
  it("many short percent patterns probed at each flush end in too-much-work", () => {
    const patterns = ["%2BAAAAFZ", ...Array.from({ length: 50_000 }, (_, index) => `%2B${String(index).padStart(5, "0")}`)];
    const stream = new OutputMaskStream!({ always: patterns, triggers: [], gated: () => [], placeholder: "[redacted]" }) as Masker & { readonly failure?: string };
    for (let round = 0; round < 2_000 && stream.failure === undefined; round += 1) {
      stream.push("%2bAAAAf");
      stream.flush();
    }
    expect(stream.failure).toBe("too-much-work");
  });
});

describe("r32 pre-commit 3: the placeholder cannot complete a spelling; pending candidates are charged", () => {
  const make = (always: readonly string[], jsonMode = false): Masker & { readonly failure?: string } =>
    new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", jsonMode }) as Masker & { readonly failure?: string };

  it("R32S3-SEC-REPLACEMENT-PLACEHOLDER-SYNTHESIZES: a spelling the placeholder could complete fails the stream closed (N5)", () => {
    for (const value of ["ORCHIDAA[redacted]", "ORCHIDAA[reda", "dacted]ORCHIDAA", "x[redacted]y", "trailing["]) {
      const stream = make([value, "ZZZZZZZZ"], true);
      const out = stream.push('{"s":"ORCHIDAAZZZZZZZZ"}\n') + stream.flush();
      expect(stream.failure, value).toBe("masking-error");
      expect(out, value).not.toContain("ORCHIDAA");
    }
    // A registered start copied right before the placeholder goes with it (round 4: the placeholder is a marker head).
    const ordinary = make(["ORCHIDAAplain", "ZZZZZZZZ"], true);
    expect(ordinary.push('{"s":"ORCHIDAAZZZZZZZZ"}\n') + ordinary.flush()).toBe('{"s":"[redacted]"}\n');
    expect(ordinary.failure).toBeUndefined();
    const unrelated = make(["QQQQplain", "ZZZZZZZZ"], true);
    expect(unrelated.push('{"s":"ORCHIDAAZZZZZZZZ"}\n') + unrelated.flush()).toBe('{"s":"ORCHIDAA[redacted]"}\n');
  });

  it("R32S3-*-PENDING-CANDIDATE-SHORT-PATTERN-VISITS: repeated pending starts against many short patterns end in too-much-work", () => {
    const stream = make(["ORCHIDAAZ", ...Array.from({ length: 50_000 }, (_, index) => `zz${String(index).padStart(6, "0")}`)]);
    for (let round = 0; round < 2_000 && stream.failure === undefined; round += 1) {
      stream.push("ORCHIDAA");
      stream.flush();
      stream.push("!");
    }
    expect(stream.failure).toBe("too-much-work");
  });
});

describe("r32 pre-commit 4: the placeholder as a marker head; values inside the placeholder; folded duplicates", () => {
  const make = (always: readonly string[], jsonMode = false): Masker & { readonly failure?: string } =>
    new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", jsonMode }) as Masker & { readonly failure?: string };

  it("R32S4-SEC-PLACEHOLDER-CONTAINING-A-PROTECTED-VALUE: a value the placeholder holds ('redacted') fails the stream closed", () => {
    for (const value of ["redacted", "[redact", "acted]"]) {
      const stream = make([value], true);
      const out = stream.push(`{"s":"${value}"}\n`) + stream.flush();
      expect(stream.failure, value).toBe("masking-error");
      // Nothing of the input is written: only the fixed placeholder, the same whatever the value.
      expect(out, value).toBe("[redacted]");
    }
  });

  it("R32S4-SEC-INSERTED-MARKER: a registered start copied before a replacement is replaced, at every split and at a flushed tail", () => {
    const text = '{"s":"ORCHIDAAZZZZZZZZ"}\n';
    for (let i = 0; i <= text.length; i += 1) {
      const stream = make(["ORCHIDAAplain", "ZZZZZZZZ"], true);
      const out = stream.push(text.slice(0, i)) + stream.push(text.slice(i)) + stream.flush();
      expect(out, String(i)).not.toContain("ORCH");
    }
    const tail = make(["ORCHIDAAplain", "ZZZZZZZZ"]);
    expect(tail.push("x ORCHIDAAZZZZ") + tail.flush()).not.toContain("ORCH");
  });

  it("R32S4-OPS-FOLDED-DUPLICATE: many folded percent originals at one state, each matched exactly, stay bounded", () => {
    const originals = Array.from({ length: 4096 }, (_, index) => `%2B${[...index.toString(2).padStart(12, "0")].map((bit) => (bit === "1" ? "A" : "a")).join("")}`);
    const stream = make(originals);
    const out = stream.push(`${`%2B${"a".repeat(12)} `.repeat(2_000)}`) + stream.flush();
    expect(stream.failure === undefined || stream.failure === "too-much-work").toBe(true);
    expect(out).not.toContain(`%2B${"a".repeat(12)}`);
  });
});


// Each family the generative differential fuzz found, as a
// fixed regression. The fuzz itself: streaming output never less strict than a non-streaming reference masker.
describe("r32 differential fuzz families (RL 1813)", () => {
  const run = (always: readonly string[], pieces: readonly (string | null)[], jsonMode = false): string => {
    const stream = new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]", jsonMode });
    let out = "";
    for (const piece of pieces) out += piece === null ? stream.flush() : stream.push(piece);
    return out + stream.flush();
  };

  it("a value split across a true end after its own start: the start and the short exempt start both go", () => {
    expect(run(["UVSPSPRTP"], [" UVSPSPRUVS", null, "PSPRTP(("])).not.toContain("UVSP");
  });

  it("a protected start crossing a write boundary into held text that becomes a placeholder is held whole", () => {
    expect(run(["2JJJJA11DE", "2JJJJA11DELONNO", "JJJA11DXYZW"], [" 2JJJJJ", "JJA11DXYZW end\n"])).not.toContain("2JJJ");
  });

  it("a nested value continued after a true end: its continuation (another value's start) is not written", () => {
    const out = run(["DCJCBBHAKJ", "DCJCBBHAKJMLMNP", "JCBBHAKXYZW"], [" D", "CJ", "CBBHAKJMLMN", "D", null, "CJCB", "B", "HAKJ,) :y"]);
    expect(out).not.toContain("JCBB");
    expect(out).not.toContain("DCJC");
  });

  it("folded percent originals: a registered start before another folded value's occurrence goes with it", () => {
    const values = ["FEFEfe/KJKG", "fEFEFe/GGHK", "feFefE/JGJJ", "fEFefe/HGKH", "fefEFE/JHJG", "FeFefe/JHJH"];
    const spellings = values.flatMap((value) => [value, encodeURIComponent(value), encodeURIComponent(value).replace(/%2F/g, "%2f")]);
    expect(run(spellings, [" fEFefef", "EFEFe/GGHK,;vfefEFE/JHJ", "G"])).not.toContain("fEFe");
  });
});

describe("r32 pre-commit 5: the hold bound never releases a start a later placeholder could follow; bounded widening", () => {
  const make = (always: readonly string[]): Masker & { readonly failure?: string } =>
    new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]" }) as Masker & { readonly failure?: string };

  it("R32S5-*-HOLD-LIMIT: a long chain of repeated starts before a replaced value is never written in part", () => {
    const stream = make(["ORCHIDAAplain", "ZZZZZZZZ"]);
    const out = stream.push(`${"ORCHIDAA".repeat(1100)}ZZZZZZZZ`) + stream.push("\n") + stream.flush();
    expect(out).not.toContain("ORCHIDAA");
  });

  it("R32S5-OPS-HOLD-LIMIT: a short start crossing into a held region longer than the walk is not released", () => {
    const stream = make(["2JJJJplain", `JJZZZZZZZZ${"q".repeat(3000)}END`, "ZZZZZZZZ"]);
    const out = stream.push(`2JJJJZZZZZZZZ${"q".repeat(2500)}`) + stream.push("!\n") + stream.flush();
    expect(out).not.toContain("2JJJ");
  });

  it("R32S5-OPS-EMIT-WIDENING: widening over a flood of starts stops at the allowance", () => {
    const stream = make(["ABCDplain", "ZZZZZZZZ", `${"q".repeat(8191)}X`]);
    const started = performance.now();
    const out = stream.push(`${"ABCD".repeat(100_000)}ZZZZZZZZ\n`) + stream.flush();
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(out).not.toContain("ABCDABCD");
  });
});

// fw107b r32 pre-commit 6 (R32S6-SEC-LONG-START-ESCAPES-BOTH-BOUNDED-RELEASE-CHECKS): a protected start longer than the
// old fixed windows (64 / 2048 bytes) ending at the cut is never released before a later placeholder: the start before
// the cut is followed back up to one spelling's length. Lengths around 64, 2048 and 8192.
describe("r32 round 6: a long protected start ending at the cut is not released", () => {
  const masker = (always: readonly string[]): Masker & { readonly failure?: string } => new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]" }) as Masker & { readonly failure?: string };
  for (const startLength of [63, 64, 65, 2047, 2048, 2049, 3000, 8000]) {
    for (const heldLength of [100, 2047, 2049, 2500, 6000]) {
      it(`start ${startLength}, held ${heldLength}: no byte of the start is written before the placeholder`, () => {
        const start = "ORCHIDAA" + "A".repeat(startLength - 8);
        const mask = masker([start + "JJplain", "JJ" + "q".repeat(heldLength + 500) + "END"]);
        const out = mask.push(start + "JJ" + "q".repeat(heldLength)) + mask.flush();
        if (mask.failure === undefined) {
          expect(out).not.toContain("ORCH");
          expect(/A{4}\[redacted/.test(out)).toBe(false);
        } else expect(out).not.toContain("ORCHIDAA");
      });
    }
  }
  it("the sec-lens reproduction exactly: L + JJ + 2500 q, then flush", () => {
    const L = "ORCHIDAA" + "A".repeat(2992);
    const mask = masker([L + "JJplain", "JJ" + "q".repeat(3000) + "END"]);
    const out = mask.push(L + "JJ" + "q".repeat(2500)) + mask.flush();
    expect(out).not.toContain("ORCHIDAA");
  });
});

// fw107b r32 pre-commit 6 (R32S6-SEC-RELEASED-SHORT-PERCENT-START-IS-FOLLOWED-RAW-ONLY, R32S6-OPS-RELEASED-SHORT-START-
// FOLLOWS-RAW-ONLY-AND-LEAKS-PERCENT-PREFIX): a short start at the cut that continues into the held text to 4+ bytes is
// followed with the percent rule (the two hex digits after a spelling's own % in either case), not the raw bytes alone.
describe("r32 round 6: a released short percent start is followed in either hex case", () => {
  const masker = (always: readonly string[]): Masker & { readonly failure?: string } => new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]" }) as Masker & { readonly failure?: string };
  for (const escape of ["%2b", "%2B"]) {
    for (const heldLength of [100, 2047, 2049, 2500]) {
      it(`${escape}JJ before a held long spelling (${heldLength}) that diverges: the 5-byte start is not written`, () => {
        const mask = masker(["%2BJJplain", "JJ" + "ZZZZZZZZ" + "q".repeat(3000) + "END", "ZZZZZZZZ"]);
        const out = mask.push(escape + "JJZZZZZZZZ" + "q".repeat(heldLength)) + mask.push("!\n") + mask.flush();
        if (mask.failure === undefined) expect(out.toLowerCase()).not.toContain("%2bj");
      });
    }
  }
  it("a sibling stream with the same spellings and one-byte writes keeps the start too", () => {
    const mask = masker(["%2BJJplain", "JJ" + "ZZZZZZZZ" + "q".repeat(3000) + "END", "ZZZZZZZZ"]);
    let out = "";
    for (const ch of "%2bJJZZZZZZZZ" + "q".repeat(2500) + "!\n") out += mask.push(ch);
    out += mask.flush();
    if (mask.failure === undefined) expect(out.toLowerCase()).not.toContain("%2bj");
  });
});

// fw107b r32 pre-commit 7 (R32S7-SEC-PARTIAL-MARKERS-SURVIVE-A-DISCARDED-WRITE, R32S7-*-HOLD-WIDENING-DOES-NOT-STOP-AT-THE-
// WORK-ALLOWANCE): a discarded write takes its partial marker heads with it; hold planning stops at the work allowance.
describe("r32 round 7: discarded writes drop their partial markers; hold planning stops at the allowance", () => {
  type Inner = Masker & { readonly failure?: string; readonly work: number; readonly pushed: number; readonly pendingMarkers: readonly unknown[] };
  const masker = (always: readonly string[]): Inner => new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]" }) as Inner;
  it("after a write past the match limit that ends in partial heads, an ordinary line is written unchanged", () => {
    const mask = masker(["........"]);
    let out = mask.push(".".repeat(100004));
    out += mask.push("!");
    out += mask.push(`${"x".repeat(100010)}\n`);
    out += mask.flush();
    expect(out.endsWith(`!${"x".repeat(100010)}\n`)).toBe(true);
  });
  it("repeated writes past the match limit keep the pending marker list bounded", () => {
    const mask = masker(["........"]);
    for (let index = 0; index < 6; index += 1) mask.push(".".repeat(100001));
    expect(mask.pendingMarkers.length <= 8).toBe(true);
  });
  const cases: readonly (readonly [readonly string[], string])[] = [
    [["ABCDplain", "ZZZZZZZZ", `${"q".repeat(8191)}X`], `${"ABCD".repeat(4096)}ZZZZZZZZ`],
    [["ABCDplain", `JJ${"q".repeat(3000)}END`, `${"q".repeat(8191)}X`], `${"ABCD".repeat(4000)}JJ${"q".repeat(2500)}`],
  ];
  for (const [always, text] of cases) {
    it(`hold planning over a run of 4-byte starts stops near the allowance (${text.length} bytes)`, () => {
      const mask = masker(always);
      const out = mask.push(text);
      const allowance = 256 * mask.pushed + (1 << 22);
      expect(mask.work <= allowance + 4 * 8192 + 1024).toBe(true);
      if (mask.failure === undefined) expect(/ABCD\[redacted/.test(out)).toBe(false);
    });
  }
});

// fw107b r32 pre-commit 8 (R32S8-OPS-HOLD-PLANNING-RANGE-SEARCHES-ARE-UNMETERED): the backward cut walk looks ranges up by
// binary search, not a rescan of every later range per step. Counted independently: every element read of the range list.
describe("r32 round 8: hold planning over many disjoint ranges reads the range list a bounded number of times", () => {
  it("1750 four-byte starts before 1000 whole occurrences: range reads stay far below steps x ranges", () => {
    const mask = new OutputMaskStream!({ always: ["ABCDplain", "KLMNOPQ1", `${"KLMNOPQ1".repeat(1000)}END`], triggers: [], gated: () => [], placeholder: "[redacted]" }) as Masker & { readonly failure?: string };
    let reads = 0;
    let current: unknown = [];
    const count = (list: unknown): unknown => Array.isArray(list) ? new Proxy(list, { get(target, key, receiver) { if (typeof key === "string" && /^\d+$/.test(key)) reads += 1; return Reflect.get(target, key, receiver); } }) : list;
    Object.defineProperty(mask, "ranges", { configurable: true, get: () => current, set: (value: unknown) => { current = count(value); } });
    const out = mask.push(`${"ABCD".repeat(1750)}${"KLMNOPQ1".repeat(1000)}`) + mask.flush();
    expect(reads < 200_000).toBe(true);
    expect(out.includes("KLMNOPQ1")).toBe(false);
  });
});

// fw107b r32 pre-commit 9 (R32S9-SEC-RANGE-CUT-DROPS-A-STILL-LIVE-PARTIAL-MARKER): a partial marker head still held keeps
// the protected start that remains held before it, even when a longer start crossed a replaced range at the cut.
describe("r32 round 9: a held partial marker keeps the shorter protected start before it", () => {
  const masker = (always: readonly string[]): Masker & { readonly failure?: string } => new OutputMaskStream!({ always, triggers: [], gated: () => [], placeholder: "[redacted]" }) as Masker & { readonly failure?: string };
  const heads = ["***", "...", "[redacted", "<redacted", "[secret", "â\u0080¦", "â\u0080¢â\u0080¢"];
  it("the reviewer's reproduction: X-run, then ORCHIDAA** | * ordinary", () => {
    const mask = masker(["XXXXXXXX", "XXXXORCHIDAA***TAIL", "ORCHIDAAplain"]);
    const out = mask.push(`${"X".repeat(100)}ORCHIDAA**`) + mask.push("* ordinary\n") + mask.flush();
    expect(out.includes("ORCH")).toBe(false);
  });
  for (const head of heads) {
    for (let split = 1; split < head.length; split += 1) {
      it(`head ${JSON.stringify(head)} split at ${split}`, () => {
        const mask = masker(["XXXXXXXX", `XXXXORCHIDAA${head}TAIL`, "ORCHIDAAplain"]);
        const out = mask.push(`${"X".repeat(100)}ORCHIDAA${head.slice(0, split)}`) + mask.push(`${head.slice(split)} ordinary\n`) + mask.flush();
        expect(out.includes("ORCH")).toBe(false);
      });
    }
  }
});
