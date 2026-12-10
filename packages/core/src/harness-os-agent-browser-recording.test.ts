// Omega Agent Harness OS - 15G agent-browser durable recording + rehydrate verification.
//
// Exercises the real runtime seam end-to-end: a durable `createHarnessOs` whose `agentBrowser`
// drives a full governed session (open / navigate / read / screenshot / dom.read / a fail-closed
// sensitive act / close), then a SECOND runtime reopened on the same rootDir - proving the session,
// its action log, and its governance DENY survive a process kill and rehydrate as an inspectable
// projection. Also pins the fail-closed shape (no rootDir => `agentBrowser` is absent).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHarnessOs } from "./harness-os-runtime.js";
import { InMemoryBrowserSessionProvider } from "./harness-os/agent-browser/in-memory-provider.js";
import {
  OMEGA_AGENT_BROWSER_STATE_RECORD_PROTOCOL,
  createAgentBrowserJsonlStateStore
} from "./harness-os-agent-browser.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.();
    } catch {
      // best-effort
    }
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-agent-browser-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe("15G agent-browser durable recording", () => {
  it("is absent without a rootDir (absent = absent, fail-closed)", () => {
    const os = createHarnessOs();
    cleanups.push(() => os.close());
    expect(os.agentBrowser).toBeUndefined();
  });

  it("is present and durable with a rootDir", () => {
    const root = tempRoot();
    const os = createHarnessOs({ rootDir: root, agentBrowser: new InMemoryBrowserSessionProvider() });
    cleanups.push(() => os.close());
    expect(os.agentBrowser).toBeDefined();
  });

  it("records a driven session + rehydrates it (incl. a governance DENY) on the next boot", async () => {
    const root = tempRoot();

    // --- Runtime A: drive a full session, then close (simulate a process exit). ---
    const seed = createHarnessOs({ rootDir: root, agentBrowser: new InMemoryBrowserSessionProvider() });
    const browserA = seed.agentBrowser;
    if (browserA === undefined) {
      throw new Error("expected a durable agentBrowser");
    }
    const proc = seed.processes.spawn({ identity: { role: "web-agent" } });
    const opened = await browserA.openSession({ agentRef: proc.ref, task: "read the docs" });
    const sessionId = opened.id;

    const nav = await browserA.navigate(sessionId, { url: "https://example.com/docs" });
    expect(nav.outcome).toBe("ok");
    await browserA.act(sessionId, { action: "read" });
    const shot = await browserA.screenshot(sessionId, { label: "docs" });
    expect(shot.artifactRef.sha256).toBeDefined();
    await browserA.readDom(sessionId);

    // A fail-closed sensitive act: no approver is configured => blocked, no side effect.
    const blocked = await browserA.act(sessionId, { action: "type", text: "hunter2", sensitive: true });
    expect(blocked.outcome).toBe("blocked");
    expect(blocked.approval).toMatchObject({ required: true, granted: false });

    // The store carries only well-formed rows under the state root before we even reopen.
    const store = createAgentBrowserJsonlStateStore({ rootDir: path.join(root, "agent-browser") });
    const rows = store.load();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.protocol === OMEGA_AGENT_BROWSER_STATE_RECORD_PROTOCOL)).toBe(true);

    await browserA.closeSession(sessionId, { reason: "done" });
    seed.close();

    // --- Runtime B: reopen on the SAME rootDir; the session is inspectable from the projection. ---
    const rebooted = createHarnessOs({ rootDir: root, agentBrowser: new InMemoryBrowserSessionProvider() });
    cleanups.push(() => rebooted.close());
    const browserB = rebooted.agentBrowser;
    if (browserB === undefined) {
      throw new Error("expected a durable agentBrowser after reboot");
    }

    const session = await browserB.getSession(sessionId);
    expect(session.status).toBe("closed");
    expect(session.task).toBe("read the docs");
    expect(session.currentUrl).toBe("https://example.com/docs");
    expect(session.agentRef.id).toBe(proc.ref.id);
    expect(session.summary.navigations).toBe(1);
    expect(session.summary.actions).toBe(1); // only the `read` ran; the sensitive `type` was blocked
    expect(session.summary.screenshots).toBe(1);
    expect(session.summary.domReads).toBe(1);
    expect(session.summary.approvalsRequired).toBe(1);
    expect(session.summary.approvalsBlocked).toBe(1);
    expect(session.summary.approvalsGranted).toBe(0);

    // The action log survived the kill and carries the DENY (approval.required, no approval.granted).
    const events = await browserB.events(sessionId);
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain("session.opened");
    expect(kinds).toContain("navigate");
    expect(kinds).toContain("screenshot");
    expect(kinds).toContain("session.closed");
    expect(kinds).toContain("approval.required");
    expect(kinds).not.toContain("approval.granted");

    // Discovery (events with no session id) enumerates the rehydrated session.
    const all = await browserB.events();
    expect(new Set(all.map((e) => e.sessionId))).toEqual(new Set([sessionId]));

    // Unknown ids resolve to a structural session_not_found (never fabricated).
    await expect(browserB.getSession("nope")).rejects.toMatchObject({ code: "session_not_found" });
  });
});
