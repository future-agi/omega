import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createForbiddenNameTest } from "@omega/core";
import { runForgedTool } from "./forged-tools.js";
import { teamToolSandbox } from "./team-tool-sandbox.js";
/** Names chat protects at any depth, one of them with ".*" after it: the check beside a team-written tool reads them as core does. */
const NAMES = [".ssh", ".env", ".env.*"];
vi.mock("./sandbox-policy.js", async (actual) => ({
  ...(await actual<typeof import("./sandbox-policy.js")>()),
  CHAT_FORBIDDEN_NAMES: [".ssh", ".env", ".env.*"],
}));
let root = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-names-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
const put = (name: string): void => {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), "WORDS");
};
/** What a tool gets for each path: the words, or the error. */
const read = async (names: readonly string[], opened?: string): Promise<Record<string, string>> => {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...(opened === undefined ? {} : { OMEGA_SHELL_KERNEL_READABLE: opened }),
  };
  const result = await runForgedTool(
    teamToolSandbox(root, { env, confineShell: "off" }),
    {
      name: "probe_tool",
      description: "probe",
      code: `async function run(input){ const fs = require("fs"), out = {}; for (const name of input.names) try { out[name] = fs.readFileSync(name, "utf8"); } catch (error) { out[name] = error.code + " " + error.message; } return out; }`,
    },
    { names },
  );
  expect(result.ok, result.error).toBe(true);
  return result.output as Record<string, string>;
};
describe("the names closed to a team-written tool at any depth", () => {
  it("are the ones core's rule closes, templates stay open", async () => {
    const names = [
      ...[
        ".env",
        ".env.local",
        ".env.production.local",
        ".env.",
        ".env.example.local",
        ".ENV.local",
      ],
      ...[
        ".env.example",
        ".env.local.sample",
        ".env.TEMPLATE",
        ".env.dist",
        ".envrc",
        ".environment",
      ],
      ...["my.env.local", "x.env", "env.local", ".sshx"],
    ];
    const files = ["", "api/", "api/deep/"].flatMap((at) => names.map((name) => at + name));
    files.push("web/.ssh/key", "web/.env.d/key", "web/.env.example/key");
    for (const file of files) put(file);
    const closed = createForbiddenNameTest(NAMES);
    const seen = await read(files);
    expect(Object.fromEntries(files.map((file) => [file, seen[file] === "WORDS"]))).toEqual(
      Object.fromEntries(files.map((file) => [file, !file.split("/").some(closed)])),
    );
    expect(seen["api/.env.local"]).toBe(
      "ERR_ACCESS_DENIED .env.local is closed to a tool the team wrote (to open it, start Omega with OMEGA_SHELL_KERNEL_READABLE=.env.local)",
    );
    expect(seen["api/.env"]).toContain(".env is closed");
    expect(seen["api/.env.example"]).toBe("WORDS");
  }, 30_000);
  it("open one name, or all of an entry, with the setting the error names", async () => {
    const files = [".env.local", "api/.env.local", ".env.production", "api/.env"];
    for (const file of files) put(file);
    const open = async (setting: string): Promise<string[]> => {
      const seen = await read(files, setting);
      return files.filter((file) => seen[file] === "WORDS");
    };
    expect(await open(".env.local")).toEqual([".env.local", "api/.env.local"]);
    expect(await open(".env.*")).toEqual([".env.local", "api/.env.local", ".env.production"]);
    expect(await open(".env")).toEqual(["api/.env"]);
  }, 30_000);
});
