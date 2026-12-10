import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseStudioDevArgs, studioDevHelp, studioDevUsage } from "./dev-command.js";

const root = mkdtempSync(path.join(tmpdir(), "omega-debug-port-"));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });
const parse = (...args: string[]) => parseStudioDevArgs(["--project", root, ...args], root, {});

describe("omega dev --debug-port / --wait-for-client", () => {
  it("DBG-CLI-1 --debug-port <n> parses and --wait-for-client sets wait", () => {
    expect(parse().pythonDebug).toBeUndefined();
    expect(parse("--debug-port", "5678").pythonDebug).toEqual({ port: 5678, wait: false });
    expect(parse("--debug-port=5678", "--wait-for-client").pythonDebug).toEqual({ port: 5678, wait: true });
    expect(parse("--wait-for-client", "--debug-port", "5678").pythonDebug).toEqual({ port: 5678, wait: true });
    expect(parse("--debug-port", "127.0.0.1:5678").pythonDebug?.port).toBe(5678);
    expect(parse("--debug-port", "localhost:65535").pythonDebug?.port).toBe(65535);
  });
  it("DBG-CLI-2 --wait-for-client without --debug-port is refused", () => {
    expect(() => parse("--wait-for-client")).toThrow(/--wait-for-client needs --debug-port/);
    expect(() => parse("--wait-for-client=1", "--debug-port", "5678")).toThrow(/takes no value/);
  });
  it("DBG-CLI-3 a port out of range or not a number is refused", () => {
    for (const bad of ["0", "65536", "-1", "abc", "", "5678x"]) expect(() => parse("--debug-port", bad), bad).toThrow(/--debug-port takes a port from 1 to 65535/);
  });
  it("DBG-CLI-4 a non-loopback host is refused", () => {
    for (const bad of ["0.0.0.0:5678", "192.168.1.5:5678", "example.com:5678"]) expect(() => parse("--debug-port", bad), bad).toThrow(/127\.0\.0\.1 only/);
  });
  it("DBG-CLI-5 help and usage name both flags and the loopback deviation", () => {
    expect(studioDevUsage()).toContain("--debug-port <n> [--wait-for-client]");
    const help = studioDevHelp();
    expect(help).toMatch(/--debug-port <n>.*127\.0\.0\.1/);
    expect(help).toContain("--wait-for-client");
  });
});
