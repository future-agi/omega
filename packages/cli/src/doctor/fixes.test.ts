import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pickChatConfig } from "../chat/config.js";
import { VENDOR_PROFILES } from "../connect/backend.js";
import { applyChatBackendFix } from "./fixes.js";

describe("applyChatBackendFix (the echo-trap repair, model derived at write time)", () => {
  it("writes the vendor's CURRENT VENDOR_PROFILES default, backs up the prior file, preserves other keys", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-doctor-"));
    try {
      const cfgPath = path.join(dir, "chat.config.json");
      writeFileSync(cfgPath, JSON.stringify({ backend: "echo", model: "echo", plain: true, maxRetries: 2 }));
      const out = applyChatBackendFix(cfgPath, "anthropic");
      expect(out.ok).toBe(true);
      expect(out.model).toBe(VENDOR_PROFILES.anthropic.defaultModel); // never a hand-copied id

      const fixed = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(fixed.backend).toBe("anthropic");
      expect(fixed.model).toBe(VENDOR_PROFILES.anthropic.defaultModel);
      expect(fixed.plain).toBe(true);     // other keys preserved
      expect(fixed.maxRetries).toBe(2);

      // reversible: the exact prior content is backed up
      expect(existsSync(`${cfgPath}.bak`)).toBe(true);
      expect(JSON.parse(readFileSync(`${cfgPath}.bak`, "utf8")).backend).toBe("echo");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Finding 26 — the repair must land in the SAME section the chat loader reads (`pickChatConfig`
  // prefers a nested `chat` object), or the "✓ fixed" receipt claims a repair chat never sees.
  it("writes INTO the nested `chat` section when the config nests — the loader actually sees the repair", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-doctor-"));
    try {
      const cfgPath = path.join(dir, "chat.config.json");
      writeFileSync(cfgPath, JSON.stringify({ chat: { backend: "echo", model: "echo", plain: true }, other: 1 }));
      const out = applyChatBackendFix(cfgPath, "anthropic");
      expect(out.ok).toBe(true);

      const fixed = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(fixed.chat.backend).toBe("anthropic");
      expect(fixed.chat.model).toBe(VENDOR_PROFILES.anthropic.defaultModel);
      expect(fixed.backend).toBeUndefined(); // no flat keys a nested-shape loader would ignore
      expect(fixed.chat.plain).toBe(true);   // other keys preserved, nested and top-level
      expect(fixed.other).toBe(1);
      // The proof the receipt is TRUE: the chat loader's own resolution sees the repaired vendor.
      expect(pickChatConfig(fixed).backend).toBe("anthropic");
      expect(pickChatConfig(fixed).model).toBe(VENDOR_PROFILES.anthropic.defaultModel);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mixed shape: the nested section (the one the loader prefers) gets the repair", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-doctor-"));
    try {
      const cfgPath = path.join(dir, "chat.config.json");
      writeFileSync(cfgPath, JSON.stringify({ backend: "echo", chat: { backend: "echo" } }));
      expect(applyChatBackendFix(cfgPath, "anthropic").ok).toBe(true);
      const fixed = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(pickChatConfig(fixed).backend).toBe("anthropic"); // chat launches on the repair
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a vendor VENDOR_PROFILES doesn't know — nothing safe to write", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-doctor-"));
    try {
      const cfgPath = path.join(dir, "chat.config.json");
      writeFileSync(cfgPath, JSON.stringify({ backend: "echo" }));
      const out = applyChatBackendFix(cfgPath, "not-a-vendor");
      expect(out.ok).toBe(false);
      expect(out.error).toContain("not-a-vendor");
      expect(JSON.parse(readFileSync(cfgPath, "utf8")).backend).toBe("echo"); // untouched
      expect(existsSync(`${cfgPath}.bak`)).toBe(false);                        // no backup either
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an error (never throws) on an unwritable path", () => {
    const out = applyChatBackendFix("/nonexistent-dir-xyz/chat.config.json", "anthropic");
    expect(out.ok).toBe(false);
    expect(out.error).toBeTruthy();
  });
});
