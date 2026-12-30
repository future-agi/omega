import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { createProfilesSlashCommand, runProfilesCommand } from "./profile-surface.js";
import { createProfile, loadProfileRegistry, profileConnectStore, verifyProfileExport } from "./profiles.js";
import { safeTuiText } from "./tui/error-safety.js";
import type { ChatCommandIo } from "./types.js";

let home: string;
let env: NodeJS.ProcessEnv;
let io: ChatCommandIo;
const now = () => new Date("2026-07-05T12:00:00.000Z");

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-profile-surface-"));
  env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  io = { env };
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function run(line: string, json = false): Promise<string> {
  return runProfilesCommand({ io, json, now }, line);
}

describe("/profiles list", () => {
  it("shows the default operator with the active marker and the sub-commands", async () => {
    const out = await run("/profiles");
    expect(out).toContain("● default  (operator)");
    expect(out).toContain("/profiles new <name>");
    expect(out).toContain("/profiles export <name>");
  });

  it("--json emits an inspectable receipt", async () => {
    createProfile({ name: "alpha", env, now });
    const parsed = JSON.parse(await run("/profiles", true));
    expect(parsed.profiles.protocol).toBe("omega-chat-profiles/v0");
    expect(parsed.profiles.active).toBe("default");
    expect(parsed.profiles.profiles.map((p: { name: string }) => p.name)).toEqual(["default", "alpha"]);
  });
});

describe("/profiles connection credential audiences", () => {
  it("sets, shows and clears both paths without printing either bearer", async () => {
    createProfile({ name: "work", env });
    const tokenFile = path.join(home, "studio key"), controlPlaneTokenFile = path.join(home, "deploy key");
    writeFileSync(tokenFile, "studio-fixture-value", { mode: 0o600 });
    writeFileSync(controlPlaneTokenFile, "deploy-fixture-value", { mode: 0o600 });
    const set = await run(`/profiles connection set work --token-file "${tokenFile}" --control-plane-token-file "${controlPlaneTokenFile}"`, true);
    expect(JSON.parse(set).profiles.connection).toEqual({ tokenFile, controlPlaneTokenFile });
    const shown = await run("/profiles connection show work");
    expect(shown).toContain(`tokenFile: ${tokenFile}`);
    expect(shown).toContain(`controlPlaneTokenFile: ${controlPlaneTokenFile}`);
    expect(set + shown).not.toContain("studio-fixture-value");
    expect(set + shown).not.toContain("deploy-fixture-value");
    expect(await run("/profiles connection clear work")).toContain("cleared");
    expect(JSON.parse(await run("/profiles connection show work", true)).profiles.connection).toBeNull();
  });
});

describe("/profiles new", () => {
  it("creates an isolated tenant and reports its namespace + budget", async () => {
    const out = await run("/profiles new work --tokens 100000 --usd 5 --label \"Client work\"");
    expect(out).toContain('Created profile "work" (tenant).');
    expect(out).toContain(path.join(home, "profiles", "work"));
    expect(out).toContain("100,000 tokens");
    expect(out).toContain("$5");
    const registry = loadProfileRegistry(env);
    expect(registry.profiles[0]?.name).toBe("work");
    expect(registry.profiles[0]?.label).toBe("Client work");
    expect(registry.profiles[0]?.budget).toEqual({ tokenBudget: 100_000, costBudgetUsd: 5 });
  });

  it("reports an error for a missing name", async () => {
    expect(await run("/profiles new")).toContain("usage: /profiles new");
  });

  it("surfaces a duplicate as a rendered error, not a throw", async () => {
    await run("/profiles new work");
    expect(await run("/profiles new work")).toContain("already exists");
  });
});

describe("/profiles use", () => {
  it("persists the active pointer and says it takes effect next launch", async () => {
    await run("/profiles new work");
    const out = await run("/profiles use work");
    expect(out).toContain('Active profile set to "work".');
    expect(out).toContain("NEXT launch");
    expect(out).toContain("OMEGA_PROFILE=work");
    expect(loadProfileRegistry(env).activeName).toBe("work");
  });

  it("warns when the env override differs from the saved pointer", async () => {
    await run("/profiles new work");
    const overriddenIo: ChatCommandIo = { env: { OMEGA_HOME: home, OMEGA_PROFILE: "other" } as NodeJS.ProcessEnv };
    const out = await runProfilesCommand({ io: overriddenIo, json: false, now }, "/profiles use work");
    expect(out).toContain("overrides the saved pointer");
  });
});

describe("/profiles budget", () => {
  it("updates and clears the budget", async () => {
    await run("/profiles new work");
    expect(await run("/profiles budget work --tokens 20000")).toContain("20,000 tokens");
    expect(await run("/profiles budget work")).toContain("uncapped");
    expect(loadProfileRegistry(env).profiles[0]?.budget).toBeUndefined();
  });
});

describe("/profiles export", () => {
  it("prints a signed, secret-free export that verifies on this machine", async () => {
    createProfile({ name: "alpha", env, now });
    await profileConnectStore(env, "alpha").setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret("TOP-SECRET", "test"),
    });

    const out = await run("/profiles export alpha");
    expect(out).toContain('Signed export — profile "alpha" (HMAC-SHA256)');
    expect(out).toContain("anthropic (apiKey)");
    expect(out).not.toContain("TOP-SECRET");

    // the embedded JSON receipt verifies against the machine key
    const receiptLine = out.trim().split("\n").at(-1)!;
    const signed = JSON.parse(receiptLine).profiles.export;
    expect(verifyProfileExport(signed, env)).toBe(true);
    expect(JSON.stringify(signed)).not.toContain("TOP-SECRET");
  });

  // OMEGA-QA-035 — the transcript's redaction pass rewrote the payload AFTER it was signed
  // (`"tokenBudget=[redacted],`, `"credentials=[redacted],`), so what the operator could copy was
  // neither valid JSON nor the document the signature covered. The displayed payload must BE the
  // signed one.
  it("the payload the operator sees is byte-for-byte the payload that was signed", async () => {
    createProfile({ name: "alpha", env, now, budget: { tokenBudget: 1000, costBudgetUsd: 1.5 } });
    await profileConnectStore(env, "alpha").setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret("TOP-SECRET", "test"),
    });
    const out = await run("/profiles export alpha");

    const displayed = safeTuiText(out).trim().split("\n").at(-1)!;
    const shown = JSON.parse(displayed).profiles.export;
    expect(verifyProfileExport(shown, env)).toBe(true);
    expect(displayed).toContain('"tokenBudget"');
    expect(displayed).not.toContain("[redacted]");
    expect(displayed).not.toContain("TOP-SECRET");
  });

  it("--json export survives the transcript's redaction pass and still verifies", async () => {
    createProfile({ name: "alpha", env, now, budget: { tokenBudget: 1000, costBudgetUsd: 1.5 } });
    const shown = JSON.parse(safeTuiText(await run("/profiles export alpha", true))).profiles.export;
    expect(verifyProfileExport(shown, env)).toBe(true);
    expect(shown.manifest.budget).toEqual({ tokenBudget: 1000, costBudgetUsd: 1.5 });
  });

  it("--json export is a pure receipt with no secret material", async () => {
    createProfile({ name: "alpha", env, now });
    const parsed = JSON.parse(await run("/profiles export alpha", true));
    expect(parsed.profiles.action).toBe("export");
    expect(verifyProfileExport(parsed.profiles.export, env)).toBe(true);
  });
});

describe("routing + wiring", () => {
  it("renders an error for an unknown sub-command", async () => {
    expect(await run("/profiles wat")).toContain('unknown sub-command "wat"');
  });

  it("the slash command writes its output to stdout", async () => {
    const buffer: string[] = [];
    const stdoutIo: ChatCommandIo = {
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      stdout: {
        write(value: string): boolean {
          buffer.push(value);
          return true;
        },
      },
    };
    const command = createProfilesSlashCommand({ io: stdoutIo, json: false, now });
    expect(command.name).toBe("/profiles");
    await command.run("/profiles", undefined as never);
    expect(buffer.join("")).toContain("Profiles (tenants)");
  });
});

describe("/profiles connection usage survives the TUI masker (sl-B5)", () => {
  it("keeps the flag placeholders and the note readable", async () => {
    const shown = safeTuiText(await run("/profiles connection"));
    expect(shown).toContain("[--token-file <absolute-path>]");
    expect(shown).toContain("[--control-plane-token-file <absolute-path>]");
    expect(shown).not.toContain("[redacted]");
  });
});
