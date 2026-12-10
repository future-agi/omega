/**
 * LIVE (keys required, skips without them): a policy that says `sandbox.mode: "remote"` runs on a real
 * E2B or Daytona machine through core's `createSandbox`, with the network posture enforced by the
 * service. Each case creates one paid machine and deletes it in `finally`.
 *   ( set -a; . <keys.env>; set +a; pnpm --filter @omega/sandbox-hosted-provider exec vitest run remote-spec.live )
 */
import { resolve4 } from "node:dns/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSandbox, resetRemoteSandboxProvidersForTests, type Sandbox, type SandboxPolicy } from "@omega/core";
import { registerHostedSandboxProviders } from "./register.js";

// Any HTTP answer, even an error status, means the connection was allowed; only a failure to connect is BLOCKED.
const probe = (url: string): string =>
  `import urllib.request, urllib.error\ntry:\n  urllib.request.urlopen('${url}', timeout=8).read(10);print('CONNECTED')\nexcept urllib.error.HTTPError:\n  print('CONNECTED')\nexcept Exception:\n  print('BLOCKED')\n`;

async function fetchFrom(sandbox: Sandbox, url: string): Promise<string> {
  await sandbox.writeFile("probe.py", probe(url));
  const result = await sandbox.run({ command: "python3", args: ["probe.py"], timeoutMs: 40_000 });
  return result.stdout.trim();
}

// E2B allows host names; Daytona's default tier takes CIDR blocks only (and no DNS), so its case uses addresses the
// host resolves now: one address of example.com is allowed, one address of dns.google is not.
type EgressCase = { allow: string; allowed: string; other: string };
let EGRESS: Record<"e2b" | "daytona", EgressCase>;

beforeAll(async () => {
  registerHostedSandboxProviders();
  const [allowedAddress] = await resolve4("example.com");
  const [otherAddress] = await resolve4("dns.google");
  EGRESS = {
    e2b: { allow: "example.com", allowed: "https://example.com", other: "https://www.wikipedia.org" },
    daytona: { allow: `${allowedAddress}/32`, allowed: `http://${allowedAddress}/`, other: `https://${otherAddress}/` }
  };
});
afterAll(() => resetRemoteSandboxProvidersForTests());

for (const [provider, keyName] of [["e2b", "E2B_API_KEY"], ["daytona", "DAYTONA_API_KEY"]] as const) {
  describe.skipIf((process.env[keyName] ?? "") === "")(`remote sandbox on real ${provider}`, () => {
    it("runs files and commands on the machine and deletes it on dispose", async () => {
      const policy: SandboxPolicy = { mode: "remote", provider, timeoutMs: 60_000 };
      const sandbox = createSandbox(policy);
      try {
        await sandbox.writeFile("note.txt", "remote-real");
        const result = await sandbox.run({ command: "sh", args: ["-c", "cat note.txt; echo -n :$((6*7))"] });
        expect(result).toMatchObject({ exitCode: 0, stdout: "remote-real:42" });
        await expect(sandbox.writeFile("../../escape.txt", "x")).rejects.toThrow();
      } finally {
        await sandbox.dispose?.();
      }
    }, 240_000);

    it("enforces network 'egress': the allow-listed host answers and another one does not", async () => {
      const sandbox = createSandbox({ mode: "remote", provider, network: "egress", egressAllowlist: [EGRESS[provider].allow], timeoutMs: 60_000 });
      try {
        const allowed = await fetchFrom(sandbox, EGRESS[provider].allowed);
        const other = await fetchFrom(sandbox, EGRESS[provider].other);
        console.log(`${provider} egress allowlist ${EGRESS[provider].allow}: allowed host -> ${allowed}; other host -> ${other}`);
        expect(allowed).toBe("CONNECTED");
        expect(other).toBe("BLOCKED");
      } finally {
        await sandbox.dispose?.();
      }
    }, 300_000);

    it("enforces network 'none'", async () => {
      const sandbox = createSandbox({ mode: "remote", provider, network: "none", timeoutMs: 60_000 });
      try {
        expect(await fetchFrom(sandbox, "https://example.com")).toBe("BLOCKED");
      } finally {
        await sandbox.dispose?.();
      }
    }, 300_000);
  });
}
