/** `omega doctor` on `mcpServers` written as the map from a name to its settings that other tools use. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctorCommand } from "./doctor-command.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-doctor-map-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function doctor() {
  const workspace = path.join(home, "work");
  mkdirSync(workspace, { recursive: true });
  let out = "";
  const code = await runDoctorCommand(["--json"], {
    env: { OMEGA_HOME: home, PATH: "", OMEGA_DOCTOR_BROWSER_PROBE: "off" },
    workspace,
    stdout: {
      write: (text: string) => {
        out += text;
        return true;
      },
    },
  });
  const { checks } = JSON.parse(out) as {
    checks: { id: string; status: string; measured: string }[];
  };
  const row = (id: string) => checks.find((check) => check.id === id);
  return { code, config: row("user-config"), servers: row("mcp-config") };
}
const save = (settings: unknown) =>
  writeFileSync(path.join(home, "config.json"), JSON.stringify(settings));

describe("omega doctor with mcpServers as a map", () => {
  const mcpServers = {
    notes: { command: process.execPath },
    docs: { url: "https://docs.example/mcp" },
  };

  it.each([
    ["at the top", { mcpServers }],
    ["under chat", { chat: { mcpServers } }],
  ])("finds nothing wrong with the file (%s)", async (_name, settings) => {
    save(settings);
    const { code, config, servers } = await doctor();
    expect(config).toMatchObject({ status: "ok", measured: "parses" });
    expect(servers?.measured).toContain("2 server(s) configured");
    expect(code).toBe(0);
  });

  it("still names a value that is neither a list nor a map", async () => {
    save({ mcpServers: "npx" });
    const { code, config } = await doctor();
    expect(config).toMatchObject({
      status: "fail",
      measured: "invalid field types: mcpServers (expected a list or a map of servers)",
    });
    expect(code).toBe(1);
  });
});
