// AGENTCC_API_KEY is accepted only for that exact name and only on a session key give or forget. Project env, a generic session
// revision, the worker's message without the flag, and the Python child refuse it. A malformed name is refused on paths B and C.
import { describe, expect, it } from "vitest";
import { StudioEnvironment } from "../project/env.js";
import { bridgeChildEnvironment } from "../boundary/bridge-child-environment.js";
import { captureHostLaunchEnvironment, hostRelayEnvironment, resetHostLaunchEnvironmentForTest } from "../boundary/host-launch-environment.js";
import { StudioSessionKeys } from "../keys/session-keys.js";
import { applyWorkerEnvValues } from "./worker-env.js";
import { validateStudioSessionEnvRevision } from "./spawn.js";

const KEY = "sk-agentcc-marker-value-0007";
const revision = (name: string, sessionKeys?: boolean): (() => void) => () =>
  validateStudioSessionEnvRevision({ inherited: {}, patch: { [name]: KEY }, effective: { [name]: KEY }, ...(sessionKeys === undefined ? {} : { sessionKeys }) });
function refusal(action: () => unknown): string {
  try { action(); } catch (error) { return (error as Error).message + JSON.stringify(error); }
  throw new Error("the write was accepted");
}

describe("AGENTCC_API_KEY path A: a project env", () => {
  it("refuses it with the class and no value", () => {
    const target: NodeJS.ProcessEnv = {};
    const message = refusal(() => new StudioEnvironment(target).apply({ AGENTCC_API_KEY: KEY }, "The project env"));
    expect(message).toContain("(credential redirect)");
    expect(message).not.toContain(KEY);
    expect(Object.keys(target)).toEqual([]);
  });
  it("refuses the lowercase spelling", () => {
    expect(refusal(() => new StudioEnvironment({}).apply({ agentcc_api_key: KEY }, "The project env"))).toContain("(credential redirect)");
  });
  it("stages nothing for a Python child", () => {
    const environment = new StudioEnvironment({});
    refusal(() => environment.stage({ AGENTCC_API_KEY: KEY }, "bridge requiredEnv"));
    expect(Object.keys(environment.staged())).toEqual([]);
  });
});

describe("AGENTCC_API_KEY path B: the host's session env revision", () => {
  it("refuses a generic revision, with no value in the message", () => {
    const message = refusal(revision("AGENTCC_API_KEY"));
    expect(message).toContain("credential redirect");
    expect(message).not.toContain(KEY);
  });
  it("refuses a revision whose flag is false", () => { refusal(revision("AGENTCC_API_KEY", false)); });
  it("admits the exact name when the revision is a session key's", () => { expect(revision("AGENTCC_API_KEY", true)).not.toThrow(); });
  it("refuses the lowercase spelling and every other AGENTCC_ name even then", () => {
    for (const name of ["agentcc_api_key", "Agentcc_Api_Key", "AGENTCC_BASE_URL", "AGENTCC_API_KEY_2"]) refusal(revision(name, true));
  });
  it.each(["A B", "A\nB", "NAMÉ", "1ABC", "A-B"])("refuses the malformed name %j", (name) => {
    expect(refusal(revision(name, true))).toContain("malformed");
    expect(refusal(revision(name))).toContain("malformed");
  });
});

describe("AGENTCC_API_KEY path C: the worker's env message", () => {
  it("refuses it without the flag and sets nothing", () => {
    const target: NodeJS.ProcessEnv = {};
    const message = refusal(() => applyWorkerEnvValues({ AGENTCC_API_KEY: KEY, OTHER_NAME: "x" }, target));
    expect(message).not.toContain(KEY);
    expect(target).toEqual({});
  });
  it("sets it and removes it with the flag", () => {
    const target: NodeJS.ProcessEnv = {};
    applyWorkerEnvValues({ AGENTCC_API_KEY: KEY }, target, true);
    expect(target["AGENTCC_API_KEY"]).toBe(KEY);
    applyWorkerEnvValues({ AGENTCC_API_KEY: null }, target, true);
    expect(target).toEqual({});
  });
  it("refuses the lowercase spelling and AGENTCC_BASE_URL even with the flag", () => {
    const target: NodeJS.ProcessEnv = {};
    refusal(() => applyWorkerEnvValues({ agentcc_api_key: KEY }, target, true));
    refusal(() => applyWorkerEnvValues({ AGENTCC_BASE_URL: "http://x" }, target, true));
    expect(target).toEqual({});
  });
  it.each(["A B", "A\nB", "NAMÉ"])("refuses the malformed name %j", (name) => {
    const target: NodeJS.ProcessEnv = {};
    expect(refusal(() => applyWorkerEnvValues({ [name]: "v" }, target, true))).toContain("malformed");
    expect(target).toEqual({});
  });
});

describe("AGENTCC_API_KEY Python child", () => {
  it("receives neither an applied nor a session AGENTCC_API_KEY", () => {
    const env = bridgeChildEnvironment({ launch: { PATH: "/usr/bin" }, applied: { AGENTCC_API_KEY: KEY }, session: { AGENTCC_API_KEY: KEY } });
    expect({ ...env }).toEqual({ PATH: "/usr/bin" });
  });
});

describe("AGENTCC_API_KEY guard: the session-keys give and forget path", () => {
  it("sends the key with the session flag, and forget removes it with the flag", async () => {
    const calls: Array<[Record<string, string | null>, unknown]> = [];
    const env: NodeJS.ProcessEnv = {};
    const keys = new StudioSessionKeys({ env, apply: (values, options) => { calls.push([{ ...values }, options]); } });
    const provider = { id: "one-key", credential: "api-key", sessionVariable: "AGENTCC_API_KEY" } as unknown as Parameters<StudioSessionKeys["give"]>[0];
    await keys.give(provider, KEY);
    expect(env["AGENTCC_API_KEY"]).toBe(KEY);
    await keys.forget(provider);
    expect(env["AGENTCC_API_KEY"]).toBeUndefined();
    expect(calls).toEqual([[{ AGENTCC_API_KEY: KEY }, { sessionKeys: true }], [{ AGENTCC_API_KEY: null }, { sessionKeys: true, forgotten: true }]]);
  });
  it("a relay environment keeps the live key and takes redirects from the launch snapshot", () => {
    const relay = hostRelayEnvironment({ AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "http://live", agentcc_api_key: "lower" });
    expect(relay["AGENTCC_API_KEY"]).toBe(KEY);
    expect(relay["AGENTCC_BASE_URL"]).not.toBe("http://live");
    expect(relay["agentcc_api_key"]).not.toBe("lower");
  });
});

describe("launch environment snapshot is captured once", () => {
  it("a later capture in the same process does not take the live environment", () => {
    resetHostLaunchEnvironmentForTest();
    const name = "OMEGA_TEST_LAUNCH_SNAPSHOT_NAME";
    process.env[name] = "at-boot";
    try {
      const first = captureHostLaunchEnvironment();
      process.env[name] = "changed-later";
      const second = captureHostLaunchEnvironment();
      expect(second).toBe(first);
      expect(second[name]).toBe("at-boot");
    } finally {
      delete process.env[name];
      resetHostLaunchEnvironmentForTest();
    }
  });
});
