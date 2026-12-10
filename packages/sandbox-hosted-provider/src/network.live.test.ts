/**
 * LIVE, opt-in (OMEGA_LIVE_NETWORK=1 plus the service key): a sandbox created with the network cut
 * off cannot open an outbound connection, while a default one can. Each service gets one sandbox
 * with the policy on; the control (policy off) is one extra sandbox per service, so this costs four
 * short sandboxes and is not part of the default live run. An HTTPS fetch from Python is the probe because
 * python3 exists in both default images, unlike wget; a bare TCP connect is not a valid probe, since
 * both services accept the handshake at their edge and only then apply the policy to the request.
 */
import { describe, expect, it } from "vitest";
import type { HostedSandboxProvider } from "./provider.js";
import { createDaytonaSandboxProvider } from "./daytona.js";
import { createE2BSandboxProvider } from "./e2b.js";

const enabled = process.env.OMEGA_LIVE_NETWORK === "1";
const PROBE = "import urllib.request\ntry:\n  urllib.request.urlopen('https://example.com', timeout=6).read(10);print('CONNECTED')\nexcept Exception:\n  print('BLOCKED')\n";

async function probe(provider: HostedSandboxProvider): Promise<string> {
  try {
    const ws = await provider.createWorkspace({ files: { "probe.py": PROBE } });
    const r = await provider.exec(ws, { command: "python3", args: ["probe.py"], timeoutMs: 30_000 });
    return r.stdout.trim();
  } finally {
    await provider.close();
  }
}

describe.skipIf(!enabled || (process.env.DAYTONA_API_KEY ?? "") === "")("daytona network policy", () => {
  it("blocks outbound traffic only when networkBlockAll is set", async () => {
    const blocked = await probe(createDaytonaSandboxProvider({ networkBlockAll: true, ttlMinutes: 10 }));
    const open = await probe(createDaytonaSandboxProvider({ ttlMinutes: 10 }));
    console.log(`daytona network: networkBlockAll=true -> ${blocked}; default -> ${open}`);
    expect(blocked).toBe("BLOCKED");
    expect(open).toBe("CONNECTED");
  }, 240_000);
});

describe.skipIf(!enabled || (process.env.E2B_API_KEY ?? "") === "")("e2b network policy", () => {
  it("blocks outbound traffic only when internet access is denied", async () => {
    const blocked = await probe(createE2BSandboxProvider({ allowInternetAccess: false, timeoutSec: 300 }));
    const open = await probe(createE2BSandboxProvider({ timeoutSec: 300 }));
    console.log(`e2b network: allowInternetAccess=false -> ${blocked}; default -> ${open}`);
    expect(blocked).toBe("BLOCKED");
    expect(open).toBe("CONNECTED");
  }, 240_000);
});
