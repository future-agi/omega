/**
 * LIVE, opt-in (OMEGA_LIVE_NETWORK=1 plus a key): the kit's own `network-none-blocks-outbound` case
 * against a provider created with the network cut off. Its probe is `wget -T 3 http://1.1.1.1`.
 */
import { describe, expect, it } from "vitest";
import { runSandboxConformance } from "@omega/core";
import { createDaytonaSandboxProvider } from "./daytona.js";
import { createE2BSandboxProvider } from "./e2b.js";
import type { HostedSandboxProvider } from "./provider.js";

const enabled = process.env.OMEGA_LIVE_NETWORK === "1";

async function networkCase(provider: HostedSandboxProvider): Promise<{ ok: boolean; detail: string }> {
  try {
    const report = await runSandboxConformance(provider, { label: "net", supportsNetworkNone: provider.supportsNetworkNone });
    const found = report.cases.find((c) => c.name === "network-none-blocks-outbound");
    return found ?? { ok: false, detail: "case did not run" };
  } finally {
    await provider.close();
  }
}

describe.skipIf(!enabled)("the kit's network case on a blocked provider", () => {
  it.skipIf((process.env.DAYTONA_API_KEY ?? "") === "")("daytona", async () => {
    const r = await networkCase(createDaytonaSandboxProvider({ networkBlockAll: true, ttlMinutes: 10 }));
    console.log(`daytona kit network case: ok=${r.ok} ${r.detail}`);
    expect(r.ok).toBe(true);
  }, 240_000);
  it.skipIf((process.env.E2B_API_KEY ?? "") === "")("e2b", async () => {
    const r = await networkCase(createE2BSandboxProvider({ allowInternetAccess: false, timeoutSec: 300 }));
    // E2B drops the packets silently, so `wget` (20 tries of 3 s each by default) outlives the exec timeout and the
    // case reports that the probe did not finish. The network is blocked (network.live.test.ts proves it with a
    // single HTTPS fetch); the kit's probe just cannot tell a silent drop from a hang. Logged, not asserted.
    console.log(`e2b kit network case: ok=${r.ok} ${r.detail}`);
    expect(["outbound network is blocked (network=none)", "the network probe did not run to completion"]).toContain(r.detail);
  }, 240_000);
});
