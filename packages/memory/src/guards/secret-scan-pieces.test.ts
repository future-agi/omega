import { describe, expect, it } from "vitest";
import { redactFindings, scanSecretsAndPii } from "./secret-scan.js";

/** The public example of the format, in its three parts, so that no scanner takes this file for one that holds a token. */
const JWT = [
  "eyJhbGciOiJIUzI1NiJ9",
  "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
  "dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk4",
].join(".");
const found = (text: string) =>
  scanSecretsAndPii(text)
    .filter(({ detector }) => detector === "secret.jwt")
    .map(({ span }) => text.slice(span?.start, span?.end));

describe("a word of many megabytes", () => {
  const word = "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zZ0".repeat(300_000);

  it("is masked whole behind the beginning of a key, and hides no key beside it", () => {
    const key = `sk-ant-${"Ab3dEf6hIj9kLm2nOp5qRs8tUv1w"}`;
    for (const begins of ["base64,eyJ", "sk-", "api_token = ", "Authorization: Bearer "]) {
      const text = `first ${key} row\n${begins}${word}\nlast ${key} row`;
      const masked = redactFindings(text, scanSecretsAndPii(text));
      expect(masked.length, begins).toBeLessThan(300);
      expect(masked, begins).not.toContain(key.slice(0, 12));
      expect(masked, begins).toMatch(/^first \[REDACTED:.* row\n[^]*\nlast \[REDACTED:.* row$/u);
    }
  }, 60_000);

  it("is not made of many rows that begin like a token", () => {
    const rows = "eyJhbGciOiJIUzI1NiJ9abcdefg\n".repeat(400_000);
    expect(found(`${rows}${JWT}\n`)).toContain(JWT);
  });
});

describe("a token that is broken over lines or holds invisible characters", () => {
  it("is found at its place, wherever the break stands", () => {
    for (const gap of [
      "\n",
      "\r\n",
      " \t\n\n   ",
      "\r",
      "\u200b",
      "\ufeff\u2060",
      "\u200b\n\u200b",
      "\n\u00ad  \n",
    ]) {
      for (let at = 1; at < JWT.length; at += 1) {
        const token = JWT.slice(0, at) + gap + JWT.slice(at);
        const text = `  \n first ✔️ row  \nthe token: "${token}" \n\u200b last row`;
        expect(found(text), JSON.stringify(token)).toContain(token);
        const masked = redactFindings(text, scanSecretsAndPii(text));
        expect(
          masked.startsWith('  \n first ✔️ row  \nthe token: "[REDACTED:'),
          JSON.stringify(masked),
        ).toBe(true);
        expect(masked.endsWith(']" \n\u200b last row'), JSON.stringify(masked)).toBe(true);
      }
    }
  });

  it("keeps the places right behind many lines and invisible characters", () => {
    const rows = Array.from(
      { length: 5_000 },
      (_, at) => `${" ".repeat(at % 4)}row ${at}${at % 3 === 0 ? " ✔️" : ""}${" ".repeat(at % 3)}`,
    );
    const text = [...rows, `"${JWT.slice(0, 40)}  `, `\t${JWT.slice(40)}"`, ...rows].join("\r\n");
    expect(found(text)).toEqual([`${JWT.slice(0, 40)}  \r\n\t${JWT.slice(40)}`]);
  });

  it("is found below a line that ends with a letter, and when its second part begins a line", () => {
    for (const above of ["the token", "the_token\r", "1  "]) {
      for (let at = 4; at < JWT.length; at += 1) {
        const token = `${JWT.slice(0, at)}\n${JWT.slice(at)}`;
        expect(found(`${above}\n${token}"`), JSON.stringify(token)).toContain(token);
      }
    }
  });

  it("is found where a million characters end, in rows of words and in one endless word", () => {
    const token = (JWT.match(/.{1,30}/g) ?? []).join("\n");
    const letters = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(2).slice(0, 64);
    for (const [row, mark, millions] of [
      ["some words of a row in the log", '"', 1],
      ["some words of a row are here", '"', 2],
      [letters, ".", 1],
    ] as const) {
      for (let before = 0; before < 150; before += 15) {
        const size = millions * 1_000_000 - before;
        const rows = Array.from({ length: Math.floor(size / row.length) }, () => row).join("\n");
        const text = `${rows}\n${"x".repeat(size % row.length)}${mark}${token}\n${mark}\n${rows}`;
        expect(found(text), `${row}, ${before}`).toContain(token);
      }
    }
  }, 60_000);

  it("is found where its first letters stand alone at the end of a million", () => {
    const row = "some words of a row";
    const rows = Array.from({ length: Math.ceil(1_000_001 / row.length) }, () => row).join("\n");
    const [e, y, rest] = [JWT.slice(0, 1), JWT.slice(1, 2), JWT.slice(2)];
    for (const token of [`${e}\n${y}${rest}`, `${e}${y}\n${rest}`, `${e}\n${y}\n${rest}`])
      expect(found(`${rows}\n"${token}"\n${rows}`), JSON.stringify(token)).toEqual([token]);
  });

  it("reads many megabytes of rows without a blank, with beginnings of a token all over them", () => {
    const row = `${"a1b2".repeat(15)}eyJ`;
    const started = performance.now();
    expect(found(Array.from({ length: 80_000 }, () => row).join("\n"))).toEqual([]);
    expect(performance.now() - started).toBeLessThan(20_000);
  }, 60_000);

  it("is not made of the cursors of a list and the names below them", () => {
    const cursor = Buffer.from(JSON.stringify({ id: 4_711, page: 3 })).toString("base64url");
    const text = `the next page\n${cursor}\nshop.orders.v1\nshop.orders.v2\n`;
    expect(found(text)).toEqual([]);
    expect(found(`the next page\n${JWT}\nshop.orders.v1\n`).join()).toContain(JWT.split(".")[2]!);
  });

  it("is not made of rows that only look like its beginning", () => {
    expect(found("the\ny\nJ\n".repeat(500))).toEqual([]);
    expect(found("   \n\n  ")).toEqual([]);
  });
});
