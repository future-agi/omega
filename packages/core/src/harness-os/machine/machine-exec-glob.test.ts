import { describe, expect, it } from "vitest";

import { machineGlobToRegExp } from "./machine-exec-command.js";

describe("machineGlobToRegExp", () => {
  const match = (pattern: string, file: string) => machineGlobToRegExp(pattern).test(file);

  it("* stays inside one path segment, ? is exactly one non-slash character", () => {
    expect(match("out/*.txt", "out/a.txt")).toBe(true);
    expect(match("out/*.txt", "out/sub/a.txt")).toBe(false);
    expect(match("f?.log", "f1.log")).toBe(true);
    expect(match("f?.log", "f12.log")).toBe(false);
    expect(match("f?.log", "f/.log")).toBe(false);
  });

  it("**/ means zero or more directories, so out/**/*.txt matches the file directly under out/", () => {
    expect(match("out/**/*.txt", "out/a.txt")).toBe(true);
    expect(match("out/**/*.txt", "out/x/a.txt")).toBe(true);
    expect(match("out/**/*.txt", "out/x/y/a.txt")).toBe(true);
    expect(match("out/**/*.txt", "other/a.txt")).toBe(false);
    expect(match("out/**/*.txt", "outa.txt")).toBe(false);
    expect(match("**/a.txt", "a.txt")).toBe(true);
    expect(match("**/a.txt", "deep/er/a.txt")).toBe(true);
  });

  it("a bare ** matches anything including slashes", () => {
    expect(match("out/**", "out/a/b/c")).toBe(true);
    expect(match("**", "anything/at/all")).toBe(true);
  });

  it("regex metacharacters in a pattern are literal, and the match is anchored", () => {
    expect(match("a.b+c(1)[x]{y}^$|\\.txt", "a.b+c(1)[x]{y}^$|\\.txt")).toBe(true);
    expect(match("a.txt", "aXtxt")).toBe(false);
    expect(match("a.txt", "xa.txt")).toBe(false);
    expect(match("a.txt", "a.txt.bak")).toBe(false);
  });
});
