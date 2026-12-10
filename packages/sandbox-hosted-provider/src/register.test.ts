import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSandbox, listRemoteSandboxProviders, resetRemoteSandboxProvidersForTests, type SandboxPolicy } from "@omega/core";
import { daytonaOptionsFromPolicy, e2bOptionsFromPolicy, registerHostedSandboxProviders } from "./register.js";
import { startFakeDaytona, type FakeDaytona } from "./fake-daytona.fixture.js";
import { startFakeE2B, type FakeE2B } from "./fake-e2b.fixture.js";

let e2b: FakeE2B;
let daytona: FakeDaytona;
const saved = { e2b: process.env.E2B_API_KEY, daytona: process.env.DAYTONA_API_KEY };

beforeAll(async () => {
  e2b = await startFakeE2B();
  daytona = await startFakeDaytona();
});
afterAll(async () => {
  await e2b.close();
  await daytona.close();
});
beforeEach(() => {
  process.env.E2B_API_KEY = e2b.apiKey;
  process.env.DAYTONA_API_KEY = daytona.apiKey;
  registerHostedSandboxProviders({
    daytonaApiUrl: daytona.url,
    e2bApiUrl: e2b.url,
    e2bEnvdUrl: (id) => `${e2b.url}/envd/${id}`
  });
});
afterEach(() => {
  resetRemoteSandboxProvidersForTests();
  for (const [key, value] of [["E2B_API_KEY", saved.e2b], ["DAYTONA_API_KEY", saved.daytona]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("registerHostedSandboxProviders", () => {
  it("registers e2b and daytona, and the returned function removes exactly those", () => {
    expect(listRemoteSandboxProviders()).toEqual(["daytona", "e2b"]);
    resetRemoteSandboxProvidersForTests();
    const remove = registerHostedSandboxProviders();
    expect(listRemoteSandboxProviders()).toEqual(["daytona", "e2b"]);
    remove();
    expect(listRemoteSandboxProviders()).toEqual([]);
  });

  it.each([
    ["e2b", () => e2b.sandboxes],
    ["daytona", () => daytona.sandboxes]
  ] as const)("runs a spec-shaped remote policy on a %s machine end to end and deletes the machine on dispose", async (provider, machines) => {
    const sandbox = createSandbox({ mode: "remote", provider, timeoutMs: 20_000 });
    expect(machines().size).toBe(0);
    await sandbox.writeFile("hello.txt", "from the spec");
    const ran = await sandbox.run({ command: "sh", args: ["-c", "cat hello.txt; echo ok-$((6*7))"] });
    expect(ran).toMatchObject({ exitCode: 0, timedOut: false });
    expect(ran.stdout).toBe("from the specok-42\n");
    expect(await sandbox.readFile("hello.txt")).toBe("from the spec");
    expect(await sandbox.listFiles(".")).toContain("hello.txt");
    expect(machines().size).toBe(1);
    await expect(sandbox.writeFile("../escape.txt", "x")).rejects.toThrow();
    await sandbox.dispose?.();
    expect(machines().size).toBe(0);
  });

  it("a command that outlives its timeout is reported timed out, not hung", async () => {
    const sandbox = createSandbox({ mode: "remote", provider: "e2b" });
    try {
      const result = await sandbox.run({ command: "sh", args: ["-c", "sleep 30"], timeoutMs: 1_000 });
      expect(result.timedOut).toBe(true);
    } finally {
      await sandbox.dispose?.();
    }
  }, 30_000);

  it("sends the policy's network posture to the service when the machine is created", async () => {
    const blocked = createSandbox({ mode: "remote", provider: "e2b", network: "none", image: "tpl-1", env: { A: "1" } });
    await blocked.writeFile("a", "a");
    const body = [...e2b.sandboxes.values()].at(-1)!.createBody;
    expect(body).toMatchObject({ templateID: "tpl-1", allow_internet_access: false, envVars: { A: "1" } });
    await blocked.dispose?.();

    const allowed = createSandbox({ mode: "remote", provider: "e2b", network: "egress", egressAllowlist: ["example.com", "203.0.113.0/24"] });
    await allowed.writeFile("a", "a");
    expect([...e2b.sandboxes.values()].at(-1)!.createBody).toMatchObject({
      allow_internet_access: false,
      network: { allowOut: ["example.com", "203.0.113.0/24"], denyOut: ["0.0.0.0/0"] }
    });
    await allowed.dispose?.();

    const day = createSandbox({ mode: "remote", provider: "daytona", network: "egress", egressAllowlist: ["example.com", "203.0.113.0/24", "198.51.100.10"] });
    await day.writeFile("a", "a");
    expect([...daytona.sandboxes.values()].at(-1)!.createBody).toMatchObject({
      networkAllowList: "203.0.113.0/24,198.51.100.10",
      domainAllowList: "example.com"
    });
    await day.dispose?.();
    const none = createSandbox({ mode: "remote", provider: "daytona", network: "none", image: "snap" });
    await none.writeFile("a", "a");
    expect([...daytona.sandboxes.values()].at(-1)!.createBody).toMatchObject({ networkBlockAll: true, snapshot: "snap" });
    await none.dispose?.();
  });

  it("refuses egress with no allow-list at machine creation instead of opening the network", async () => {
    const policy: SandboxPolicy = { mode: "remote", provider: "daytona", network: "egress" };
    expect(() => daytonaOptionsFromPolicy(policy)).toThrow(/egressAllowlist/);
    expect(() => e2bOptionsFromPolicy({ ...policy, provider: "e2b", egressAllowlist: [" "] })).toThrow(/egressAllowlist/);
    const sandbox = createSandbox(policy);
    await expect(sandbox.writeFile("a", "a")).rejects.toThrow(/egressAllowlist/);
    expect(daytona.sandboxes.size).toBe(0);
  });

  it("surfaces a missing API key from the first operation, naming the variable", async () => {
    delete process.env.E2B_API_KEY;
    const sandbox = createSandbox({ mode: "remote", provider: "e2b" });
    await expect(sandbox.readFile("x")).rejects.toThrow(/E2B_API_KEY/);
  });
});
