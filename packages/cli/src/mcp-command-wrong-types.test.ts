/** `omega mcp` on a server entry with a setting of a wrong type, such as `"args": null`. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pickChatConfig } from "./chat/config.js";
import { mcpCommand } from "./mcp-command.js";

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-mcp-types-"));
  file = path.join(home, "config.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function mcp(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await mcpCommand(args, {
    env: { OMEGA_HOME: home, HOME: home },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

const FAULTY = {
  name: "faulty",
  command: "npx",
  args: null,
  env: null,
  headers: "none",
  enabledTools: null,
  disabledTools: null,
  trusted: "yes",
  url: null,
};
const GOOD = { name: "good", command: "npx", args: ["server"] };

describe("a server entry with a setting of a wrong type", () => {
  it.each([
    ["a list", [FAULTY, GOOD]],
    ["a map", { faulty: { ...FAULTY, name: undefined }, good: { ...GOOD, name: undefined } }],
  ])("is listed with the others and named on stderr (%s)", async (_name, mcpServers) => {
    writeFileSync(file, JSON.stringify({ mcpServers }));
    const { code, stdout, stderr } = await mcp("list", "--json");
    expect(code).toBe(0);
    const { servers } = JSON.parse(stdout) as { servers: Record<string, unknown>[] };
    expect(servers).toEqual([
      expect.objectContaining({
        name: "faulty",
        transport: "stdio",
        command: "npx",
        trusted: false,
      }),
      expect.objectContaining({ name: "good", command: "npx", args: ["server"] }),
    ]);
    expect(servers[0]).not.toHaveProperty("args");
    expect(stderr).toBe(
      `note: settings of a wrong type in ${file} are not used: "faulty" ("args" must be a list of strings, ` +
        '"env" must be an object of KEY: "value" pairs, "headers" must be an object of KEY: "value" pairs, ' +
        '"enabledTools" must be a list of strings, "disabledTools" must be a list of strings, ' +
        '"trusted" must be true or false, "url" must be a string)\n',
    );
    // The chat starts it in the same way.
    expect(pickChatConfig({ mcpServers }).mcpServers?.[0]).toMatchObject({ command: "npx" });
    const text = await mcp("list");
    expect([text.code, text.stderr]).toEqual([0, stderr]);
    expect(text.stdout).toContain("faulty  →  npx   [gated]");
    expect((await mcp("get", "faulty")).code).toBe(0);
  });

  it("names `disabled` in a map when it is not true or false", async () => {
    const docs = { command: "npx", args: ["docs"], disabled: "true" };
    writeFileSync(file, JSON.stringify({ mcpServers: { docs } }));
    const { code, stderr } = await mcp("list");
    expect(code).toBe(0);
    expect(stderr).toBe(
      `note: settings of a wrong type in ${file} are not used: "docs" ("disabled" must be true or false)\n`,
    );
  });

  it("keeps the setting in the file until it is changed itself", async () => {
    const entry = { name: "port", command: "npx", args: ["--port", 8080] };
    writeFileSync(file, JSON.stringify({ mcpServers: [entry, FAULTY] }));
    expect((await mcp("disable", "port")).code).toBe(0);
    const servers = () =>
      (JSON.parse(readFileSync(file, "utf8")) as { mcpServers: unknown[] }).mcpServers;
    expect(servers()).toEqual([{ ...entry, enabled: false }, FAULTY]);
    expect((await mcp("edit", "port", "--set", 'args=["--port","8080"]')).code).toBe(0);
    expect(servers()).toEqual([{ ...entry, args: ["--port", "8080"], enabled: false }, FAULTY]);
    expect((await mcp("add", "faulty", "npx")).code).toBe(0);
  });
});
