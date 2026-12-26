import { describe, expect, it } from "vitest";
import {
  formatSteerEmptyNotice,
  formatSteerQueuedInsteadReceipt,
  resolveSteerDisposition,
} from "./busy-input-policy.js";
import { tuiSteerOf } from "../steer-delivery.js";

describe("resolveSteerDisposition", () => {
  it("steers when a model turn is in flight", () => {
    expect(resolveSteerDisposition({ busy: true, modelTurnSteerable: true })).toBe("steer");
  });

  // The defect's state: the HUD says working (a shell command), so the footer promised ⌃S, but
  // nothing could absorb a steer and the handler dropped the text.
  it("queues when busy with work that cannot absorb a steer", () => {
    expect(resolveSteerDisposition({ busy: true, modelTurnSteerable: false })).toBe("queue");
  });

  it("sends as an ordinary message when nothing is running", () => {
    expect(resolveSteerDisposition({ busy: false, modelTurnSteerable: false })).toBe("send");
  });

  it("steers a model turn that has not yet flipped the HUD", () => {
    expect(resolveSteerDisposition({ busy: false, modelTurnSteerable: true })).toBe("steer");
  });

  // The property the P0 violated: there is no input state whose outcome is "nothing".
  it("is total — every combination resolves to a disposition that produces an outcome", () => {
    const outcomes = new Set(["steer", "queue", "send"]);
    for (const busy of [true, false]) {
      for (const modelTurnSteerable of [true, false]) {
        expect(outcomes.has(resolveSteerDisposition({ busy, modelTurnSteerable }))).toBe(true);
      }
    }
  });
});

describe("queued-instead receipt", () => {
  it("names the running work, where the text went and when it runs", () => {
    const text = formatSteerQueuedInsteadReceipt("shell: sleep 20s");
    expect(text).toContain("shell: sleep 20s");
    expect(text).toContain("queued as your next turn");
    expect(text).toContain("⌃C");
  });

  it("stays honest without a label", () => {
    expect(formatSteerQueuedInsteadReceipt()).toContain("cannot take a mid-turn steer");
    expect(formatSteerQueuedInsteadReceipt("   ")).toContain("cannot take a mid-turn steer");
  });

  it("never claims the steer reached the running work", () => {
    const text = formatSteerQueuedInsteadReceipt("running /setup").toLowerCase();
    expect(text).not.toContain("folds into this turn");
    expect(text).not.toContain("delivered");
  });
});

describe("empty-composer notice", () => {
  it("points at both the key and the keyboard-independent command", () => {
    expect(formatSteerEmptyNotice()).toContain("⌃S");
    expect(formatSteerEmptyNotice()).toContain("/steer");
  });
});

describe("tuiSteerOf", () => {
  // `canSteerNow` must stay OPTIONAL. Requiring it un-narrows every controller that predates it
  // (mock, demo, the App's own test doubles), which silently disables steering AND the Esc flush
  // that restores held work into the composer — a worse regression than a missing footer hint.
  it("still narrows a controller that predates canSteerNow", () => {
    const withoutPredicate = {
      steer: () => ({ registered: false, receipt: "" }),
      steerMember: () => ({ registered: false, receipt: "" }),
      takePendingSteers: () => [],
    };
    expect(tuiSteerOf(withoutPredicate)).toBeDefined();
    expect(tuiSteerOf({ ...withoutPredicate, canSteerNow: () => true })).toBeDefined();
    expect(tuiSteerOf({ steer: () => undefined })).toBeUndefined();
  });

  it("absence of the predicate reads as steerable, the behaviour before it existed", () => {
    const controller = tuiSteerOf({
      steer: () => ({ registered: false, receipt: "" }),
      steerMember: () => ({ registered: false, receipt: "" }),
      takePendingSteers: () => [],
    });
    expect(controller?.canSteerNow?.() ?? true).toBe(true);
  });
});

import { formatSessionMutationRefusedReceipt, resolveSessionMutationDisposition } from "./busy-input-policy.js";

describe("session-mutating commands while busy", () => {
  it("refuse while anything holds the HUD, run when idle", () => {
    expect(resolveSessionMutationDisposition({ busy: true })).toBe("refuse");
    expect(resolveSessionMutationDisposition({ busy: false })).toBe("run");
  });

  it("the refusal says why not now and the way through, without a word of ours for what runs", () => {
    for (const label of [undefined, "ready", "thinking", "auditing completion evidence"]) {
      expect(formatSessionMutationRefusedReceipt("/new", label)).toBe("Omega is still working. Press Esc to stop it, then type /new again.");
    }
  });
});

import { isHistoryRewritingSlash } from "./busy-input-policy.js";

describe("isHistoryRewritingSlash", () => {
  it("/compact rewrites history; its preview and opt-in forms do not", () => {
    expect(isHistoryRewritingSlash("/compact")).toBe(true);
    expect(isHistoryRewritingSlash("/compact keep the API decisions")).toBe(true);
    expect(isHistoryRewritingSlash("/compact --dry-run")).toBe(false);
    expect(isHistoryRewritingSlash("/compact --auto on")).toBe(false);
    expect(isHistoryRewritingSlash("/status")).toBe(false);
    expect(isHistoryRewritingSlash("/compactor")).toBe(false);
  });
});

import { isSessionSwitchingSlash, sessionMutatingBackendSlash } from "./busy-input-policy.js";

describe("backend slashes under the session-mutation rule", () => {
  it("/fork switches the live session in every form; its lookalikes do not", () => {
    expect(isSessionSwitchingSlash("/fork")).toBe(true);
    expect(isSessionSwitchingSlash("/fork release-branch --json")).toBe(true);
    expect(isSessionSwitchingSlash("/FORK")).toBe(true);
    expect(isSessionSwitchingSlash("/forks")).toBe(false);
    expect(isSessionSwitchingSlash("/status")).toBe(false);
  });

  it("names the command a refusal must quote; read-only forms fall through", () => {
    expect(sessionMutatingBackendSlash("/fork")).toBe("/fork");
    expect(sessionMutatingBackendSlash("/compact keep the API decisions")).toBe("/compact");
    expect(sessionMutatingBackendSlash("/compact --dry-run")).toBeUndefined();
    expect(sessionMutatingBackendSlash("/status --json")).toBeUndefined();
  });
});

describe("the startup refusal", () => {
  it("says to wait, not to press Esc (Esc does not end the start)", () => {
    expect(formatSessionMutationRefusedReceipt("/new", "starting")).toBe("Omega is still starting. Type /new again in a moment.");
  });
});
