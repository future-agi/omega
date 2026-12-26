import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_KEY_OVERLAY_VENDORS,
  API_KEY_OVERLAY_VISIBLE_VENDORS,
  KEY_TEXT_REFUSED,
  ApiKeyOverlay,
  apiKeyOverlayAction,
  apiKeyVendorWindowStart
} from "./ApiKeyOverlay.js";
import { CONNECT_VENDORS, VENDOR_PROFILES } from "../../../connect/backend.js";
import { defaultTuiTheme } from "../theme.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

describe("apiKeyOverlayAction (pure reducer)", () => {
  it("appends printable runs (incl. hyphens — API keys use them)", () => {
    expect(apiKeyOverlayAction("sk-ant-abc", {})).toEqual({ kind: "append", ch: "sk-ant-abc" });
    expect(apiKeyOverlayAction("x", {})).toEqual({ kind: "append", ch: "x" });
  });
  it("Enter submits, Esc cancels, backspace deletes, arrows/tab move vendor", () => {
    expect(apiKeyOverlayAction("", { return: true })).toEqual({ kind: "submit" });
    expect(apiKeyOverlayAction("", { escape: true })).toEqual({ kind: "cancel" });
    expect(apiKeyOverlayAction("", { backspace: true })).toEqual({ kind: "backspace" });
    expect(apiKeyOverlayAction("", { downArrow: true })).toEqual({ kind: "moveVendor", delta: 1 });
    expect(apiKeyOverlayAction("", { upArrow: true })).toEqual({ kind: "moveVendor", delta: -1 });
    expect(apiKeyOverlayAction("", { tab: true })).toEqual({ kind: "moveVendor", delta: 1 });
  });
  it("ignores ctrl/meta combos (not part of the key) — except Ctrl-C, which cancels like Esc", () => {
    expect(apiKeyOverlayAction("a", { ctrl: true })).toEqual({ kind: "noop" });
    expect(apiKeyOverlayAction("v", { meta: true })).toEqual({ kind: "noop" });
    expect(apiKeyOverlayAction("c", { ctrl: true })).toEqual({ kind: "cancel" });
  });
  it("never lets a bracketed-paste marker or a copied line break into the secret", () => {
    // Ink hands the markers over as their own printable chunks with the ESC stripped.
    expect(apiKeyOverlayAction("[200~", {})).toEqual({ kind: "noop" });
    expect(apiKeyOverlayAction("[201~", {})).toEqual({ kind: "noop" });
    expect(apiKeyOverlayAction("\x1b[200~", {})).toEqual({ kind: "noop" });
    // A key copied with its trailing newline used to be rejected whole (the run held a control byte).
    expect(apiKeyOverlayAction("sk-ant-abc123\n", {})).toEqual({ kind: "append", ch: "sk-ant-abc123" });
    expect(apiKeyOverlayAction("sk-ant-abc123\r\n", {})).toEqual({ kind: "append", ch: "sk-ant-abc123" });
  });
  it("drops the spaces copied around a key instead of rejecting the whole paste", () => {
    expect(apiKeyOverlayAction(" sk-ant-abc123 ", {})).toEqual({ kind: "append", ch: "sk-ant-abc123" });
    expect(apiKeyOverlayAction(" sk-ant-abc123 \n", {})).toEqual({ kind: "append", ch: "sk-ant-abc123" });
    expect(apiKeyOverlayAction(" ", {})).toEqual({ kind: "noop" });
  });
  it("digits 1-9 are always typed into the key, never hijacked as vendor quick-picks (BUG-005)", () => {
    expect(apiKeyOverlayAction("1", {}, true)).toEqual({ kind: "append", ch: "1" });
    expect(apiKeyOverlayAction("2", {}, true)).toEqual({ kind: "append", ch: "2" });
    expect(apiKeyOverlayAction("9", {}, true)).toEqual({ kind: "append", ch: "9" });
    expect(apiKeyOverlayAction("2", {}, false)).toEqual({ kind: "append", ch: "2" });
  });
});

describe("ApiKeyOverlay (render + masking)", () => {
  it("keeps every rendered row within narrow terminals", () => {
    for (const columns of [40, 20, 16]) {
      const frame = render(<ApiKeyOverlay theme={defaultTuiTheme} columns={columns} onSubmit={() => {}} />).lastFrame() ?? "";
      for (const line of frame.split("\n")) expect(line.length, line).toBeLessThanOrEqual(columns);
    }
  });

  it("a bracketed paste stores the key itself, not `[200~<key>[201~`", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<ApiKeyOverlay theme={defaultTuiTheme} onSubmit={onSubmit} />);
    stdin.write("\x1b[200~");
    stdin.write("sk-ant-abc123");
    stdin.write("\x1b[201~");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("anthropic", "sk-ant-abc123"));
  });

  it("a key whose prefix belongs to one provider is saved for that provider, not for the first row", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<ApiKeyOverlay theme={defaultTuiTheme} onSubmit={onSubmit} />);
    stdin.write("gsk_test");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("▸  Groq"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("groq", "gsk_test"));
  });

  it("keeps the provider the user picked, whatever the key looks like", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<ApiKeyOverlay theme={defaultTuiTheme} onSubmit={onSubmit} />);
    stdin.write("\x1b[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("▸  OpenAI"));
    stdin.write("gsk_test");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("openai", "gsk_test"));
  });

  it("starts on the provider whose key was refused", () => {
    const frame = render(<ApiKeyOverlay theme={defaultTuiTheme} startVendor="mistral" onSubmit={() => {}} />).lastFrame() ?? "";
    expect(frame).toContain("▸  Mistral");
    expect(frame).toContain("enter an API key");
  });

  it("Ctrl-C closes the overlay (it is never typed into the key)", async () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const { stdin } = render(<ApiKeyOverlay theme={defaultTuiTheme} onSubmit={onSubmit} onCancel={onCancel} />);
    stdin.write("\x03");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    stdin.write("\r");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows vendors + a masked key field; the typed key is NEVER echoed", async () => {
    const onSubmit = vi.fn();
    const { lastFrame, stdin } = render(<ApiKeyOverlay theme={defaultTuiTheme} onSubmit={onSubmit} />);
    expect(lastFrame() ?? "").toContain("enter an API key");
    expect(lastFrame() ?? "").toContain("Anthropic");
    stdin.write("sk-ant-supersecret");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•")); // masked dots appear
    expect(lastFrame() ?? "").not.toContain("supersecret"); // the real key is never shown
    stdin.write("\r"); // submit
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("anthropic", "sk-ant-supersecret"));
  });

  it("an Enter written right behind the key's last character still submits the key", async () => {
    // The handler read the key from the last render, so an Enter in the same tick met an empty key and was dropped.
    const onSubmit = vi.fn();
    const { stdin } = render(<ApiKeyOverlay theme={defaultTuiTheme} onSubmit={onSubmit} />);
    const key = ["abc", "def", "0000"].join("-");
    stdin.write(key);
    stdin.write("\r"); // no wait for the mask in between
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("anthropic", key), { timeout: 2000 });
  });
});

/**
 * TUI-B06 (audit FR-03): the field offered 8 vendors while `/model` lists 34 providers. It now offers every
 * vendor that takes a key, six rows at a time, and a `/model` pick opens it for the picked vendor alone.
 */
describe("ApiKeyOverlay — every key vendor, and one vendor's field (FR-03)", () => {
  // Not secret-shaped: a test value, built from parts.
  const testKey = ["tg", "test", "0000", "key"].join("");

  it("lists every Connect vendor that takes a key, labelled from VENDOR_PROFILES", () => {
    expect(API_KEY_OVERLAY_VENDORS.map((v) => v.id)).toEqual(CONNECT_VENDORS.filter((v) => VENDOR_PROFILES[v].keyless !== true));
    expect(API_KEY_OVERLAY_VENDORS.find((v) => v.id === "doubleword")?.label).toBe("Doubleword");
  });

  it("windows the list so the field keeps its height: the highlight stays visible", () => {
    expect(API_KEY_OVERLAY_VISIBLE_VENDORS).toBe(6);
    expect(apiKeyVendorWindowStart(0, 31)).toBe(0);
    expect(apiKeyVendorWindowStart(12, 31)).toBe(9);
    expect(apiKeyVendorWindowStart(30, 31)).toBe(25);
    expect(apiKeyVendorWindowStart(3, 4)).toBe(0);
  });

  it("↓ scrolls to the last vendor and Enter stores the key for it", async () => {
    const onSubmit = vi.fn();
    const { lastFrame, stdin } = render(<ApiKeyOverlay theme={defaultTuiTheme} onSubmit={onSubmit} />);
    const first = lastFrame() ?? "";
    expect(first).toContain(`↓ ${API_KEY_OVERLAY_VENDORS.length - API_KEY_OVERLAY_VISIBLE_VENDORS} more`);
    expect(first).not.toMatch(/↑ \d+ more/);
    expect(first).toContain("↑/↓ or tab pick vendor · paste key (hidden) · enter save · esc or ctrl-c cancel");
    const vendor = API_KEY_OVERLAY_VENDORS.at(-1)!;
    for (let i = 1; i < API_KEY_OVERLAY_VENDORS.length; i += 1) { stdin.write("\x1b[B"); }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(` ${vendor.label} `));
    const last = lastFrame() ?? "";
    expect(last).toContain(`↑ ${API_KEY_OVERLAY_VENDORS.length - API_KEY_OVERLAY_VISIBLE_VENDORS} more`);
    expect(last).not.toMatch(/↓ \d+ more/);
    expect(last.split("\n").length).toBeLessThanOrEqual(first.split("\n").length);
    stdin.write(testKey);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith(vendor.id, testKey));
  });

  it("opened for one vendor: names it and the model, shows no list, and a leading digit is part of the key", async () => {
    const onSubmit = vi.fn();
    const { lastFrame, stdin } = render(
      <ApiKeyOverlay theme={defaultTuiTheme} vendor="together" switchTo="meta-llama/Llama-3.3-70B-Instruct-Turbo" onSubmit={onSubmit} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Together AI needs an API key");
    expect(frame).toContain("paste it to switch to meta-llama/Llama-3.3-70B-Instruct-Turbo");
    expect(frame).toContain("paste key (hidden) · enter save and switch · esc or ctrl-c cancel");
    expect(frame).not.toContain("Anthropic");
    stdin.write("\x1b[B"); // no list: ↓ changes nothing
    stdin.write("2");
    stdin.write(testKey);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•".repeat(testKey.length + 1)));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("together", `2${testKey}`));
  });

  it("typing a key starting with 2 in the multi-vendor picker keeps Anthropic selected and submits full key (BUG-005)", async () => {
    const onSubmit = vi.fn();
    const { lastFrame, stdin } = render(<ApiKeyOverlay theme={defaultTuiTheme} onSubmit={onSubmit} />);
    stdin.write("2");
    stdin.write("abc9def");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•".repeat(8)));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("anthropic", "2abc9def"));
  });

  it("pressing Enter with an empty key shows a clear warning instead of silently doing nothing (BUG-005)", async () => {
    const onSubmit = vi.fn();
    const { lastFrame, stdin } = render(<ApiKeyOverlay theme={defaultTuiTheme} onSubmit={onSubmit} />);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("paste or type an API key before pressing Enter"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ["a pasted sentence", "the key for my-project", undefined],
    ["a key with a letter that no key has", "abc–123", undefined],
    ["text that was typed before the field was open", undefined, "the key for my-project"],
  ])("says when %s is not taken, until a key is", async (_name, pasted, early) => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <ApiKeyOverlay theme={defaultTuiTheme} vendor="groq" onSubmit={onSubmit} takeEarlyText={() => early ?? ""} />,
    );
    const screen = (): string => (lastFrame() ?? "").replace(/[\s│]+/gu, " ");
    if (pasted !== undefined) stdin.write(`\x1b[200~${pasted}\x1b[201~`);
    await vi.waitFor(() => expect(screen()).toContain(KEY_TEXT_REFUSED));
    stdin.write("abc-123");
    await vi.waitFor(() => expect(screen()).not.toContain(KEY_TEXT_REFUSED));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("groq", "abc-123"));
  });

  it.each([" ", "\x1b[200~ \x1b[201~", "\t"])("says nothing about %j", async (text) => {
    const { stdin, lastFrame } = render(<ApiKeyOverlay theme={defaultTuiTheme} vendor="groq" onSubmit={vi.fn()} />);
    stdin.write(text);
    stdin.write("x");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    expect(lastFrame() ?? "").not.toContain("not taken");
  });
});
