import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownField } from "../own-fields.js";
import { createProfilesSlashCommand } from "./profile-surface.js";
import {
  createProfile, getProfile, loadProfileRegistry, profilesRegistryPath,
  setActiveProfile, setProfileConnection,
} from "./profiles.js";

let home: string;
let env: NodeJS.ProcessEnv;
const alpha = { studioServer: "https://alpha.example.test", controlPlane: "https://alpha-control.example.test" };
const beta = { studioServer: "https://beta.example.test", controlPlane: "https://beta-control.example.test", tokenFile: "/tmp/beta-session-token" };
const replacement = { studioServer: "https://updated.example.test" };
const actions = ["show", "set", "clear"] as const;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-profile-session-"));
  env = { OMEGA_HOME: home };
  createProfile({ env, name: "alpha" });
  createProfile({ env, name: "beta" });
  setProfileConnection(env, "alpha", alpha);
  setProfileConnection(env, "beta", beta);
  setActiveProfile(env, "alpha");
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function session(json = true, targetEnv = env): (line: string) => Promise<string> {
  const output: string[] = [];
  const command = createProfilesSlashCommand<void>({
    io: { env: targetEnv, stdout: { write(value: string) { output.push(value); return true; } } },
    json,
  });
  return async (line) => {
    output.length = 0;
    await command.run(line, undefined);
    return output.join("");
  };
}

function receipt(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid receipt");
  return ownField(parsed, "profiles");
}

function connectionLine(action: typeof actions[number], name = ""): string {
  return `/profiles connection ${action} ${name}${action === "set" ? ` --studio-server ${replacement.studioServer}` : ""}`;
}

function expectNoBetaValues(output: string): void {
  for (const value of Object.values(beta)) expect(output).not.toContain(value);
}

function savedConnection(name: string): unknown {
  const record = getProfile(env, name);
  if (record === undefined) throw new Error("Missing fixture profile");
  return ownField(record, "connection");
}

describe.each([false, true])("connection session authority (json=%s)", (json) => {
  describe.each(["beta", "default"])("after saving active pointer %s", (next) => {
    it.each(actions)("denies explicit beta %s on the same alpha command instance", async (action) => {
      expect(ownField(env, "OMEGA_PROFILE")).toBeUndefined();
      const run = session(json);
      expect(await run("/profiles connection show beta")).toContain("operator role required");
      await run(`/profiles use ${next}`);
      expect(loadProfileRegistry(env).activeName).toBe(next);
      const before = readFileSync(profilesRegistryPath(env), "utf8");
      const output = await run(connectionLine(action, "beta"));
      expect(output).toContain("operator role required");
      expectNoBetaValues(output);
      if (json) expect(receipt(output)).toMatchObject({ error: expect.any(String) });
      expect(readFileSync(profilesRegistryPath(env), "utf8")).toBe(before);
      expect(savedConnection("beta")).toEqual(beta);
      expect(savedConnection("alpha")).toEqual(alpha);
    });

    it.each(actions)("keeps implicit %s on alpha on the same command instance", async (action) => {
      const run = session(json);
      await run(`/profiles use ${next}`);
      const output = await run(connectionLine(action));
      expectNoBetaValues(output);
      const expected = action === "clear" ? undefined : action === "set" ? replacement : alpha;
      if (json) {
        expect(receipt(output)).toMatchObject({ action: `connection-${action}`, name: "alpha", connection: expected ?? null });
      } else {
        expect(output).toContain('Connection for "alpha"');
        if (expected !== undefined) expect(output).toContain(expected.studioServer);
      }
      expect(savedConnection("alpha")).toEqual(expected);
      expect(savedConnection("beta")).toEqual(beta);
      expect(loadProfileRegistry(env).activeName).toBe(next);
    });
  });
});

it.each(["default", "admin"])("preserves a session started as operator %s across pointer switches", async (name) => {
  if (name === "admin") createProfile({ env, name, role: "operator" });
  setActiveProfile(env, name);
  const run = session();
  for (const next of ["alpha", "beta", "default"]) {
    await run(`/profiles use ${next}`);
    expect(receipt(await run("/profiles connection show beta"))).toMatchObject({ name: "beta", connection: beta });
    expect(receipt(await run(connectionLine("set", "beta")))).toMatchObject({ action: "connection-set", connection: replacement });
    expect(receipt(await run("/profiles connection clear beta"))).toMatchObject({ action: "connection-clear", connection: null });
    expect(savedConnection("beta")).toBeUndefined();
    // Restore through the same operator session, not through the store's ambient requester.
    await run(`/profiles connection set beta --studio-server ${beta.studioServer} --control-plane ${beta.controlPlane} --token-file ${beta.tokenFile}`);
    expect(savedConnection("beta")).toEqual(beta);
  }
});

it("captures authority at creation, before the first command, and gives a new session its own requester", async () => {
  const runAlpha = session();
  setActiveProfile(env, "default");
  const runOperator = session();
  expect(await runAlpha("/profiles connection show beta")).toContain("operator role required");
  expect(receipt(await runOperator("/profiles connection show beta"))).toMatchObject({ connection: beta });
  expect(receipt(await runAlpha("/profiles connection show"))).toMatchObject({ name: "alpha", connection: alpha });
});

it("captures an environment override once rather than following later environment mutation", async () => {
  setActiveProfile(env, "default");
  const scoped = { ...env, OMEGA_PROFILE: "alpha" };
  const run = session(true, scoped);
  scoped.OMEGA_PROFILE = "default";
  expect(await run("/profiles connection show beta")).toContain("operator role required");
  expect(receipt(await run("/profiles connection show"))).toMatchObject({ name: "alpha", connection: alpha });
});

it("keeps an unknown starting requester fail-closed after switching to default", async () => {
  const scoped = { ...env, OMEGA_PROFILE: "missing" };
  const run = session(true, scoped);
  scoped.OMEGA_PROFILE = "default";
  await run("/profiles use default");
  const before = readFileSync(profilesRegistryPath(env), "utf8");
  for (const action of actions) {
    const output = await run(connectionLine(action, "beta"));
    expect(output).toContain("operator role required");
    expectNoBetaValues(output);
    expect(receipt(await run(connectionLine(action)))).toMatchObject({ error: expect.any(String) });
  }
  expect(readFileSync(profilesRegistryPath(env), "utf8")).toBe(before);
});
