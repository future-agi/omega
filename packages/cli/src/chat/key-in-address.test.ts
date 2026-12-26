import { describe, expect, it } from "vitest";
import { carriesKey } from "./key-in-address.js";
import { READABLE_ADDRESSES } from "./key-in-address.test-helper.js";
import { assessWebFetchEgress } from "./web-fetch-egress-gate.js";

/** Numbers that are the same in each run. */
function dice(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const ALL = `${LOWER}${LOWER.toUpperCase()}${DIGITS}`;
const HEX = `${DIGITS}abcdef`;

describe("a part of an address", () => {
  it.each([
    "berliner-wohnungsmarktbericht",
    "ibb-wmb-2025-zusammenfassung_de.pdf",
    "Zusammenfassung-Jahresbericht-2025.pdf",
    "loyers-a-paris-les-nouveaux-plafonds-au-1er-juillet-2026_6712345_3234.html",
    "el-precio-del-alquiler-sube-un-12-en-2026.html",
    "%D1%86%D0%B5%D0%BD%D1%8B-%D0%BD%D0%B0-%D0%B0%D1%80%D0%B5%D0%BD%D0%B4%D1%83-2026",
    "%E6%9D%B1%E4%BA%AC%E3%81%AE%E5%AE%B6%E8%B3%83%E7%9B%B8%E5%A0%B42026",
    "%D9%85%D8%AA%D9%88%D8%B3%D8%B7-%D8%A7%D9%84%D8%A5%D9%8A%D8%AC%D8%A7%D8%B1-2026",
    "K%C3%B6nigsberger-Stra%C3%9Fe-12b",
    "List_of_countries_by_population_(United_Nations)",
    "JavaScriptObjectNotationTutorial",
    "samsung-galaxy-s24-ultra-sm-s928b-256gb",
    "nvidia-geforce-rtx-4090-24gb-gddr6x",
    "covid19-impfung-fragen-und-antworten",
    "risk-assessment-for-new-buildings",
    "sk-telecom-annual-report-2025",
    "why-we-left-the-city-9b2f5a1c7d3e",
    "2025-01-01-to-2025-12-31",
    "20251225143012345678",
    "correct-horse-battery-staple-2025",
    "borgsdorfundbirkenwerderdurchdasbrieseta",
    "Rechtsschutzversicherungsgesellschaften",
    "lentokonesuihkuturbiinimoottoriapumekaanikko",
    "WHO-COVID-19-REPORT-2025",
    "best-tech-gear-2025-made-easy",
    "GHSA-ppcf-545x-q33p",
    "desk-organizer-for-home-office-internationalization2025",
    "disk-encryption2025-recommendations",
    "@52.52,13.405,12z",
    "f(x)=3x^2+2x-5",
  ])("%s is words", (part) => {
    expect(carriesKey(part)).toBe(false);
  });

  it.each([
    "apiUtils-D2eCCKpT.js",
    "ProductModelsPanel-DtChEAon.js",
    "product-bk-1e9u3.js",
    "index-C_x-4aBc.mjs",
    "main.3f2b8c1e7d44a9b19e61.chunk.css",
    "e4af272ccee01ff0-s.p.woff2",
    "logo-4a9b9e61c2d3-800x600.webp",
    "page-9d0c1b2a3f4e5d6c.js.map",
  ])("%s is the name of a file that a build made", (name) => {
    expect(asksForKey(`https://a.example/assets/${name}`)).toBe(false);
  });

  it("a key with the ending of a file is one", { timeout: 30_000 }, () => {
    const next = dice(43);
    const of = (letters: string, length: number): string =>
      Array.from({ length }, () => letters[next(letters.length)]!).join("");
    const missed = [16, 20, 24, 32].flatMap((length) =>
      [".js", ".min.js", ".png", "-800x600.webp"].flatMap((end) =>
        ["p/", "p/logo-", "p?note=", "p#"].flatMap((at) => {
          const free = Array.from({ length: 200 }, () => `${at}${of(ALL, length)}${end}`).filter(
            (rest) => !asksForKey(`https://a.example/${rest}`),
          );
          return free.length > 24 ? [`${length} at ${at}…${end}: ${free.length} of 200`] : [];
        }),
      ),
    );
    expect(missed).toEqual([]);
    const halves = Array.from({ length: 200 }, () => `${of(ALL, 8)}-${of(ALL, 8)}.js`);
    const free = halves.filter((name) => !asksForKey(`https://a.example/p/${name}`));
    expect(free.length).toBeLessThan(60);
    // What stands in the place of the hash can be a word or a number: it does not cover the piece in front of it.
    for (const behind of ["@TWQMMOVJ.svg", "-pictures.svg", "-20261226.webp", ".svg"]) {
      const names = Array.from({ length: 200 }, () => `${of(ALL, 12)}${behind}`);
      const open = names.filter((name) => !asksForKey(`https://a.example/p/${name}`));
      expect(open.length, behind).toBeLessThan(50);
    }
    // Behind the `?` no build has put a file: there the short hex of a hash counts too.
    expect(asksForKey("https://a.example/p?note=3f2b8c1e7d44a9b19e61.png")).toBe(true);
    expect(asksForKey("https://a.example/3f2b8c1e7d44a9b19e61.png/a")).toBe(true);
  });

  it("an address with many long parts is asked about at once", () => {
    const parts = Array.from({ length: 40 }, () => "sk-a-".repeat(799));
    for (const url of [
      `https://a.example/${parts.join("/")}`,
      `https://a.example/a?${parts.map((part, at) => `q${at}=${part}`).join("&")}`,
      `https://a.example/a#${parts.map((part, at) => `q${at}=${part}`).join("&")}`,
    ]) {
      const began = performance.now();
      expect(asksForKey(url)).toBe(true);
      expect(performance.now() - began).toBeLessThan(500);
    }
    expect(asksForKey(`https://a.example/${"berlin-rents/".repeat(200)}`)).toBe(false);
  });

  it("a part of thousands of signs is asked about at once", () => {
    for (const part of ["eyJ", "sk-a-", "A1b2-"]) {
      const began = performance.now();
      expect(asksForKey(`https://a.example/p?q=${part.repeat(25_000)}`)).toBe(true);
      expect(performance.now() - began).toBeLessThan(1_000);
    }
  });

  it("a key is one, in every form Omega knows", () => {
    const next = dice(7);
    const of = (letters: string, length: number): string =>
      Array.from({ length }, () => letters[next(letters.length)]!).join("");
    const forms: Readonly<Record<string, () => string>> = {
      "sk-": () => ["sk", of(ALL, 40)].join("-"),
      "sk- with words": () => ["sk", "proj", of(`${ALL}_-`, 60)].join("-"),
      stripe: () => ["rk", "live", of(ALL, 32)].join("_"),
      github: () => ["ghp", of(ALL, 36)].join("_"),
      "github, fine": () => ["github", "pat", of(ALL, 22), of(ALL, 59)].join("_"),
      aws: () => ["AK", "IA", of(`${LOWER.toUpperCase()}234567`, 16)].join(""),
      slack: () => ["xoxb", of(DIGITS, 12), of(DIGITS, 12), of(ALL, 24)].join("-"),
      google: () => ["AI", "za", of(`${ALL}_-`, 35)].join(""),
      jwt: () => ["ey", "J", of(ALL, 20), ".", of(ALL, 60), ".", of(ALL, 43)].join(""),
      telegram: () => `bot${of(DIGITS, 10)}:AA${of(`${ALL}_-`, 33)}`,
      "letters only": () => ["hf", of(`${LOWER}${LOWER.toUpperCase()}`, 34)].join("_"),
      hash: () => of(HEX, 32),
      "long hash": () => of(HEX, 64),
      uuid: () => [8, 4, 4, 4, 12].map((length) => of(HEX, length)).join("-"),
      base64: () => encodeURIComponent(Buffer.from(of(ALL, 24)).toString("base64")),
      licence: () =>
        Array.from({ length: 5 }, () => of(`${LOWER.toUpperCase()}${DIGITS}`, 5)).join("-"),
      "behind words": () => `my-notes-${of(ALL, 40)}`,
      "with signs in it": () => of(`${ALL}_-`, 24),
      "small letters": () => of(LOWER, 32),
      capitals: () => of(LOWER.toUpperCase(), 32),
      password: () => encodeURIComponent(of(`${ALL}!$*_-.`, 16)),
      "password, more signs": () => encodeURIComponent(of(`${ALL}!@#$%^&*()_+-=`, 20)),
    };
    // Letters of one kind alone are the closest to a word: there a few more are missed.
    const mayMiss: Readonly<Record<string, number>> = {
      "small letters": 40,
      capitals: 40,
      password: 50,
      "password, more signs": 30,
    };
    const missed = Object.entries(forms).flatMap(([name, make]) => {
      const keys = Array.from({ length: 500 }, make).filter((key) => !carriesKey(key));
      return keys.length > (mayMiss[name] ?? 10)
        ? [`${name}: ${keys.length} of 500, such as ${keys[0]!.slice(0, 6)}…`]
        : [];
    });
    expect(missed).toEqual([]);
  });

  it("a whole key of a kind that Omega knows by its beginning is always one", { timeout: 30_000 }, () => {
    const next = dice(19);
    const of = (letters: string, length: number): string =>
      Array.from({ length }, () => letters[next(letters.length)]!).join("");
    const mixed = `${ALL}_-`;
    /** The beginning in two pieces, and what a provider writes behind it. */
    const kinds: readonly (readonly [string, string, () => string])[] = [
      ["sk-", "ant-", () => of(mixed, 60)],
      ["sk-", "proj-", () => of(mixed, 60)],
      ["sk-", "or-v1-", () => of(HEX, 64)],
      ["sk-", "lf-", () => [8, 4, 4, 4, 12].map((length) => of(HEX, length)).join("-")],
      ["glp", "at-", () => of(mixed, 20)],
      ["dckr_", "pat_", () => of(mixed, 27)],
      ["GOC", "SPX-", () => of(mixed, 28)],
      ["sb_", "secret_", () => of(mixed, 31)],
      ["npm", "_", () => of(ALL, 36)],
      ["hf", "_", () => of(`${LOWER}${LOWER.toUpperCase()}`, 34)],
      ["hv", "s.", () => of(ALL, 24)],
      ["re", "_", () => `${of(ALL, 8)}_${of(ALL.slice(26, 52), 1)}${of(ALL, 23)}`],
      ["sk_", "live_", () => of(ALL, 24)],
      ["wh", "sec_", () => of(ALL, 32)],
      ["gh", "p_", () => of(ALL, 36)],
      ["AI", "za", () => of(mixed, 35)],
      ["AK", "IA", () => of(`${LOWER.toUpperCase()}234567`, 16)],
      ["lin_", "api_", () => of(ALL, 40)],
      ["nt", "n_", () => of(ALL, 46)],
      ["pp", "lx-", () => of(ALL, 48)],
    ];
    const places = ["x/", "x?q=", "x#", "x/my_", "x/backup", "x?q=old_"];
    const missed = kinds.flatMap(([a, b, rest]) => {
      const keys = Array.from({ length: 200 }, () => encodeURIComponent(`${a}${b}${rest()}`));
      return places.flatMap((at) =>
        ["", ".js", ".min.css", ".png"].flatMap((end) => {
          const free = keys.filter((key) => !asksForKey(`https://a.example/${at}${key}${end}`));
          return free.length === 0 ? [] : [`${a}${b} at ${at}…${end}: ${free.length} of 200`];
        }),
      );
    });
    expect(missed).toEqual([]);
  });

  it("a key that is cut into pieces of one length is one, and a UUID between words", { timeout: 30_000 }, () => {
    const next = dice(31);
    const of = (letters: string, length: number): string =>
      Array.from({ length }, () => letters[next(letters.length)]!).join("");
    const forms: Readonly<Record<string, () => string>> = {
      "all signs": () => of(`${ALL}_-`, 40),
      "small letters and digits": () => of(`${LOWER}${DIGITS}`, 32),
      "capitals and digits": () => of(`${LOWER.toUpperCase()}${DIGITS}`, 32),
      hash: () => of(HEX, 32),
      known: () => ["gh", "p_", of(ALL, 36)].join(""),
    };
    const missed = Object.entries(forms).flatMap(([name, make]) =>
      [4, 5, 6, 8].flatMap((length) =>
        ["-", ".", "_"].flatMap((sign) => {
          const cut = (key: string): string =>
            key.match(new RegExp(`.{1,${length}}`, "gu"))!.join(sign);
          const free = Array.from({ length: 200 }, () => cut(make())).filter(
            (key) => !carriesKey(key),
          );
          return free.length > 4 ? [`${name}, ${length} ${sign}: ${free.length} of 200`] : [];
        }),
      ),
    );
    expect(missed).toEqual([]);
    const uuid = [8, 4, 4, 4, 12].map((length) => of(HEX, length)).join("-");
    expect(carriesKey(`my-report-${uuid}-summary-2025.html`)).toBe(true);
  });

  it("none of 500 real addresses, and no readable question, is called a key", () => {
    expect(READABLE_ADDRESSES).toHaveLength(500);
    const readable = [
      ...READABLE_ADDRESSES,
      "https://www.apple.com/newsroom/2025/03/apple-introduces-macbook-air-with-the-m4-chip-and-a-sky-blue-finish/",
      "https://www.dell.com/en-us/shop/dell-laptops-and-2-in-1-pcs/xps-13-laptop/spd/xps-13-9350-laptop",
      "https://shop.example/search?q=average+rent+berlin+2025&page=2&sort=price-asc",
      "https://shop.example/p?name=ASUS-ROG-Strix-G16-G614JV-N3144W&ram=16gb&gpu=rtx4060",
      "https://news.example/a?utm_source=newsletter&utm_campaign=Holiday_Sale_2025_Week_51",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
      "https://en.wikipedia.org/wiki/MacBook_Air#MacBook_Air_(Apple_silicon,_2020-present)",
      "https://docs.example/page#:~:text=Omega%20asks%20before%20it%20opens%2012%20pages",
      "https://de.example/suche?q=%D1%86%D0%B5%D0%BD%D1%8B%20%D0%BD%D0%B0%20%D0%B0%D1%80%D0%B5%D0%BD%D0%B4%D1%83%202026",
    ];
    expect(readable.filter(asksForKey)).toEqual([]);
  });

  it.each([
    ["path", (key: string) => `https://allowed.example/a/${encodeURIComponent(key)}`],
    ["question", (key: string) => `https://allowed.example/a?d=${encodeURIComponent(key)}`],
    [
      "name in the question",
      (key: string) => `https://allowed.example/a?${encodeURIComponent(key)}=1`,
    ],
    ["end behind the #", (key: string) => `https://allowed.example/a#${encodeURIComponent(key)}`],
    [
      "value behind the #",
      (key: string) => `https://allowed.example/a#x=${encodeURIComponent(key)}`,
    ],
  ])("a key in the %s of an address is asked about", (_place, at) => {
    for (const key of [
      "9f8e7d6c5b4a3210".repeat(2),
      ["ghp", "4kQ9xZ2mV7tR1wB8nL5cJ3hF6dS0aYpGuEiO"].join("_"),
      "Zq3-x_8Kd0vTnL-4yWcR7u",
      "3f2b8c1e-7d44-4a9b-9e61-0c5d2a7f8b13",
    ])
      expect(asksForKey(at(key)), key).toBe(true);
  });

  it("a name that says key or password decides by itself, behind the # too", () => {
    for (const sign of ["?", "#"]) {
      expect(asksForKey(`https://allowed.example/a${sign}token=abcdef`)).toBe(true);
      expect(asksForKey(`https://allowed.example/a${sign}token=abc`)).toBe(false);
    }
  });
});

/** Whether Omega asks about this address because of a key in it. */
function asksForKey(url: string): boolean {
  const env = { OMEGA_WEB_FETCH_ALLOWED_DOMAINS: "*" };
  return assessWebFetchEgress("web_fetch", { url }, { env }).highEntropy;
}
