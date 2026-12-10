import { describe, expect, it } from "vitest";
import { SandboxError } from "@omega/core";
import { assertEnvKey, buildExecScript, globToRegExp, parseExecOutput, resolveInside, shq, signalFromExit } from "./shell.js";

const matches = (glob: string, ...paths: string[]): boolean[] => paths.map((candidate) => globToRegExp(glob).test(candidate));

describe("globToRegExp", () => {
  it("'*' stays inside one path segment", () => {
    expect(matches("*.txt", "a.txt", "b.txt", "dir/a.txt", "a.txtx", "atxt")).toEqual([true, true, false, false, false]);
  });

  it("'**/' matches any depth including none, and '**' matches across segments", () => {
    expect(matches("**/*.md", "a.md", "x/a.md", "x/y/z/a.md", "x/a.mdx")).toEqual([true, true, true, false]);
    expect(matches("out/**", "out/a", "out/b/c")).toEqual([true, true]);
    expect(matches("out/**", "outer/a", "other/out/a")).toEqual([false, false]);
  });

  it("'?' is exactly one non-separator character", () => {
    expect(matches("f?.c", "fa.c", "fz.c", "f.c", "fab.c", "f/.c")).toEqual([true, true, false, false, false]);
  });

  it("treats regex metacharacters in the pattern literally", () => {
    expect(matches("a+b(1).[x]", "a+b(1).[x]", "aab(1).x", "a+b1.x")).toEqual([true, false, false]);
    expect(matches("$HOME|^x{2}\\", "$HOME|^x{2}\\")).toEqual([true]);
  });
});

describe("resolveInside", () => {
  it("resolves relative and absolute paths inside the root, collapsing '.' and '..' and empty segments", () => {
    expect(resolveInside("/w/r", "a//./b/../c")).toBe("/w/r/a/c");
    expect(resolveInside("/w/r", "/w/r/x")).toBe("/w/r/x");
    expect(resolveInside("/w/r", ".")).toBe("/w/r");
  });

  it("refuses every way out: '..' past the root, absolute paths elsewhere, and a sibling that shares the prefix", () => {
    for (const bad of ["..", "../x", "a/../../x", "/etc/passwd", "/w/rx/y", "/w"]) {
      expect(() => resolveInside("/w/r", bad), bad).toThrow(SandboxError);
    }
    expect(() => resolveInside("/w/r", "../../..")).toThrow(/escapes workspace root/);
  });
});

describe("assertEnvKey and shq", () => {
  it("accepts identifiers and rejects anything a shell could reinterpret", () => {
    expect(() => assertEnvKey("OK_1")).not.toThrow();
    for (const bad of ["1A", "A-B", "A B", "A;rm", "", "A=B", "$X"]) expect(() => assertEnvKey(bad), bad).toThrow(/Invalid environment variable name/);
  });

  it("quotes so a shell reads back exactly the argument", () => {
    expect(shq("it's $HOME `x`")).toBe("'it'\\''s $HOME `x`'");
  });
});

describe("parseExecOutput", () => {
  it("decodes a framed result and reports sizes", () => {
    const n = "NONCE1";
    const b64 = (text: string): string => Buffer.from(text).toString("base64");
    const out = `noise\n${n}:EXIT:3\n${n}:OUTSIZE:5\n${n}:ERRSIZE:2\n${n}:OUT:${b64("hello")}\n${n}:ERR:${b64("er")}\n`;
    expect(parseExecOutput(n, out)).toEqual({ exitCode: 3, stdout: "hello", stderr: "er", stdoutBytes: 5, stderrBytes: 2, escaped: false });
  });

  it("returns undefined when the wrapper never printed its frame, and flags an escape marker", () => {
    expect(parseExecOutput("N", "garbage with no frame")).toBeUndefined();
    expect(parseExecOutput("N", "N:ESCAPE\n")).toMatchObject({ escaped: true, exitCode: 126 });
  });

  it("tolerates empty streams and missing size lines", () => {
    expect(parseExecOutput("N", "N:EXIT:0\nN:OUT:\nN:ERR:\n")).toMatchObject({ exitCode: 0, stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0 });
  });
});

describe("signalFromExit", () => {
  it("names the common signals above 128 and nothing else", () => {
    expect(signalFromExit(137)).toBe("SIGKILL");
    expect(signalFromExit(143)).toBe("SIGTERM");
    expect(signalFromExit(130)).toBe("SIGINT");
    expect(signalFromExit(1)).toBeUndefined();
    expect(signalFromExit(128 + 99)).toBeUndefined();
  });
});

describe("buildExecScript", () => {
  it("feeds stdin from the inline base64, or from a staged file it then deletes", () => {
    const base = { nonce: "N", rootDir: "/r", cwd: "/r", argv: ["cat"], timeoutSec: 5, outputCapBytes: 100 };
    expect(buildExecScript({ ...base, stdin: { base64: "aGk=" } })).toContain("base64 -d");
    const staged = buildExecScript({ ...base, stdin: { path: "/tmp/in x" } });
    expect(staged).toContain("cp '/tmp/in x'");
    expect(staged).toContain("rm -f '/tmp/in x'");
    expect(buildExecScript(base)).toContain(': >"$D/in"');
  });

  it("clamps a nonsense timeout and output cap to at least 1", () => {
    const script = buildExecScript({ nonce: "N", rootDir: "/r", cwd: "/r", argv: ["true"], timeoutSec: -4, outputCapBytes: 0 });
    expect(script).toContain("timeout -k 2 1 'true'");
    expect(script).toContain("head -c 1 ");
  });
});
