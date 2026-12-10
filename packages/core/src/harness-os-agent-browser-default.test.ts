// The Harness OS browser is fail-closed by default: with no driver configured every call rejects with the
// typed `browser_unavailable` (never a fabricated page), and the choice survives the durable recording wrapper.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHarnessOs } from "./harness-os-runtime.js";
import { AgentBrowserError, createUnavailableBrowserSessionProvider } from "./harness-os-agent-browser.js";
import { createAgentProcessRef } from "./harness-os-contracts.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const AGENT = createAgentProcessRef({ id: "agent-1", kind: "agent", agentId: "a-1", agentName: "t" });

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof AgentBrowserError ? error.code : `other:${String(error)}`;
  }
  return "resolved";
}

describe("default Harness OS browser", () => {
  it("rejects every driving call with browser_unavailable", async () => {
    const p = createUnavailableBrowserSessionProvider();
    expect(await code(p.openSession({ agentRef: AGENT }))).toBe("browser_unavailable");
    expect(await code(p.navigate("s", { url: "https://example.com" }))).toBe("browser_unavailable");
    expect(await code(p.act("s", { action: "read" }))).toBe("browser_unavailable");
    expect(await code(p.screenshot("s"))).toBe("browser_unavailable");
    expect(await code(p.readDom("s"))).toBe("browser_unavailable");
    expect(await code(p.closeSession("s"))).toBe("browser_unavailable");
    expect(await code(p.getSession("s"))).toBe("session_not_found");
    expect(await p.events()).toEqual([]);
  });

  it("is what a durable harness gives when no agentBrowser option is set", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-browser-default-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const os = createHarnessOs({ rootDir: root });
    cleanups.push(() => os.close());
    const proc = os.processes.spawn({ identity: { role: "web-agent" } });
    expect(await code(os.agentBrowser!.openSession({ agentRef: proc.ref }))).toBe("browser_unavailable");
  });

  it("uses the configured driver instead when agentBrowser is passed (non-durable too)", async () => {
    const custom = createUnavailableBrowserSessionProvider("custom reason");
    const os = createHarnessOs({ agentBrowser: custom });
    cleanups.push(() => os.close());
    expect(os.agentBrowser).toBe(custom);
  });
});
