import { describe, expect, it } from "vitest";

import { createAgentProcessRef, createInMemoryBrowserArtifactSink, type BrowserArtifactSink } from "@omega/core";
import type { OmegaBrowserNativeEvidenceCapture } from "./index.js";
import { createPlaywrightBrowserSessionProvider, type BrowserPageSource } from "./session-provider.js";

const AGENT = createAgentProcessRef({ id: "native-proc", agentId: "agent-1" });
const OTHER_AGENT = createAgentProcessRef({ id: "other-proc", agentId: "agent-2" });
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function nativeCapture(): OmegaBrowserNativeEvidenceCapture {
  const snapshot = "button Submit";
  const snapshotBytes = new TextEncoder().encode(snapshot);
  return {
    finalUrl: "https://example.test/final?exact=1",
    finalOrigin: "https://example.test",
    screenshotPng: PNG,
    screenshotBytes: PNG.byteLength,
    accessibilitySnapshot: snapshot,
    accessibilitySnapshotUtf8: snapshotBytes,
    accessibilitySnapshotBytes: snapshotBytes.byteLength,
    accessibilitySnapshotTotalBytes: snapshotBytes.byteLength,
    accessibilitySnapshotTruncated: false,
    console: { records: [{ sequence: 1, type: "log", text: "ready" }], retainedChars: 5, droppedRecords: 0, truncated: false },
    network: { records: [{ sequence: 2, event: "response", method: "GET", url: "https://example.test/api", resourceType: "fetch", status: 200 }], retainedChars: 24, droppedRecords: 0, truncated: false }
  };
}

function page(native = true): BrowserPageSource & { captureCalls: number; setCurrentUrl(url: string): void } {
  let boundSession: string | undefined;
  let currentUrl = "https://example.test/final?exact=1";
  return {
    captureCalls: 0,
    setCurrentUrl(url) {
      currentUrl = url;
    },
    bindSession(sessionId) {
      boundSession = sessionId;
    },
    hasPage: () => boundSession === "task-native",
    currentUrl: () => currentUrl,
    capturePng: async () => ({ bytes: PNG, totalBytes: PNG.byteLength, truncated: false }),
    pageText: async () => "",
    pageTitle: async () => "Native",
    storageState: async () => undefined,
    ...(native ? {
      async captureNativeEvidence() {
        this.captureCalls += 1;
        return nativeCapture();
      }
    } : {})
  };
}

describe("PlaywrightBrowserSessionProvider native terminal evidence", () => {
  it("persists the exact four native artifacts without creating or rebinding a session", async () => {
    const source = page();
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page: source, artifactSink: sink, clock: () => 0 });
    await provider.ensureOpen("task-native", AGENT);

    const evidence = await provider.captureNativeEvidence("task-native");

    expect(source.captureCalls).toBe(1);
    expect(sink.size()).toBe(4);
    expect(evidence).toMatchObject({
      finalUrl: "https://example.test/final?exact=1",
      finalOrigin: "https://example.test",
      screenshotArtifact: { kind: "image", contentType: "image/png" },
      accessibilitySnapshotArtifact: { kind: "snapshot", contentType: "text/plain; charset=utf-8" },
      consoleArtifact: { kind: "json", contentType: "application/json" },
      networkArtifact: { kind: "json", contentType: "application/json" },
      console: { entryCount: 1, truncated: false },
      network: { entryCount: 1, truncated: false }
    });
    expect(sink.getBytes(evidence.screenshotArtifact)).toEqual(PNG);
    expect(new TextDecoder().decode(sink.getBytes(evidence.accessibilitySnapshotArtifact))).toBe("button Submit");
    expect(JSON.parse(new TextDecoder().decode(sink.getBytes(evidence.consoleArtifact)!))).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode(sink.getBytes(evidence.networkArtifact)!))).toHaveLength(1);
  });

  it("returns the last event-bound native capture after another managed session takes page ownership", async () => {
    const source = page();
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page: source, artifactSink: sink, clock: () => 0 });
    await provider.ensureOpen("task-native", AGENT);
    const captured = await provider.captureNativeEvidence("task-native");

    await provider.ensureOpen("task-other", OTHER_AGENT);
    const retained = await provider.captureNativeEvidence("task-native");

    expect(retained).toEqual(captured);
    expect(source.captureCalls).toBe(1);
    expect(sink.size()).toBe(4);
  });

  it("fails closed during credential suspension before invoking the provider-native source", async () => {
    const source = page();
    const provider = createPlaywrightBrowserSessionProvider({ page: source, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("task-native", AGENT);
    await provider.startTakeover("task-native", { actor: "user", reason: "login" });

    await expect(provider.captureNativeEvidence("task-native")).rejects.toThrow(/observation is suspended/i);
    expect(source.captureCalls).toBe(0);
  });

  it("fails closed when the same live page navigates while native artifacts are being persisted", async () => {
    const source = page();
    const stored = createInMemoryBrowserArtifactSink();
    let puts = 0;
    const sink: BrowserArtifactSink = {
      async put(content, options) {
        const ref = await stored.put(content, options);
        puts += 1;
        if (puts === 4) source.setCurrentUrl("https://example.test/navigated-during-persistence");
        return ref;
      }
    };
    const provider = createPlaywrightBrowserSessionProvider({ page: source, artifactSink: sink, clock: () => 0 });
    await provider.ensureOpen("task-native", AGENT);

    await expect(provider.captureNativeEvidence("task-native")).rejects.toThrow(/invalidated while persisting/i);

    expect(source.captureCalls).toBe(1);
    expect(puts).toBe(4);
    expect(stored.size()).toBe(4);
  });

  it("rejects HTTP userinfo before credentials can enter terminal evidence artifacts", async () => {
    const source = page();
    const credentialUrl = "https://user:password@example.test/final?exact=1#section";
    source.setCurrentUrl(credentialUrl);
    source.captureNativeEvidence = async () => ({
      ...nativeCapture(),
      finalUrl: credentialUrl,
      finalOrigin: "https://example.test"
    });
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page: source, artifactSink: sink, clock: () => 0 });
    await provider.ensureOpen("task-native", AGENT);

    await expect(provider.captureNativeEvidence("task-native")).rejects.toThrow(/final URL\/origin/i);

    expect(sink.size()).toBe(0);
  });

  it("fails closed for a structurally unsupported page source", async () => {
    const source = page(false);
    const provider = createPlaywrightBrowserSessionProvider({ page: source, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("task-native", AGENT);

    await expect(provider.captureNativeEvidence("task-native")).rejects.toThrow(/does not support provider-native evidence/i);
  });
});
