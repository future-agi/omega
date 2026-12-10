import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { ownField, splitLiteral } from "../own-fields.js";
import { createProfilesSlashCommand } from "./profile-surface.js";
import {
  captureProfileRequester,
  createProfile,
  defaultProfileRecord,
  exportProfile,
  getProfile,
  loadProfileRegistry,
  profileConnectStore,
  profilesKeyPath,
  profilesRegistryPath,
  setActiveProfile,
  setProfileBudget,
  type ProfileBudget,
  type ProfileRecord,
  type ProfileRequester,
} from "./profiles.js";

const scratchRoot = fileURLToPath(new URL("../../../../.omega/test-scratch/", import.meta.url));
const now = () => new Date("2026-07-05T12:00:00.000Z");
const alphaBudget = { tokenBudget: 1_000, costBudgetUsd: 1.5 };
const betaBudget = { tokenBudget: 9_000, costBudgetUsd: 9 };
const replacementBudget = { tokenBudget: 20_000, costBudgetUsd: 2 };
const inventory = [{ vendor: "openai", authMode: "apiKey" }];
const protocol = "omega-chat-profiles/v0";
const deniedLines = [
  "/profiles budget beta --tokens 20000 --usd 2",
  "/profiles budget beta",
  "/profiles export beta",
] as const;
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  mkdirSync(scratchRoot, { recursive: true });
  home = mkdtempSync(path.join(scratchRoot, "profile-budget-export-authz-"));
  env = { OMEGA_HOME: home };
  createProfile({ env, name: "alpha", budget: alphaBudget, now });
  createProfile({ env, name: "beta", budget: betaBudget, now });
  for (const name of ["alpha", "beta"]) {
    await profileConnectStore(env, name).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(`fixture-only-${name}-secret`, "test"),
    });
  }
  setActiveProfile(env, "alpha");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function session(json: boolean): (line: string) => Promise<string> {
  const output: string[] = [];
  const command = createProfilesSlashCommand<void>({
    io: { env, stdout: { write(value: string) { output.push(value); return true; } } },
    json,
    now,
  });
  return async (line) => {
    output.length = 0;
    await command.run(line, undefined);
    return output.join("");
  };
}

function receipt(output: string): object {
  // Text exports end in the same JSON receipt emitted by JSON mode.
  const line = splitLiteral(output.trim(), "\n").at(-1);
  if (line === undefined) throw new Error("Missing profile receipt");
  const parsed: unknown = JSON.parse(line);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid receipt");
  const profiles = ownField(parsed, "profiles");
  if (profiles === null || typeof profiles !== "object" || Array.isArray(profiles)) throw new Error("Missing profiles object");
  return profiles;
}

function savedBudget(name: string): unknown {
  const record = getProfile(env, name);
  if (record === undefined) throw new Error("Missing fixture profile");
  return ownField(record, "budget");
}

function registryBytes(): string {
  return readFileSync(profilesRegistryPath(env), "utf8");
}

function expectBudgetOutput(output: string, json: boolean, name: string, cleared = false): void {
  if (json) {
    const parsed = receipt(output);
    expect(parsed).toMatchObject({ protocol, action: "budget", profile: { name, role: "tenant" } });
    const profile = ownField(parsed, "profile");
    expect(profile).toBeTypeOf("object");
    expect(ownField(profile, "budget")).toEqual(cleared ? undefined : replacementBudget);
  } else {
    expect(output).toContain(`Budget for "${name}" updated.`);
    if (cleared) {
      expect(output).toContain("no budget — this profile is uncapped.");
    } else {
      expect(output).toContain("20,000 tokens · $2");
    }
  }
  expect(savedBudget(name)).toEqual(cleared ? undefined : replacementBudget);
}

function expectExportOutput(output: string, json: boolean, name: string, budget: ProfileBudget | undefined): void {
  expect(existsSync(profilesKeyPath(env))).toBe(true);
  const expected = exportProfile({ env, name, requester: defaultProfileRecord(), credentials: inventory, now });
  expect(expected.manifest).toEqual({
    protocol: "omega-profiles/v1",
    name,
    role: "tenant",
    createdAt: now().toISOString(),
    ...(budget === undefined ? {} : { budget }),
    memoryNamespace: path.join("profiles", name, "brain"),
    credentials: inventory,
    exportedAt: now().toISOString(),
  });
  expect(receipt(output)).toEqual({ protocol, action: "export", export: expected });
  if (json) {
    expect(output).toBe(`${JSON.stringify({ profiles: { protocol, action: "export", export: expected } })}\n`);
  } else {
    expect(output).toContain(`Signed export — profile "${name}" (HMAC-SHA256)`);
    expect(output).toContain("credentials (names only, no secrets): openai (apiKey)");
    expect(output).toContain(`signature: ${expected.signature}`);
  }
  for (const target of ["alpha", "beta"]) expect(output).not.toContain(`fixture-only-${target}-secret`);
}

async function switchPointer(run: (line: string) => Promise<string>, next: string): Promise<void> {
  if (next !== "alpha") await run("/profiles use beta");
  if (next === "default") await run("/profiles use default");
  expect(loadProfileRegistry(env).activeName).toBe(next);
  expect(ownField(env, "OMEGA_PROFILE")).toBeUndefined();
}

describe.each([false, true])("budget/export session authority (json=%s)", (json) => {
  describe.each(["alpha", "beta", "default"])("with saved active pointer %s", (next) => {
    it.each(deniedLines)("denies %s on the same captured alpha command", async (line) => {
      expect(ownField(env, "OMEGA_PROFILE")).toBeUndefined();
      const run = session(json);
      await switchPointer(run, next);
      const before = registryBytes();
      const inventoryLoad = vi.spyOn(OmegaConnectStore.prototype, "load");
      const output = await run(line);
      expect(output).toContain("operator role required");
      if (json) expect(receipt(output)).toMatchObject({ protocol, error: expect.any(String) });
      expect(output).not.toContain("fixture-only-beta-secret");
      expect(output).not.toContain("openai");
      expect(output).not.toContain('"signature"');
      expect(registryBytes()).toBe(before);
      expect(savedBudget("alpha")).toEqual(alphaBudget);
      expect(savedBudget("beta")).toEqual(betaBudget);
      expect(inventoryLoad).not.toHaveBeenCalled();
      expect(existsSync(profilesKeyPath(env))).toBe(false);
    });

    it("allows alpha's own budget set/clear and export while authorizing an implicit target", async () => {
      const run = session(json);
      await switchPointer(run, next);
      expectBudgetOutput(await run("/profiles budget alpha --tokens 20000 --usd 2"), json, "alpha");
      const beforeExport = registryBytes();
      expectExportOutput(await run("/profiles export alpha"), json, "alpha", replacementBudget);
      // Omitting the target still selects the saved pointer, without changing session authority.
      const implicit = await run("/profiles export");
      if (next === "alpha") expectExportOutput(implicit, json, "alpha", replacementBudget);
      else expect(implicit).toContain("operator role required");
      expect(registryBytes()).toBe(beforeExport);
      expectBudgetOutput(await run("/profiles budget alpha"), json, "alpha", true);
      const afterClear = registryBytes();
      expectExportOutput(await run("/profiles export alpha"), json, "alpha", undefined);
      expect(registryBytes()).toBe(afterClear);
      expect(savedBudget("beta")).toEqual(betaBudget);
      expect(loadProfileRegistry(env).activeName).toBe(next);
    });
  });

  it.each(["default", "admin"])("preserves operator %s authority across saved pointer switches", async (name) => {
    if (name === "admin") createProfile({ env, name, role: "operator", now });
    setActiveProfile(env, name);
    const run = session(json);
    for (const next of ["alpha", "beta", "default"]) {
      await run(`/profiles use ${next}`);
      expectBudgetOutput(await run("/profiles budget beta --tokens 20000 --usd 2"), json, "beta");
      const beforeExport = registryBytes();
      expectExportOutput(await run("/profiles export beta"), json, "beta", replacementBudget);
      expect(registryBytes()).toBe(beforeExport);
      expectBudgetOutput(await run("/profiles budget beta"), json, "beta", true);
      expectExportOutput(await run("/profiles export beta"), json, "beta", undefined);
      expect(savedBudget("alpha")).toEqual(alphaBudget);
      expect(loadProfileRegistry(env).activeName).toBe(next);
      expect(ownField(env, "OMEGA_PROFILE")).toBeUndefined();
    }
  });

  it("captures before the first command while a new operator session gets independent authority", async () => {
    const runAlpha = session(json);
    setActiveProfile(env, "default");
    const runOperator = session(json);
    const inventoryLoad = vi.spyOn(OmegaConnectStore.prototype, "load");
    const before = registryBytes();
    for (const line of deniedLines) expect(await runAlpha(line)).toContain("operator role required");
    expect(registryBytes()).toBe(before);
    expect(inventoryLoad).not.toHaveBeenCalled();
    expect(existsSync(profilesKeyPath(env))).toBe(false);
    expectBudgetOutput(await runOperator("/profiles budget beta --tokens 20000 --usd 2"), json, "beta");
    expectExportOutput(await runOperator("/profiles export beta"), json, "beta", replacementBudget);
    const keyBefore = readFileSync(profilesKeyPath(env), "utf8");
    inventoryLoad.mockClear();
    expect(await runAlpha("/profiles export beta")).toContain("operator role required");
    expect(inventoryLoad).not.toHaveBeenCalled();
    expect(readFileSync(profilesKeyPath(env), "utf8")).toBe(keyBefore);
  });
});

// A three-argument implementation is assignable here, so the RED suite still typechecks
// before the optional requester parameter lands; runtime assertions require it to be honored.
const setBudgetWithRequester: (
  targetEnv: NodeJS.ProcessEnv, name: string, budget: ProfileBudget, requester?: ProfileRequester
) => ProfileRecord = setProfileBudget;

describe("budget store authorization", () => {
  it.each([replacementBudget, {}])("defaults to the current requester before changing beta (%j)", (budget) => {
    const before = registryBytes();
    expect(() => setProfileBudget(env, "beta", budget)).toThrow("operator role required");
    expect(registryBytes()).toBe(before);
    expect(savedBudget("alpha")).toEqual(alphaBudget);
    expect(savedBudget("beta")).toEqual(betaBudget);
  });

  it.each([replacementBudget, {}])("honors a captured tenant requester after switching to default (%j)", (budget) => {
    const requester = captureProfileRequester(env);
    setActiveProfile(env, "default");
    const before = registryBytes();
    expect(() => setBudgetWithRequester(env, "beta", budget, requester)).toThrow("operator role required");
    expect(registryBytes()).toBe(before);
    expect(savedBudget("beta")).toEqual(betaBudget);
    setBudgetWithRequester(env, "alpha", replacementBudget, requester);
    expect(savedBudget("alpha")).toEqual(replacementBudget);
    setBudgetWithRequester(env, "alpha", {}, requester);
    expect(savedBudget("alpha")).toBeUndefined();
  });

  it("honors a captured operator requester while the saved pointer is a tenant", () => {
    setActiveProfile(env, "default");
    const requester = captureProfileRequester(env);
    setActiveProfile(env, "alpha");
    setBudgetWithRequester(env, "beta", replacementBudget, requester);
    expect(savedBudget("beta")).toEqual(replacementBudget);
    setBudgetWithRequester(env, "beta", {}, requester);
    expect(savedBudget("beta")).toBeUndefined();
    expect(savedBudget("alpha")).toEqual(alphaBudget);
  });
});
