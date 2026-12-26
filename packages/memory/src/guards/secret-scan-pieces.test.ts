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

  it("is not made of rows that only look like its beginning", () => {
    expect(found("the\ny\nJ\n".repeat(500))).toEqual([]);
    expect(found("   \n\n  ")).toEqual([]);
  });
});
