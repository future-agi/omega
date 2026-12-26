import { describe, expect, it } from "vitest";
import { VENDOR_PROFILES } from "../connect/backend.js";
import {
  DOCTOR_CHECK_IDS,
  DOCTOR_GROUPS,
  NODE_FLOOR,
  checkBackendVendor,
  checkChatBackend,
  checkChatConfigFile,
  checkCredentials,
  checkWebFetchProvider,
  checkMcpCommands,
  checkMcpConfig,
  checkMcpPlaceholders,
  checkNodeVersion,
  checkWindowsPrerequisites,
  checkUpdateCache,
  checkUserConfigFile,
  runDoctorChecks,
  vendorDefaultModel,
  type DoctorContext
} from "./checks.js";

describe("checkNodeVersion (floor 22.18.0, matching the installer)", () => {
  it("ok at/above the floor", () => {
    expect(checkNodeVersion("v22.18.0").status).toBe("ok");
    expect(checkNodeVersion("v22.20.1").status).toBe("ok");
    expect(checkNodeVersion("v23.1.0").status).toBe("ok");
  });
  it("fails below 22.18.0, in the same major too", () => {
    for (const version of ["v22.17.0", "v22.17.9", "v22.13.0", "v20.11.0"]) {
      const r = checkNodeVersion(version);
      expect(r.status, version).toBe("fail");
      expect(r.expected).toBe("≥ v22.18.0, the installer's floor");
      expect(r.fixCommand).toBe("nvm install 22");
    }
    expect(NODE_FLOOR).toBe("22.18.0");
  });
  it("warns on an unparseable version", () => {
    expect(checkNodeVersion("weird").status).toBe("warn");
  });
});

describe("checkWindowsPrerequisites", () => {
  const bash = { executable: "bash" };
  const noBash = { error: "bash was not found", fixHint: "install Git for Windows" };
  it("has no row away from Windows", () => {
    for (const platform of ["linux", "darwin", undefined] as const) expect(checkWindowsPrerequisites(platform, () => false, noBash)).toBeUndefined();
  });
  it("passes when git is on PATH and chat finds a bash, on PATH or not", () => {
    const row = checkWindowsPrerequisites("win32", (command) => command === "git", bash);
    expect(row).toMatchObject({ status: "ok", measured: "Git and bash found" });
  });
  it("warns, and does not fail, when chat finds no bash", () => {
    const row = checkWindowsPrerequisites("win32", (command) => command === "git", noBash);
    expect(row).toMatchObject({ status: "warn", measured: "bash was not found, so chat cannot run command lines", fixHint: "install Git for Windows" });
  });
  it("warns when git, or both, are missing", () => {
    expect(checkWindowsPrerequisites("win32", () => false, bash)).toMatchObject({ status: "warn", measured: "Git is not on PATH" });
    const none = checkWindowsPrerequisites("win32", () => false, noBash);
    expect(none?.status).toBe("warn");
    expect(none?.measured).toContain("Git is not on PATH either");
  });
  it("reports the shell that OMEGA_SHELL names instead of bash", () => {
    const executable = "D:\\tools\\bash.exe";
    expect(checkWindowsPrerequisites("win32", (command) => command === "git", { executable })).toMatchObject({ status: "ok", measured: `Git and ${executable} found` });
    expect(checkWindowsPrerequisites("win32", () => false, { executable })).toMatchObject({ status: "warn", measured: "Git is not on PATH" });
    const refused = checkWindowsPrerequisites("win32", () => true, { error: "OMEGA_SHELL is pwsh, which is not bash or zsh", fixHint: "unset OMEGA_SHELL" });
    expect(refused).toMatchObject({ status: "warn", measured: "OMEGA_SHELL is pwsh, which is not bash or zsh, so chat cannot run command lines", fixHint: "unset OMEGA_SHELL" });
  });
});

describe("checkUpdateCache (update-cache sanity)", () => {
  it("ok when the cache does not exist yet", () => {
    expect(checkUpdateCache({ exists: false }, 1000).status).toBe("ok");
  });
  it("warns on an unreadable cache with a real repair command", () => {
    const r = checkUpdateCache({ exists: true, parseError: "Unexpected token" }, 1000);
    expect(r.status).toBe("warn");
    expect(r.fixCommand).toBe("omega update --check");
  });
  it("warns when lastCheck is in the future (clock skew)", () => {
    const now = 1_000_000_000;
    const r = checkUpdateCache({ exists: true, parsed: { lastCheck: now + 3_600_000 } }, now);
    expect(r.status).toBe("warn");
    expect(r.measured).toContain("future");
  });
  it("warns when behind is not a count", () => {
    expect(checkUpdateCache({ exists: true, parsed: { lastCheck: 1, behind: -3 } }, 1000).status).toBe("warn");
    expect(checkUpdateCache({ exists: true, parsed: { lastCheck: 1, behind: "many" } }, 1000).status).toBe("warn");
  });
  it("ok with a sane cache, measuring recency", () => {
    const now = 10 * 3_600_000;
    const r = checkUpdateCache({ exists: true, parsed: { lastCheck: now - 2 * 3_600_000, behind: 0 } }, now);
    expect(r.status).toBe("ok");
    expect(r.measured).toContain("2h ago");
  });
  it("does not count a try that got no answer as a check, and says why with advice", () => {
    const now = 10 * 3_600_000;
    const row = (notChecked: object) => checkUpdateCache({ exists: true, parsed: { lastCheck: now, notChecked } }, now);
    const never = row({ why: "no-branch" });
    expect(never).toMatchObject({ status: "ok", measured: "never checked · the last try could not check: the source checkout is not on a branch" });
    expect(never.fixHint).toContain("git switch main");
    const later = row({ why: "unreachable", last: now - 3 * 3_600_000 });
    expect(later).toMatchObject({ measured: "checked 3h ago · the last try could not check: the update server gave no usable answer", fixCommand: "omega update --check" });
    expect(row({ why: "written by a later omega" }).measured).toBe("checked just now");
  });
});

describe("checkCredentials", () => {
  it("warns when nothing is connected, pointing at omega login", () => {
    const r = checkCredentials([]);
    expect(r.status).toBe("warn");
    expect(r.fixCommand).toBe("omega login");
  });
  it("ok when a vendor's key is found, saying the key is not checked with the vendor and how to check it", () => {
    const r = checkCredentials(["anthropic"]);
    expect(r.status).toBe("ok");
    expect(r.measured).toBe("key found: anthropic, not checked with anthropic. Check it: omega provider check anthropic/claude-opus-5-6 --live");
    expect(r.measured).not.toContain("connected");
  });
  it("an env-var key reads as found, not connected", () => {
    expect(checkCredentials([], ["openai"]).measured).toBe(
      "key found: openai (API-key env var, not stored), not checked with openai. Check it: omega provider check openai/gpt-6.2-sol --live"
    );
  });
  it("fails when a secondary credential store cannot be read", () => {
    const result = checkCredentials([], [], undefined, [{
      path: "/tmp/providers.json",
      file: { exists: true, parseError: "invalid JSON" }
    }]);
    expect(result.status).toBe("fail");
    expect(result.measured).toContain("/tmp/providers.json");
    expect(result.fixCommand).toBe("omega login");
  });
  it("two vendors: not checked with either, and the check names the first one --live checks", () => {
    expect(checkCredentials(["google", "anthropic"]).measured).toBe(
      "key found: google, anthropic, not checked with the vendors. Check one: omega provider check anthropic/claude-opus-5-6 --live"
    );
  });
  it("a vendor --live does not check: not checked, and no --live command", () => {
    expect(checkCredentials(["google"]).measured).toBe("key found: google, not checked with google");
  });
});

describe("checkChatBackend (the echo trap, derived from VENDOR_PROFILES)", () => {
  it("ok when no config", () => {
    expect(checkChatBackend(undefined, "anthropic").status).toBe("ok");
  });
  it("ok when the backend is a real vendor", () => {
    expect(checkChatBackend({ backend: "anthropic", model: "claude-opus-4-8" }, "anthropic").status).toBe("ok");
  });
  it("warns (no fix) when echo + nothing connected", () => {
    const r = checkChatBackend({ backend: "echo", model: "echo" }, undefined);
    expect(r.status).toBe("warn");
    expect(r.fix).toBeUndefined();
    expect(r.fixCommand).toBe("omega login");
  });
  it("warns WITH a fix when echo but a vendor IS connected — the fix names the CURRENT default and carries NO model id", () => {
    const r = checkChatBackend({ backend: "echo", model: "echo" }, "anthropic");
    expect(r.status).toBe("warn");
    expect(r.fix).toEqual({
      description: `point the chat default at anthropic (currently ${VENDOR_PROFILES.anthropic.defaultModel})`,
      kind: "set-chat-backend",
      vendor: "anthropic"
    });
    expect(Object.keys(r.fix ?? {})).not.toContain("model"); // derived at write time, never carried
  });
  it("no fix descriptor for a vendor VENDOR_PROFILES doesn't know", () => {
    const r = checkChatBackend({ backend: "echo" }, "not-a-vendor");
    expect(r.status).toBe("warn");
    expect(r.fix).toBeUndefined();
  });
  it("vendorDefaultModel derives from VENDOR_PROFILES at call time", () => {
    expect(vendorDefaultModel("google")).toBe(VENDOR_PROFILES.google.defaultModel);
    expect(vendorDefaultModel("nope")).toBeUndefined();
  });
});

describe("checkBackendVendor", () => {
  it("ok for defaults, built-ins, and known vendors/aliases", () => {
    expect(checkBackendVendor(undefined).status).toBe("ok");
    expect(checkBackendVendor({ backend: "echo" }).status).toBe("ok");
    expect(checkBackendVendor({ backend: "claude" }).measured).toContain("claude → anthropic");
  });
  it("ok for the vertex built-in (not a Connect vendor, but a real backend)", () => {
    const r = checkBackendVendor({ backend: "vertex" });
    expect(r.status).toBe("ok");
    expect(r.measured).toBe("vertex (built-in)");
    expect(r.expected).toContain("vertex");
  });
  it("warns on a vendor Connect doesn't know", () => {
    const r = checkBackendVendor({ backend: "acme-ai" });
    expect(r.status).toBe("warn");
    expect(r.expected).toContain("anthropic");
  });
});

describe("MCP checks", () => {
  it("mcp-config: ok when none configured", () => {
    expect(checkMcpConfig({ projectDeclared: 0 }).status).toBe("ok");
  });
  it("mcp-config: fails on entries missing name or command/url", () => {
    const r = checkMcpConfig({ entries: [{ name: "good", command: "server" }, { command: "no-name" }], projectDeclared: 0 });
    expect(r.status).toBe("fail");
    expect(r.measured).toContain("1 of 2");
  });
  it("mcp-config: warns when project-scope servers are declared (they never load)", () => {
    const r = checkMcpConfig({ entries: [], projectDeclared: 2 });
    expect(r.status).toBe("warn");
    expect(r.measured).toContain("ignored for safety");
  });
  it("mcp-command: fails naming the stdio command missing from PATH", () => {
    const r = checkMcpCommands([{ name: "fs", command: "mcp-server-filesystem" }], () => false);
    expect(r.status).toBe("fail");
    expect(r.measured).toContain('"fs": command "mcp-server-filesystem" not found on PATH');
  });
  it("mcp-command: ok when every stdio command resolves (url servers spawn nothing)", () => {
    const r = checkMcpCommands([{ name: "fs", command: "node" }, { name: "web", url: "https://example.test/mcp" }], (cmd) => cmd === "node");
    expect(r.status).toBe("ok");
    expect(r.measured).toContain("1 stdio command(s)");
  });
  it("mcp-placeholder: fails on a literal <path> template left in args/command/url/env", () => {
    const r = checkMcpPlaceholders([{ name: "fs", command: "mcp-server-filesystem", args: ["<path>"] }]);
    expect(r.status).toBe("fail");
    expect(r.measured).toContain('"fs" still contains literal "<path>"');
    expect(checkMcpPlaceholders([{ name: "n", command: "srv", env: { TOKEN: "<YOUR_TOKEN>" } }]).status).toBe("fail");
  });
  it("mcp-placeholder: ok on filled-in values", () => {
    expect(checkMcpPlaceholders([{ name: "fs", command: "srv", args: ["/real/path"] }]).status).toBe("ok");
  });
});

describe("project config parse checks", () => {
  it("chat-config: ok when absent, fail when unreadable", () => {
    expect(checkChatConfigFile({ exists: false }).status).toBe("ok");
    const r = checkChatConfigFile({ exists: true, parseError: "Unexpected token x" });
    expect(r.status).toBe("fail");
    expect(r.measured).toContain("unreadable");
  });
  it("user-config: ok when parsed, fail when not an object or when known fields have wrong types (BUG-013)", () => {
    expect(checkUserConfigFile({ exists: true, parsed: {} }).status).toBe("ok");
    expect(checkUserConfigFile({ exists: true, parseError: "not a JSON object" }).status).toBe("fail");
    const bad = checkUserConfigFile({
      exists: true,
      parsed: { defaultModel: 12345, mcpServers: "not-an-object" }
    });
    expect(bad.status).toBe("fail");
    expect(bad.measured).toContain("defaultModel");
    expect(bad.measured).toContain("mcpServers");
  });
});

describe("checkWebFetchProvider", () => {
  it("reports the native reader as the active default", () => {
    const result = checkWebFetchProvider({});
    expect(result.status).toBe("ok");
    expect(result.measured).toBe("active: Native HTTP");
  });

  it("reports Firecrawl when its selected provider has a key", () => {
    const result = checkWebFetchProvider({ OMEGA_FETCH_PROVIDER: "firecrawl", FIRECRAWL_API_KEY: "fixture-key" });
    expect(result.status).toBe("ok");
    expect(result.measured).toBe("active: Firecrawl");
    expect(result.measured).not.toContain("fixture-key");
  });

  it("names the active native fallback when a selected provider is unavailable", () => {
    const result = checkWebFetchProvider({ OMEGA_FETCH_PROVIDER: "firecrawl" });
    expect(result.status).toBe("warn");
    expect(result.measured).toBe("active: Native HTTP — set FIRECRAWL_API_KEY for Firecrawl.");
  });

  it("names an unknown requested provider", () => {
    const result = checkWebFetchProvider({ OMEGA_FETCH_PROVIDER: "made-up" });
    expect(result.status).toBe("warn");
    expect(result.measured).toBe('active: Native HTTP (unknown provider "made-up").');
  });
});

describe("runDoctorChecks (the registry)", () => {
  const ctx: DoctorContext = {
    nodeVersion: "v23.0.0",
    configuredVendors: ["anthropic"],
    chatConfig: { backend: "anthropic", model: "claude-sonnet-4-6" },
    chatConfigFile: { exists: true, parsed: {} },
    userConfigFile: { exists: false },
    updateCacheFile: { exists: false },
    mcp: { projectDeclared: 0 },
    commandOnPath: () => true,
    shell: { executable: "bash" },
    now: 0
  };
  it("emits exactly DOCTOR_CHECK_IDS, in order — the contract both doctors share", () => {
    expect(runDoctorChecks({ ...ctx, platform: "win32" }).map((r) => r.id)).toEqual([...DOCTOR_CHECK_IDS]);
    for (const platform of ["linux", "darwin"] as const) {
      expect(runDoctorChecks({ ...ctx, platform }).map((r) => r.id)).toEqual(DOCTOR_CHECK_IDS.filter((id) => id !== "windows-prerequisites"));
    }
  });
  it("every result belongs to a known group, ordered core→model→mcp→project", () => {
    const groups = runDoctorChecks(ctx).map((r) => r.group);
    expect(new Set(groups).size).toBeLessThanOrEqual(DOCTOR_GROUPS.length);
    const firstIndex = DOCTOR_GROUPS.map((g) => groups.indexOf(g));
    expect([...firstIndex].sort((a, b) => a - b)).toEqual(firstIndex); // group blocks never interleave
    for (const r of runDoctorChecks(ctx)) {
      expect(r.measured.length).toBeGreaterThan(0);
      expect(r.expected.length).toBeGreaterThan(0);
    }
  });
  it("a healthy context yields all-ok", () => {
    expect(runDoctorChecks(ctx).every((r) => r.status === "ok")).toBe(true);
  });
});
