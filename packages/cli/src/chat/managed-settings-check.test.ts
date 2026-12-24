import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { runDoctorCommand } from "../doctor/doctor-command.js";
import { managedSettingsFindings } from "./managed-settings-check.js";
import { loadManagedSettings, setManagedSettingsSystemPathForTests } from "./managed-settings.js";

vi.setConfig({ testTimeout: 30_000 }); // whole chat starts

let dir: string;
let file: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "omega-managed-check-"));
  file = path.join(dir, "managed.json");
  mkdirSync(path.join(dir, ".omega"));
  env = {
    PATH: "",
    HOME: dir,
    OMEGA_HOME: path.join(dir, ".omega"),
    OMEGA_DOCTOR_BROWSER_PROBE: "off",
  };
  setManagedSettingsSystemPathForTests(file, process.getuid?.() ?? 0);
});

afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const write = (settings: unknown): void => writeFileSync(file, JSON.stringify(settings));
const texts = (settings: unknown): readonly string[] => {
  write(settings);
  return managedSettingsFindings(loadManagedSettings(env)).map(({ text }) => text);
};

/** What a one-line chat says while these settings are in place. */
async function chat(args: readonly string[] = []) {
  let out = "";
  let calls = 0;
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk).trimEnd());
    return true;
  });
  const code = await chatCommand([...args, "say hi"], {
    env,
    workspace: dir,
    provider: {
      id: "stub",
      supports: ["text"],
      generate: async () => {
        calls += 1;
        return { content: "ok", toolCalls: [] };
      },
    },
    stdout: { write: (chunk: string) => ((out += chunk), true) },
  }).finally(() => spy.mockRestore());
  return { code, calls, out, managed: lines.filter((line) => line.includes("managed settings")) };
}

describe("a key of the managed settings that is not read", () => {
  it.each<[string, unknown, string]>([
    ["a rule as text", { tools: { deny: "x" } }, "tools.deny is not a list"],
    ["servers that are blocked", { tools: { blockedServers: ["x"] } }, '"blockedServers" in tools'],
    ["tools that are off", { tools: { disabledTools: ["x"] } }, '"disabledTools" in tools'],
    ["a list under a neutral word", { tools: { servers: ["x"] } }, 'the list "servers" in tools'],
    ["an allowlist", { tools: { allowlist: ["x"] } }, 'the list "allowlist" in tools'],
    ["a rule outside tools", { deny: ["x"] }, '"deny" is not read there (write it as deny inside'],
    ["tools as a list", { tools: ["x"] }, '"tools" is not a key Omega reads, or has a value'],
    ["an unknown key", { limits: { turns: 5 } }, '"limits" is not a key Omega reads'],
    [
      "a list of a block as text",
      { models: { denylist: "gpt-*" } },
      "models.denylist is not a key",
    ],
    [
      "a switch as text",
      { modes: { disableBypassMode: "true" } },
      "modes.disableBypassMode is not",
    ],
    ["an unknown word", { sandbox: { confineShell: "on" } }, "sandbox.confineShell is not a key"],
    [
      "a telemetry switch with a wrong name",
      { telemetry: { enabledd: false } },
      "telemetry.enabledd is not a key Omega reads",
    ],
    ["telemetry with another word", { telemetry: { disabled: true } }, "telemetry.disabled is not"],
    ["a switch that is false", { modes: { allowBypassMode: false } }, "modes.allowBypassMode is"],
    ["a wrong key that is false", { allowHooks: false }, '"allowHooks" is not a key Omega reads'],
    [
      "a mode Omega does not have",
      { modes: { allowedModes: ["plan", "readonly"] } },
      'modes.allowedModes has items that are not read ("readonly"), so they are NOT in force',
    ],
    [
      "transports, more than three",
      { mcp: { allowedTransports: ["ws", "http", 7, "tcp", "udp", "a\n"] } },
      'mcp.allowedTransports has items that are not read ("ws", 7, "tcp" and 2 more), so they',
    ],
    [
      "a list under its second name",
      { auth: { allowedMethods: ["api-key", "password"] } },
      'auth.allowedMethods has items that are not read ("password")',
    ],
    [
      "a server that is a text, without the text",
      { mcp: { servers: ["https://user:key@x.dev"] } },
      "mcp.servers has items that are not objects, so they are NOT in force",
    ],
    [
      "a key with a line break and an escape sequence",
      { tools: { "deny\n\u001b[2Kx": ["y"] } },
      '"deny\\u000a\\u001b[2Kx" in tools is not read',
    ],
    [
      "a profile without a mode",
      { permissionProfiles: { corp: { tools: { deny: ["x"] } } } },
      'permission profile "corp" has invalid mode',
    ],
    [
      "a rule of a profile",
      { permissionProfiles: { corp: { mode: "plan", tools: { denny: ["x"] } } } },
      'permission profile "corp": "denny" in tools is not read (write it as deny)',
    ],
    [
      "confinement of a profile",
      { permissionProfiles: { corp: { mode: "plan", confineShell: "required" } } },
      "(take it out, and set sandbox.confineShell in the managed settings)",
    ],
  ])("is named once: %s", (_what, settings, text) => {
    const found = texts(settings);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(text);
    expect(found[0]).toContain("NOT in force");
  });

  it("is not made of a place that was left open", () => {
    expect(
      texts({
        telemetry: { enabled: false, posthogHost: "https://x.dev", note: "off for all", host: "" },
        mcp: { servers: [{ name: "a", command: "b" }, null], allowlist: [" a ", ""] },
        auth: { forceOrgId: "", allowedOrgs: null },
        tools: {},
        permissionProfiles: {},
      }),
    ).toEqual([]);
  });

  it("is not made of a key that is read, a remark or an empty value", () => {
    expect(
      texts({
        $schema: "x",
        version: 1,
        comment: "x",
        disableHooks: false,
        allowManagedHooksOnly: true,
        hooks: {},
        defaultPermissionProfile: "corp",
        tools: { deny: ["a"], ask: ["b"], allow: ["c"], note: "x" },
        mcp: {
          allowlist: ["a"],
          denylist: [],
          allowedTransports: ["http"],
          allowManagedOnly: true,
          servers: [],
          pinSurface: true,
        },
        auth: {
          forceLoginMethod: "api-key",
          allowedMethods: ["api-key"],
          forceOrgId: "o",
          allowedOrgs: ["o"],
          allowedProviders: ["p"],
        },
        models: { allowlist: ["a"], denylist: ["b"], defaultModel: "a" },
        modes: {
          disableBypassMode: true,
          disableFullAccessMode: true,
          disableAutoMode: false,
          disableAutoEditMode: false,
          allowedModes: ["plan"],
          defaultMode: "plan",
          defaultProfile: "corp",
        },
        sandbox: {
          confineShell: "auto",
          confineMcp: false,
          network: "allowlist",
          egressAllowlist: ["x.dev"],
          disableAllowRead: true,
        },
        telemetry: true,
        permissionProfiles: {
          corp: {
            mode: "plan",
            description: "x",
            sandboxNetwork: "off",
            egressAllowlist: [],
            tools: { deny: ["a"] },
          },
        },
      }),
    ).toEqual([]);
  });

  it("is one line on standard error, and the chat runs with the rest in force", async () => {
    write({ tools: { deny: "x", blockedServers: ["y"] }, sandbox: { network: "offf" } });
    const { code, calls, managed } = await chat();
    expect({ code, calls }).toEqual({ code: 0, calls: 1 });
    expect(managed).toEqual([
      expect.stringContaining(
        `omega chat: managed settings in ${file}: sandbox.network is not full`,
      ),
      `omega chat: managed settings in ${file}: tools.deny is not a list, as in "deny": ["terminal_exec"], so it is NOT in force`,
      `omega chat: managed settings in ${file}: "blockedServers" in tools is not read (write it as deny), so it is NOT in force`,
    ]);
    write({ tools: { blockedServers: ["y"] }, modes: { disableBypassMode: true } });
    const refused = await chat(["--full-access"]);
    expect(refused).toMatchObject({ code: 2, calls: 0 });
    expect(refused.out).toContain("Blocked by managed settings");
  });

  it("changes nothing in the output of --json", async () => {
    const shape = async (settings: unknown) => {
      write(settings);
      const { code, out, managed } = await chat(["--json"]);
      const lines = out.trim().split("\n");
      const last = JSON.parse(lines.at(-1) ?? "") as object;
      return { code, lines: lines.length, keys: Object.keys(last), said: managed.length, out };
    };
    const right = await shape({ tools: { deny: ["x"] } });
    const wrong = await shape({ tools: { deny: "x" } });
    expect(right.said).toBe(0);
    expect(wrong).toMatchObject({ code: 0, lines: right.lines, keys: right.keys, said: 1 });
    expect(wrong.out).not.toContain("NOT in force");
  });

  it("is a finding of omega doctor, which names the file and keeps its exit code", async () => {
    const doctor = async (settings: unknown) => {
      write(settings);
      let out = "";
      const code = await runDoctorCommand([], {
        env,
        workspace: dir,
        stdout: { write: (text: string) => ((out += text), true) },
      });
      return { code, row: out.split("\n").find((line) => line.includes("managed settings ·")) };
    };
    const right = await doctor({ tools: { deny: ["x"] } });
    const wrong = await doctor({ tools: { deny: "x", servers: ["y"] } });
    expect(right.row).toBeUndefined();
    expect(wrong.code).toBe(right.code);
    expect(wrong.row).toContain(`${file}: tools.deny is not a list`);
    expect(wrong.row).toContain('the list "servers" in tools is NOT in force');
    expect(wrong.row).toContain("fix: an administrator corrects the file");
  });
});
