/**
 * fi-security P1 (fisbx-remotepolicy), hosted providers: the `e2b` and `daytona` providers register through core's
 * `registerRemoteSandboxProvider`, so `createSandbox({ mode: "remote", provider })` is a core `RemoteSandbox` and shares its path.
 * A line `antiLeak` or `commandApproval` refuses never creates a machine; a field a remote machine cannot enforce
 * (`antiLeak.readOnlyPaths`) is refused when the sandbox is built. In-process stand-in services: no network, no key.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSandbox, resetRemoteSandboxProvidersForTests, type SandboxPolicy } from "@omega/core";
import { registerHostedSandboxProviders } from "./register.js";
import { startFakeDaytona, type FakeDaytona } from "./fake-daytona.fixture.js";
import { startFakeE2B, type FakeE2B } from "./fake-e2b.fixture.js";

let e2b: FakeE2B;
let daytona: FakeDaytona;
const saved = { e2b: process.env.E2B_API_KEY, daytona: process.env.DAYTONA_API_KEY };
const PROVIDERS = [["e2b", () => e2b.sandboxes.size], ["daytona", () => daytona.sandboxes.size]] as const;

beforeAll(async () => { e2b = await startFakeE2B(); daytona = await startFakeDaytona(); });
afterAll(async () => { await e2b.close(); await daytona.close(); });
beforeEach(() => {
  process.env.E2B_API_KEY = e2b.apiKey;
  process.env.DAYTONA_API_KEY = daytona.apiKey;
  registerHostedSandboxProviders({ daytonaApiUrl: daytona.url, e2bApiUrl: e2b.url, e2bEnvdUrl: (id) => `${e2b.url}/envd/${id}` });
});
afterEach(() => {
  resetRemoteSandboxProvidersForTests();
  for (const [key, value] of [["E2B_API_KEY", saved.e2b], ["DAYTONA_API_KEY", saved.daytona]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

describe("hosted providers enforce antiLeak and commandApproval before any machine is created", () => {
  for (const [provider, machines] of PROVIDERS) {
    it(`${provider}: a forbidden command token is refused, onViolation fires once, no machine is created`, async () => {
      const before = machines();
      const violations: unknown[] = [];
      const sandbox = createSandbox({ mode: "remote", provider, antiLeak: { forbiddenCommandTokens: ["CANARY"], onViolation: (v: unknown) => violations.push(v) } } as SandboxPolicy);
      try {
        await expect(sandbox.run({ command: "sh", args: ["-c", "echo CANARY"] })).rejects.toThrow("Sandbox anti-leak policy forbids command referencing protected token: CANARY");
        expect(violations).toHaveLength(1);
        expect(machines()).toBe(before);
      } finally { await sandbox.dispose?.(); }
    });

    it(`${provider}: a denied command is refused with no machine`, async () => {
      const before = machines();
      const sandbox = createSandbox({ mode: "remote", provider, commandApproval: { deny: ["git push"] } } as SandboxPolicy);
      try {
        await expect(sandbox.run({ command: "sh", args: ["-c", "git push origin main"] })).rejects.toThrow(/Sandbox command-approval denied/);
        expect(machines()).toBe(before);
      } finally { await sandbox.dispose?.(); }
    });

    it(`${provider}: antiLeak.readOnlyPaths is refused when the sandbox is built`, () => {
      const before = machines();
      expect(() => createSandbox({ mode: "remote", provider, antiLeak: { readOnlyPaths: ["tests"] } } as SandboxPolicy)).toThrow(/Remote sandbox policy sets antiLeak\.readOnlyPaths/);
      expect(machines()).toBe(before);
    });
  }
});
