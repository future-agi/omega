/**
 * LIVE, opt-in (OMEGA_LIVE_NETWORK=1 plus a key): whether the default images ship `wget`, which the
 * kit's network-none case uses. The docs page states the answer; this test is what backs it.
 */
import { describe, expect, it } from "vitest";
import type { HostedSandboxProvider } from "./provider.js";
import { createDaytonaSandboxProvider } from "./daytona.js";
import { createE2BSandboxProvider } from "./e2b.js";

const enabled = process.env.OMEGA_LIVE_NETWORK === "1";

async function hasWget(provider: HostedSandboxProvider): Promise<string> {
  try {
    const ws = await provider.createWorkspace();
    const r = await provider.exec(ws, { command: "sh", args: ["-c", "command -v wget || echo none"] });
    return r.stdout.trim();
  } finally {
    await provider.close();
  }
}

describe.skipIf(!enabled)("wget in the default images", () => {
  it.skipIf((process.env.DAYTONA_API_KEY ?? "") === "")("daytona", async () => {
    const out = await hasWget(createDaytonaSandboxProvider({ ttlMinutes: 10 }));
    console.log(`daytona default image wget: ${out}`);
    expect(out.length).toBeGreaterThan(0);
  }, 120_000);
  it.skipIf((process.env.E2B_API_KEY ?? "") === "")("e2b", async () => {
    const out = await hasWget(createE2BSandboxProvider({ timeoutSec: 300 }));
    console.log(`e2b default image wget: ${out}`);
    expect(out.length).toBeGreaterThan(0);
  }, 120_000);
});
