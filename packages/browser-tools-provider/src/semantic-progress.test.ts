import { describe, expect, it } from "vitest";
import { BrowserSemanticProgressTracker, semanticFingerprint } from "./semantic-progress.js";

const state = (path: string, text: string) => ({
  url: `https://shop.example.test${path}`,
  title: "Admin",
  textPreview: text,
  interactiveControls: { items: [{ label: "Reports", visible: true }] },
  visibleTables: { items: [], total: 0 },
});

describe("browser semantic progress tracker", () => {
  it("ignores query/hash noise when fingerprinting the same rendered state", () => {
    expect(semanticFingerprint(state("/reports?guess=one#top", "Same page"))).toBe(
      semanticFingerprint(state("/reports?guess=two#bottom", "Same page")),
    );
  });

  it("treats a private form-state digest change as semantic progress", () => {
    const empty = { ...state("/reports", "Same page"), controlStateDigest: "empty" };
    const filled = { ...state("/reports", "Same page"), controlStateDigest: "filled" };
    expect(semanticFingerprint(empty)).not.toBe(semanticFingerprint(filled));

    const tracker = new BrowserSemanticProgressTracker();
    expect(tracker.observe(empty)).toBeUndefined();
    expect(tracker.observe(empty)).toBeUndefined();
    expect(tracker.observe(filled)).toBeUndefined();
  });

  it("detects both repeated states and a short A/B/A cycle", () => {
    const repeated = new BrowserSemanticProgressTracker();
    expect(repeated.observe(state("/a", "A"))).toBeUndefined();
    expect(repeated.observe(state("/a", "A"))).toBeUndefined();
    expect(repeated.observe(state("/a", "A"))).toMatchObject({ status: "repeated-semantic-state" });

    const cycle = new BrowserSemanticProgressTracker();
    expect(cycle.observe(state("/a", "A"))).toBeUndefined();
    expect(cycle.observe(state("/b", "B"))).toBeUndefined();
    expect(cycle.observe(state("/a", "A"))).toMatchObject({
      status: "repeated-semantic-state",
      recentWindow: 3,
    });
  });

  it("resets when a browser session is discarded", () => {
    const tracker = new BrowserSemanticProgressTracker();
    tracker.observe(state("/a", "A"));
    tracker.observe(state("/a", "A"));
    tracker.reset();
    expect(tracker.observe(state("/a", "A"))).toBeUndefined();
  });
});
