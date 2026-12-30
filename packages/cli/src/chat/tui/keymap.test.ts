import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyKeymapCommand,
  bindingMatches,
  describeTuiKeymap,
  effortDirectionForKeymap,
  fileTuiKeymapStore,
  formatBinding,
  metaChordActs,
  parseBindingSpec,
  resolveTuiKeymap,
  TUI_KEYMAP_ACTIONS,
  tuiKeymapFilePath
} from "./keymap.js";

describe("parseBindingSpec (K1)", () => {
  it("parses ctrl/meta chords case- and order-insensitively", () => {
    expect(parseBindingSpec("ctrl+p")).toEqual({ ok: true, binding: { ctrl: true, meta: false, input: "p" } });
    expect(parseBindingSpec("Meta+K")).toEqual({ ok: true, binding: { ctrl: false, meta: true, input: "k" } });
    expect(parseBindingSpec("ctrl+,")).toEqual({ ok: true, binding: { ctrl: true, meta: false, input: "," } });
    expect(parseBindingSpec("ctrl+.")).toEqual({ ok: true, binding: { ctrl: true, meta: false, input: "." } });
  });

  it("accepts Enter as a named key, including modified Enter", () => {
    expect(parseBindingSpec("Enter")).toEqual({ ok: true, binding: { ctrl: false, meta: false, input: "enter" } });
    expect(parseBindingSpec("ctrl+shift+return")).toEqual({
      ok: true,
      binding: { ctrl: true, meta: false, shift: true, input: "enter" }
    });
    expect(parseBindingSpec("shift+p").ok).toBe(false);
  });

  it("rejects plain keys, unknown modifiers, and reserved chords", () => {
    expect(parseBindingSpec("p").ok).toBe(false);
    expect(parseBindingSpec("hyper+p").ok).toBe(false);
    expect(parseBindingSpec("ctrl+c").ok).toBe(false); // interrupt is not rebindable
    expect(parseBindingSpec("ctrl+u").ok).toBe(false); // composer line editing is reserved
  });
});

describe("resolveTuiKeymap (K1)", () => {
  it("defaults resolve cleanly and match the live chords", () => {
    const r = resolveTuiKeymap({});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(formatBinding(r.keymap.get("palette")!)).toBe("ctrl+p");
    expect(formatBinding(r.keymap.get("newline")!)).toBe("ctrl+j");
    expect(formatBinding(r.keymap.get("submit")!)).toBe("enter");
    expect(bindingMatches(r.keymap.get("sessions")!, "x", { ctrl: true, meta: false })).toBe(true);
    expect(bindingMatches(r.keymap.get("submit")!, "", { ctrl: false, meta: false, return: true })).toBe(true);
  });

  it("supports rebinding both sides of the Enter/newline split", () => {
    const submit = applyKeymapCommand({}, "set", "submit", "ctrl+enter");
    expect(submit.ok).toBe(true);
    if (!submit.ok) return;
    const newline = applyKeymapCommand(submit.overrides, "set", "newline", "enter");
    expect(newline.ok).toBe(true);
    if (!newline.ok) return;
    expect(formatBinding(newline.keymap.get("newline")!)).toBe("enter");
    expect(formatBinding(newline.keymap.get("submit")!)).toBe("ctrl+enter");
    expect(bindingMatches(newline.keymap.get("newline")!, "", { ctrl: false, meta: false, return: true })).toBe(true);
    expect(bindingMatches(newline.keymap.get("submit")!, "", { ctrl: true, meta: false, return: true })).toBe(true);
  });

  it("rejects two actions on one chord", () => {
    const r = resolveTuiKeymap({ palette: "ctrl+x" }); // collides with sessions
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("conflict");
  });
});

describe("applyKeymapCommand (K1)", () => {
  it("set rebinds live and reset restores", () => {
    const set = applyKeymapCommand({}, "set", "palette", "ctrl+n");
    expect(set.ok).toBe(true);
    if (!set.ok) return;
    expect(formatBinding(set.keymap.get("palette")!)).toBe("ctrl+n");
    const reset = applyKeymapCommand(set.overrides, "reset", "palette");
    expect(reset.ok).toBe(true);
    if (!reset.ok) return;
    expect(formatBinding(reset.keymap.get("palette")!)).toBe("ctrl+p");
  });

  it("a conflicting set mutates NOTHING", () => {
    const r = applyKeymapCommand({}, "set", "palette", "ctrl+g"); // editor's chord
    expect(r.ok).toBe(false);
  });

  it("refuses chords App or the composer claims before any keymap lookup (they could never fire)", () => {
    // `/keymap set palette ctrl+t` used to answer ✓ while ⌃T kept opening the transcript pager and
    // ⌃P was unbound — the palette became unreachable until `/keymap reset`.
    for (const chord of ["ctrl+t", "ctrl+s", "ctrl+y", "ctrl+z", "meta+b", "meta+f"]) {
      const r = applyKeymapCommand({}, "set", "palette", chord);
      expect(r.ok, chord).toBe(false);
      if (!r.ok) { expect(r.reason).toContain("reserved"); }
    }
    expect(parseBindingSpec("ctrl+t")).toEqual({ ok: false, reason: "ctrl+t is reserved (transcript pager)" });
  });

  it("refuses ctrl+d (exits on an empty prompt) and ctrl+i/m/h (Tab, Enter and Backspace on legacy terminals)", () => {
    for (const chord of ["ctrl+d", "ctrl+i", "ctrl+m", "ctrl+h"]) {
      const r = applyKeymapCommand({}, "set", "history-search", chord);
      expect(r.ok, chord).toBe(false);
      if (!r.ok) { expect(r.reason).toContain("reserved"); }
    }
  });

  it("says what a chord does already and names two free ones", () => {
    const refusal = (action: string, key: string, saved = {}): string => {
      const r = applyKeymapCommand(saved, "set", action, key);
      return r.ok ? "accepted" : r.reason;
    };
    expect(refusal("palette", "Ctrl+T")).toBe("ctrl+t is reserved (transcript pager). Free: ctrl+n, ctrl+q");
    expect(refusal("palette", "ctrl+o")).toBe("accepted"); // an action on this key keeps it: all steps have none then
    expect(refusal("palette", "ctrl+x")).toBe("ctrl+x is taken by sessions: switch session (resume picker). Free: ctrl+n, ctrl+q");
    expect(refusal("palette", "ctrl+d", { editor: "ctrl+n" })).toBe("ctrl+d is reserved (leaves the chat). Free: ctrl+q, meta+g");
    expect(refusal("palette", "ctrl+j")).toContain("inserts a newline");
    expect(refusal("palette", "meta+,")).toContain("lowers the reasoning effort");
    expect(refusal("newline", "ctrl+j")).toBe("accepted");
    expect(refusal("effort-down", "meta+,")).toBe("accepted");
    expect(refusal("palette", "ctrl+p")).toBe("accepted"); // the one it has
    expect(refusal("palette", "alt+b")).toBe("meta+b is reserved (composer word motion). Free: ctrl+n, ctrl+q");
    for (const typed of ["constructor", "__proto__", "ctrl+constructor", "toString"])
      expect(refusal("palette", typed)).toMatch(/^binding must be /u);
  });

  it("refuses a character with two modifiers, which the chat or the terminal takes for another key", () => {
    const refusal = (key: string): string => {
      const r = applyKeymapCommand({}, "set", "palette", key);
      return r.ok ? "accepted" : r.reason;
    };
    for (const more of ["ctrl+shift+", "ctrl+alt+"]) {
      expect(refusal(`${more}t`)).toMatch(/ is reserved \(transcript pager\)\. Free: ctrl\+n, ctrl\+q$/u);
      expect(refusal(`${more}c`)).toContain("is reserved (interrupt/exit)");
      expect(refusal(`${more}d`)).toContain("is reserved (leaves the chat)");
      expect(refusal(`${more}n`)).toContain("is not what most terminals send");
    }
    expect(refusal("alt+shift+n")).toContain("is not what most terminals send");
    expect(refusal("ctrl+1")).toContain("is not what most terminals send");
    expect(refusal("meta+1")).toBe("accepted");
    expect(applyKeymapCommand({}, "set", "submit", "ctrl+shift+enter").ok).toBe(true);
  });

  it("names free chords that it accepts, for every action, also when the first ones are in use", () => {
    let saved: Readonly<Record<string, string>> = {};
    for (const { action } of TUI_KEYMAP_ACTIONS) {
      const r = applyKeymapCommand(saved, "set", action, "ctrl+t");
      const free = r.ok ? [] : (r.reason.split("Free: ")[1] ?? "").split(", ");
      expect(free).toHaveLength(2);
      for (const chord of free) expect(applyKeymapCommand(saved, "set", action, chord).ok, chord).toBe(true);
      saved = { ...saved, [action]: free[0]! };
    }
  });

  it("gives an example in its usage line that works", () => {
    const usage = applyKeymapCommand({}, "set");
    const [, action, key] = /\/keymap set (\S+) ([^)\s]+)\)/u.exec(usage.ok ? "" : usage.reason) ?? [];
    expect(applyKeymapCommand({}, "set", action, key).ok).toBe(true);
  });

  it("unknown actions and malformed keys are typed errors", () => {
    expect(applyKeymapCommand({}, "set", "warp", "ctrl+n").ok).toBe(false);
    expect(applyKeymapCommand({}, "set", "palette", "banana").ok).toBe(false);
  });

  it("describeTuiKeymap lists every action with its ACTIVE chord", () => {
    const set = applyKeymapCommand({}, "set", "editor", "ctrl+n");
    if (!set.ok) throw new Error("setup failed");
    const text = describeTuiKeymap(set.keymap);
    expect(text).toContain("ctrl+n");
    expect(text).toContain("history-search");
    expect(text).toContain("effort-down");
    expect(text).toContain("ctrl+.");
  });

  it("matches portable Ctrl punctuation and keeps the legacy Alt fallback", () => {
    const keymap = resolveTuiKeymap({});
    if (!keymap.ok) throw new Error(keymap.reason);
    expect(effortDirectionForKeymap(keymap.keymap, ",", { ctrl: true, meta: false })).toBe("down");
    expect(effortDirectionForKeymap(keymap.keymap, ".", { ctrl: true, meta: false })).toBe("up");
    expect(effortDirectionForKeymap(keymap.keymap, ".", { ctrl: false, meta: true })).toBe("up");
    expect(effortDirectionForKeymap(keymap.keymap, ",", { ctrl: false, meta: false })).toBeUndefined();
  });
});

describe("fileTuiKeymapStore (K1)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "omega-keymap-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("round-trips overrides and tolerates a missing/corrupt file", () => {
    const store = fileTuiKeymapStore(path.join(dir, "keymap.json"));
    expect(store.load()).toEqual({});
    store.save({ palette: "ctrl+n" });
    expect(store.load()).toEqual({ palette: "ctrl+n" });
    const bad = fileTuiKeymapStore(path.join(dir, "nope", "..", "keymap.json"));
    expect(bad.load()).toEqual({ palette: "ctrl+n" }); // same resolved path still reads
  });

  it("drops unknown actions and non-string values on load", () => {
    const file = path.join(dir, "keymap2.json");
    const store = fileTuiKeymapStore(file);
    store.save({ palette: "ctrl+n", bogus: "ctrl+z" } as never);
    expect(store.load()).toEqual({ palette: "ctrl+n" });
  });

  it("leaves out only the saved chords that never reach their action", () => {
    const store = fileTuiKeymapStore(path.join(dir, "keymap3.json"));
    store.save({ palette: "ctrl+t", sessions: "ctrl+o", editor: "banana", "history-search": "ctrl+l" });
    expect(store.load()).toEqual({ sessions: "ctrl+o", "history-search": "ctrl+l" });
    store.save({ palette: "ctrl+shift+n", sessions: "ctrl+shift+t", editor: "ctrl+alt+t" });
    expect(store.load()).toEqual({ palette: "ctrl+shift+n" }); // some terminals send that one
    store.save({ palette: "ctrl+t", sessions: "ctrl+p" }); // another action has the default of the palette
    expect(store.load()).toEqual({ palette: "ctrl+n", sessions: "ctrl+p" });
    expect(resolveTuiKeymap(store.load()).ok).toBe(true);
  });

  it("defaults to the connect home dir ($OMEGA_HOME / profile-aware), like the neighboring stores", () => {
    expect(tuiKeymapFilePath({ OMEGA_HOME: dir })).toBe(path.join(dir, "tui-keymap.json"));
    expect(tuiKeymapFilePath({ OMEGA_HOME: dir, OMEGA_PROFILE: "work" })).toBe(
      path.join(dir, "profiles", "work", "tui-keymap.json")
    );
  });
});

describe("metaChordActs (input guard rule 6)", () => {
  const resolved = resolveTuiKeymap({});
  if (!resolved.ok) throw new Error("default keymap must resolve");
  const keymap = resolved.keymap;

  it("an overlay ignores Alt chords, so a merged ESC + key splits into Esc then the key", () => {
    expect(metaChordActs("x", { composerFocused: false, draft: "", keymap })).toBe(false);
  });
});
