import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveMcpHttpAuthToken } from "./mcp-bridge.js";

const server = { name: "one", url: "https://mcp.example.com/mcp", authTokenEnv: "ONE_TOKEN" };

describe.skipIf(process.platform === "win32")("the first remote server of a chat", () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-open-home-")));
    home = path.join(root, ".omega");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const ask = (omegaHome: string): string | undefined =>
    resolveMcpHttpAuthToken(
      server,
      { OMEGA_HOME: omegaHome, ONE_TOKEN: "from-the-shell" },
      () => undefined,
    );

  it("gets its key when an older version left the Omega home readable for others, and the home is private then", () => {
    mkdirSync(home);
    chmodSync(home, 0o755);
    expect(ask(home)).toBe("from-the-shell");
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });

  it("is still refused when the Omega home is a link, and what it points to keeps its rights", () => {
    const target = path.join(root, "elsewhere");
    mkdirSync(target);
    chmodSync(target, 0o755);
    symlinkSync(target, home);
    expect(() => ask(home)).toThrow("MCP credential store is unreadable");
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });
});
