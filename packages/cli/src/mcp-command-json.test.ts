import { mkdtemp, rm, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpCommand } from "./mcp-command.js";

/**
 * W1-09 — MCP surface honesty. The chat receipts advertise `omega mcp list|get|remove … --json`;
 * these prove the advertised flags EXECUTE (versioned receipts, secret values never in list output),
 * that every verb fails closed on an unknown flag (QA #6 extended beyond add/add-json), and that a
 * project-scope add warns at WRITE time that the loader never auto-spawns checked-in servers.
 */
describe("omega mcp --json receipts (W1-09)", () => {
  let dir: string;
  const out: string[] = [];
  const io = () => ({ cwd: dir, stdout: (t: string) => out.push(t) });
  const cfg = () => path.join(dir, ".omega", "chat.config.json");

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-json-"));
    out.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("list --json emits omega-mcp-list/v1 with per-server rows and NO secret values", async () => {
    await mcpCommand(
      ["add", "fs", "npx", "-y", "pkg", "--env", "FS_TOKEN=super-secret-value", "--trusted", "--scope", "project"],
      io()
    );
    await mcpCommand(
      ["add", "web", "--url", "https://mcp.example/mcp", "--auth-token-env", "WEB_TOKEN", "--header", "X-Tenant=acme-secret", "--scope", "project"],
      io()
    );
    await mcpCommand(["disable", "web", "--scope", "project"], io());

    out.length = 0;
    expect(await mcpCommand(["list", "--json", "--scope", "project"], io())).toBe(0);
    const text = out.join("");
    const parsed = JSON.parse(text) as {
      protocol: string;
      scope: string;
      total: number;
      servers: Array<Record<string, unknown>>;
      safety: { secretValuesPrinted: boolean; serverAutoStart: boolean };
    };
    expect(parsed.protocol).toBe("omega-mcp-list/v1");
    expect(parsed.scope).toBe("project");
    expect(parsed.total).toBe(2);
    expect(parsed.servers).toEqual([
      expect.objectContaining({ name: "fs", transport: "stdio", command: "npx", envKeys: ["FS_TOKEN"], trusted: true, enabled: true }),
      expect.objectContaining({ name: "web", transport: "http", url: "https://mcp.example/mcp", authTokenEnv: "WEB_TOKEN", headerNames: ["X-Tenant"], trusted: false, enabled: false })
    ]);
    expect(parsed.safety).toEqual({ secretValuesPrinted: false, serverAutoStart: false });
    // env/header VALUES stay out of the listing (key names only).
    expect(text).not.toContain("super-secret-value");
    expect(text).not.toContain("acme-secret");
  });

  it("get --json emits omega-mcp-get/v1 (found + not-found shapes, honest exit codes)", async () => {
    await mcpCommand(["add", "a", "cmd-a", "--scope", "project"], io());

    out.length = 0;
    expect(await mcpCommand(["get", "a", "--json", "--scope", "project"], io())).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({
      protocol: "omega-mcp-get/v1",
      scope: "project",
      found: true,
      server: { name: "a", command: "cmd-a" }
    });

    out.length = 0;
    expect(await mcpCommand(["get", "nope", "--json", "--scope", "project"], io())).toBe(1);
    expect(JSON.parse(out.join(""))).toMatchObject({ protocol: "omega-mcp-get/v1", found: false, name: "nope" });
  });

  it("remove --json emits omega-mcp-remove/v1 and actually removes; not-found stays exit 1", async () => {
    await mcpCommand(["add", "a", "cmd-a", "--scope", "project"], io());
    await mcpCommand(["add", "b", "cmd-b", "--scope", "project"], io());

    out.length = 0;
    expect(await mcpCommand(["remove", "a", "--json", "--scope", "project"], io())).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({
      protocol: "omega-mcp-remove/v1",
      scope: "project",
      name: "a",
      removed: true,
      remaining: 1
    });
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers.map((s: { name: string }) => s.name)).toEqual(["b"]);

    out.length = 0;
    expect(await mcpCommand(["remove", "ghost", "--json", "--scope", "project"], io())).toBe(1);
    expect(JSON.parse(out.join(""))).toMatchObject({ protocol: "omega-mcp-remove/v1", name: "ghost", removed: false });
  });

  it("fails CLOSED on unknown flags on EVERY verb (list/get/remove/enable/disable)", async () => {
    await mcpCommand(["add", "a", "cmd-a", "--scope", "project"], io());

    for (const argv of [
      ["list", "--jsn", "--scope", "project"],
      ["get", "a", "--verbose", "--scope", "project"],
      ["remove", "a", "--force", "--scope", "project"],
      ["enable", "a", "--json", "--scope", "project"],
      ["disable", "a", "--now", "--scope", "project"]
    ]) {
      out.length = 0;
      expect(await mcpCommand(argv, io()), argv.join(" ")).toBe(2);
      const text = out.join("");
      expect(text, argv.join(" ")).toContain(argv[1] === "a" ? argv[2]! : argv[1]!); // names the offending flag
      expect(text, argv.join(" ")).toContain("Supported flags:");
    }
    // Nothing was mutated by the rejected remove/disable: the server is still there and enabled.
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers).toEqual([{ name: "a", command: "cmd-a" }]);
  });

  it("project-scope add warns at write time that the loader never auto-spawns it (safety floor)", async () => {
    expect(await mcpCommand(["add", "proj", "cmd-p", "--scope", "project"], io())).toBe(0);
    const text = out.join("");
    expect(text).toContain("Added MCP server 'proj' (project scope");
    expect(text).toContain("note: project-scope servers never auto-load (safety floor) — copy to user scope to run them.");
    // The dead-on-arrival claim is gone from project scope…
    expect(text).not.toContain("Run 'omega chat' to use its tools.");
    // …and add-json gets the same warning.
    out.length = 0;
    expect(await mcpCommand(["add-json", "pj", '{"command":"node"}', "--scope", "project"], io())).toBe(0);
    expect(out.join("")).toContain("note: project-scope servers never auto-load (safety floor)");
  });

  it("user-scope add keeps the true next step and no scope warning", async () => {
    const env = { OMEGA_HOME: path.join(dir, "omega-home") } as NodeJS.ProcessEnv;
    out.length = 0;
    expect(await mcpCommand(["add", "usr", "cmd-u"], { cwd: dir, env, stdout: (t) => out.push(t) })).toBe(0);
    const text = out.join("");
    expect(text).toContain("Run 'omega chat' to use its tools.");
    expect(text).not.toContain("never auto-load");
  });

  it("plain-text verbs are unchanged when --json is absent", async () => {
    await mcpCommand(["add", "a", "cmd-a", "--scope", "project"], io());
    out.length = 0;
    expect(await mcpCommand(["list", "--scope", "project"], io())).toBe(0);
    expect(out.join("")).toContain("MCP servers (project scope):");
    out.length = 0;
    expect(await mcpCommand(["get", "a", "--scope", "project"], io())).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ name: "a", command: "cmd-a" });
  });

  it("rejected unknown flags never create the config file", async () => {
    expect(await mcpCommand(["list", "--frobnicate", "--scope", "project"], io())).toBe(2);
    await expect(access(cfg())).rejects.toThrow();
  });
});
