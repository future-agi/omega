import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { OMEGA_COMPUTER_USE_EVENT_PROTOCOL, type ComputerUseEvent, type ComputerUseEventKind, type ComputerUseScreenshotRef } from "./session-record.js";
import { renderComputerUseReplayHtml as renderReplay, type ComputerUseReplayOptions } from "./session-replay.js";

// The renderer shows typed text by default. These tests cover the opt-out, so they pass showTypedText: false
// unless a test sets it; typed-text-redaction.test.ts covers the default.
const renderComputerUseReplayHtml = (events: readonly ComputerUseEvent[], options: ComputerUseReplayOptions = {}) =>
  renderReplay(events, { showTypedText: false, ...options });

let seq = 0;
function ev(kind: ComputerUseEventKind, fields: Partial<ComputerUseEvent> = {}): ComputerUseEvent {
  seq += 1;
  return { protocol: OMEGA_COMPUTER_USE_EVENT_PROTOCOL, seq, at: `2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`, kind, ...fields };
}
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
function ref(bytes: Uint8Array = png, over: Partial<ComputerUseScreenshotRef> = {}): ComputerUseScreenshotRef {
  return { id: "shot-1", mimeType: "image/png", bytes: bytes.length, sha256: sha(bytes), width: 4, height: 3, ...over };
}
const shotEvents = (r: ComputerUseScreenshotRef) => [ev("screenshot", { screenshot: r })];
const b64 = Buffer.from(png).toString("base64");

describe("session replay html", () => {
  it("renders a row for every event kind in seq order", async () => {
    seq = 0;
    const events = [
      ev("session.started"),
      ev("action", { tool: "computer_click", action: { type: "click", x: 5, y: 6, button: "left", clicks: 1 }, risk: "medium", activeWindow: "xedit" }),
      ev("action.refused", { action: { type: "key", keys: "ctrl+q" }, detail: "policy" }),
      ev("action.failed", { action: { type: "wait", ms: 10 }, detail: "boom" }),
      ev("screenshot", { screenshot: ref() }),
      ev("takeover.started", { detail: "person" }),
      ev("takeover.ended"),
      ev("session.stopped")
    ];
    const html = await renderComputerUseReplayHtml(events);
    expect((html.match(/<tr /g) ?? []).length).toBe(events.length);
    let last = -1;
    for (const e of events) {
      const at = html.indexOf(`data-seq="${e.seq}"`);
      expect(at).toBeGreaterThan(last);
      last = at;
    }
    for (const k of ["session.started", "action.refused", "action.failed", "takeover.started", "takeover.ended", "session.stopped"]) expect(html).toContain(k);
    expect(html).toContain("click 5,6");
    expect(html).toContain("xedit");
    expect(html).toContain("medium");
    expect(html).toContain("2026-01-01T00:00:02.000Z");
  });

  it("reads an open_url event back, without its query", async () => {
    seq = 0;
    const html = await renderComputerUseReplayHtml([ev("action", { tool: "computer_open_url", action: { type: "open_url", url: "https://example.com/docs" }, risk: "medium" })]);
    expect((html.match(/<tr /g) ?? []).length).toBe(1);
    expect(html).toContain("open_url");
    expect(html).toContain("example.com/docs");
  });

  it("escapes every untrusted text field", async () => {
    seq = 0;
    const evil = '"><img src=x onerror=alert(1)>';
    const html = await renderComputerUseReplayHtml(
      [ev("action.failed", { action: { type: "open_app", app: "<b>app</b>" }, detail: evil, activeWindow: "it's & <script>x</script>", tool: "<i>t</i>" })],
      { title: "<script>alert(1)</script>" }
    );
    for (const raw of ["<script>", evil, "<img", "<b>app", "<i>t", "it's"]) expect(html).not.toContain(raw);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("it&#39;s &amp; &lt;script&gt;x&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;app&lt;/b&gt;");
  });

  it("is self-contained: CSP present, no script, no http url", async () => {
    seq = 0;
    const html = await renderComputerUseReplayHtml([ev("session.started"), ...shotEvents(ref())], { loadScreenshot: async () => png });
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`);
    expect(html).not.toContain("<script");
    expect(html).not.toMatch(/https?:/i);
    expect(html).not.toMatch(/<link|@import|url\(/i);
  });

  it("embeds a screenshot only when its sha256 matches and it fits the cap", async () => {
    seq = 0;
    const ok = await renderComputerUseReplayHtml(shotEvents(ref()), { loadScreenshot: async () => png });
    expect(ok).toContain(`src="data:image/png;base64,${b64}"`);

    const other = new Uint8Array([9, 9, 9]);
    const bad = await renderComputerUseReplayHtml(shotEvents(ref()), { loadScreenshot: async () => other });
    expect(bad).toContain("image does not match the record");
    expect(bad).not.toContain("data:image/png");

    const big = await renderComputerUseReplayHtml(shotEvents(ref()), { loadScreenshot: async () => png, maxScreenshotBytes: 4 });
    expect(big).not.toContain("data:image/png");
    expect(big).toContain("shot-1");
    expect(big).toContain(sha(png));

    const missing = await renderComputerUseReplayHtml(shotEvents(ref()), { loadScreenshot: async () => undefined });
    expect(missing).not.toContain("data:image/png");
    expect(missing).toContain("shot-1");

    const noLoader = await renderComputerUseReplayHtml(shotEvents(ref()));
    expect(noLoader).toContain("shot-1");
    expect(noLoader).not.toContain("data:image/png");
  });

  it("does not trust ref.bytes to bypass the cap", async () => {
    seq = 0;
    const html = await renderComputerUseReplayHtml(shotEvents(ref(png, { bytes: 1 })), { loadScreenshot: async () => png, maxScreenshotBytes: 4 });
    expect(html).not.toContain("data:image/png");
  });

  it("escapes the screenshot ref id", async () => {
    seq = 0;
    const html = await renderComputerUseReplayHtml(shotEvents(ref(png, { id: '"><svg onload=x>' })));
    expect(html).not.toContain("<svg");
    expect(html).toContain("&lt;svg onload=x&gt;");
  });

  it("marks take-over spans and refused or failed rows", async () => {
    seq = 0;
    const events = [
      ev("action", { action: { type: "wait", ms: 1 } }),
      ev("takeover.started"),
      ev("action", { action: { type: "wait", ms: 2 } }),
      ev("takeover.ended"),
      ev("action", { action: { type: "wait", ms: 3 } }),
      ev("action.refused", { action: { type: "wait", ms: 4 } }),
      ev("action.failed", { action: { type: "wait", ms: 5 } })
    ];
    const html = await renderComputerUseReplayHtml(events);
    const row = (n: number) => html.split("<tr ").find((r) => r.includes(`data-seq="${n}"`)) ?? "";
    expect(row(1)).not.toContain("takeover");
    for (const n of [2, 3, 4]) expect(row(n)).toContain("takeover");
    expect(row(5)).not.toContain("takeover");
    expect(row(6)).toContain("refused");
    expect(row(7)).toContain("failed");
    expect(row(5)).not.toMatch(/refused|failed/);
  });

  it("an unended take-over stays marked to the end", async () => {
    seq = 0;
    const html = await renderComputerUseReplayHtml([ev("takeover.started"), ev("action", { action: { type: "wait", ms: 1 } })]);
    expect(html.split("<tr ").find((r) => r.includes('data-seq="2"'))).toContain("takeover");
  });

  it("shows only the length of typed text by default, and a cut escaped form with showTypedText", async () => {
    seq = 0;
    const secret = "hunter2-<b>PASSWORD</b>-" + "x".repeat(60);
    const events = [ev("action", { action: { type: "type", text: secret } })];
    const hidden = await renderComputerUseReplayHtml(events);
    expect(hidden).toContain(`type (${secret.length} characters)`);
    expect(hidden).not.toContain("hunter2");
    expect(hidden).not.toContain("PASSWORD");

    const shown = await renderComputerUseReplayHtml(events, { showTypedText: true });
    expect(shown).toContain("hunter2-&lt;b&gt;PASSWORD&lt;/b&gt;-");
    expect(shown).toContain("...");
    expect(shown).not.toContain("<b>PASSWORD");
    expect(shown).not.toContain(secret);
    expect(shown).not.toContain("x".repeat(41));
  });

  describe("malformed records", () => {
    const wait = (ms: number) => ev("action", { action: { type: "wait", ms } });
    const bad = (over: Record<string, unknown>) => ev("action", over as Partial<ComputerUseEvent>);
    const triggers: Array<[string, () => unknown]> = [
      ["action:null", () => bad({ action: null })],
      ["type action with no text", () => bad({ action: { type: "type" } })],
      ["drag action with no from", () => bad({ action: { type: "drag", to: { x: 1, y: 2 }, button: "left" } })],
      ["screenshot:null", () => ev("screenshot", { screenshot: null as unknown as ComputerUseScreenshotRef })],
      ["unknown action type", () => bad({ action: { type: "<b>explode</b>" } })],
      ["action that is a string", () => bad({ action: "click" })]
    ];
    for (const [name, make] of triggers) {
      it(`keeps the rest of the replay when a row has ${name}`, async () => {
        seq = 0;
        const events = [wait(1), make() as ComputerUseEvent, wait(3)];
        const html = await renderComputerUseReplayHtml(events, { loadScreenshot: async () => png });
        expect(html).toContain("unreadable event");
        expect(html).toContain("wait 1ms");
        expect(html).toContain("wait 3ms");
        expect(html).not.toContain("undefined");
        expect(html).not.toContain("<b>explode");
        expect((html.match(/<tr /g) ?? []).length).toBe(3);
      });
    }

    it("keeps the rest of the replay when an entry is null or not an object", async () => {
      seq = 0;
      const events = [wait(1), null, 7, "x", wait(2)] as unknown as ComputerUseEvent[];
      const html = await renderComputerUseReplayHtml(events);
      expect(html).toContain("wait 1ms");
      expect(html).toContain("wait 2ms");
      expect((html.match(/unreadable event/g) ?? []).length).toBe(3);
    });

    it("survives a throwing getter, a revoked proxy and a non-array input", async () => {
      seq = 0;
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      const getter = { seq: 1, get kind() { throw new Error("x"); } };
      const html = await renderComputerUseReplayHtml([getter, proxy, wait(3)] as unknown as ComputerUseEvent[]);
      expect((html.match(/unreadable event/g) ?? []).length).toBe(2);
      expect(html).toContain("wait 3ms");
      for (const bad of [null, undefined, {}]) {
        const empty = await renderComputerUseReplayHtml(bad as unknown as ComputerUseEvent[]);
        expect(empty).toContain("<tbody>");
      }
    });

    it("hides the detail of a key sequence row in the default mode", async () => {
      seq = 0;
      const html = await renderComputerUseReplayHtml([ev("action.failed", { action: { type: "key", keys: "h u n t e r" }, detail: "could not press: h u n t e r" })]);
      expect(html).toContain("detail hidden");
      expect(html).not.toContain("could not press");
    });

    it("renders hostile non-string fields escaped and without throwing", async () => {
      seq = 0;
      const hostile = { toString() { throw new Error("boom"); } };
      const html = await renderComputerUseReplayHtml([
        bad({ at: hostile, kind: Object.create(null), risk: "<i>r</i>", activeWindow: Symbol("s") }),
        wait(2)
      ]);
      expect(html).toContain("wait 2ms");
      expect(html).not.toContain("<i>r");
    });
  });

  describe("size budget", () => {
    it("embeds images until maxTotalScreenshotBytes is used up, then shows the ref", async () => {
      seq = 0;
      const events = Array.from({ length: 6 }, (_, i) => ev("screenshot", { screenshot: ref(png, { id: `shot-${i}` }) }));
      const html = await renderComputerUseReplayHtml(events, { loadScreenshot: async () => png, maxTotalScreenshotBytes: png.length * 2 + 1 });
      expect((html.match(/data:image\/png/g) ?? []).length).toBe(2);
      for (const i of [2, 3, 4, 5]) expect(html).toContain(`shot-${i} ·`);
      expect(html).toContain(sha(png));
    });

    it("defaults the total budget to 50 MiB of raw PNG", async () => {
      seq = 0;
      const big = new Uint8Array(4 * 1024 * 1024);
      big.set(png);
      const events = Array.from({ length: 14 }, (_, i) => ev("screenshot", { screenshot: ref(big, { id: `big-${i}` }) }));
      const html = await renderComputerUseReplayHtml(events, { loadScreenshot: async () => big, maxScreenshotBytes: 5 * 1024 * 1024 });
      expect((html.match(/data:image\/png/g) ?? []).length).toBe(12);
      expect(html).toContain("big-13 ·");
    });

    it("falls back to the defaults for a non-finite or negative limit", async () => {
      seq = 0;
      for (const v of [Number.NaN, -1, Number.POSITIVE_INFINITY * -1]) {
        const html = await renderComputerUseReplayHtml(shotEvents(ref()), { loadScreenshot: async () => png, maxScreenshotBytes: v, maxTotalScreenshotBytes: v });
        expect(html).toContain("data:image/png");
      }
      const tiny = await renderComputerUseReplayHtml(shotEvents(ref()), { loadScreenshot: async () => new Uint8Array(6 * 1024 * 1024), maxScreenshotBytes: Number.NaN });
      expect(tiny).not.toContain("data:image/png");
    });
  });

  describe("ordering", () => {
    it("sorts a shuffled input by seq and marks take-over spans on the sorted rows", async () => {
      const at = "2026-01-01T00:00:00.000Z";
      const mk = (n: number, kind: ComputerUseEventKind, ms = n): ComputerUseEvent =>
        ({ protocol: OMEGA_COMPUTER_USE_EVENT_PROTOCOL, seq: n, at, kind, ...(kind === "action" ? { action: { type: "wait", ms } as const } : {}) });
      const sorted = [mk(1, "action"), mk(2, "takeover.started"), mk(3, "action"), mk(4, "takeover.ended"), mk(5, "action")];
      const shuffled = [sorted[3]!, sorted[0]!, sorted[4]!, sorted[2]!, sorted[1]!];
      const html = await renderComputerUseReplayHtml(shuffled);
      const order = [...html.matchAll(/data-seq="(\d+)"/g)].map((m) => Number(m[1]));
      expect(order).toEqual([1, 2, 3, 4, 5]);
      const row = (n: number) => html.split("<tr ").find((r) => r.includes(`data-seq="${n}"`)) ?? "";
      expect(row(1)).not.toContain("takeover");
      for (const n of [2, 3, 4]) expect(row(n)).toContain("takeover");
      expect(row(5)).not.toContain("takeover");
    });

    it("sorts a non-finite seq last and keeps take-over state consistent", async () => {
      const at = "t";
      const mk = (n: unknown, kind: ComputerUseEventKind): ComputerUseEvent => ({ protocol: OMEGA_COMPUTER_USE_EVENT_PROTOCOL, seq: n as number, at, kind });
      const html = await renderComputerUseReplayHtml([mk(Number.NaN, "session.stopped"), mk(2, "takeover.ended"), mk("<b>x</b>", "session.stopped"), mk(1, "takeover.started"), mk(3, "session.started")]);
      const order = [...html.matchAll(/data-seq="([^"]*)"/g)].map((m) => m[1]);
      expect(order).toEqual(["1", "2", "3", "NaN", "&lt;b&gt;x&lt;/b&gt;"]);
      const row = (n: string) => html.split("<tr ").find((r) => r.includes(`data-seq="${n}"`)) ?? "";
      expect(row("3")).not.toContain("takeover");
      expect(row("NaN")).not.toContain("takeover");
    });
  });

  describe("leaks in the default mode", () => {
    it("shows only the number of keys for a key sequence, and a single chord as is", async () => {
      seq = 0;
      const html = await renderComputerUseReplayHtml([
        ev("action", { action: { type: "key", keys: "h u n t e r 2 Return" } }),
        ev("action", { action: { type: "key", keys: "ctrl+s" } })
      ]);
      expect(html).toContain("key (8 keys)");
      expect(html).not.toContain("hunter");
      expect(html).not.toContain("h u n t e r");
      expect(html).toContain("key ctrl+s");
      const shown = await renderComputerUseReplayHtml([ev("action", { action: { type: "key", keys: "h u n t e r 2 Return" } })], { showTypedText: true });
      expect(shown).toContain("key h u n t e r 2 Return");
    });

    it("hides the detail of a type row unless showTypedText is set", async () => {
      seq = 0;
      const events = [ev("action.failed", { action: { type: "type", text: "abc" }, detail: "could not run: ls -la /secret" }), ev("action.failed", { action: { type: "wait", ms: 1 }, detail: "plain failure" })];
      const html = await renderComputerUseReplayHtml(events);
      expect(html).toContain("detail hidden");
      expect(html).not.toContain("/secret");
      expect(html).toContain("plain failure");
      const shown = await renderComputerUseReplayHtml(events, { showTypedText: true });
      expect(shown).toContain("could not run: ls -la /secret");
    });
  });

  describe("embedding checks", () => {
    it("refuses bytes that are not a PNG even when the sha256 matches", async () => {
      seq = 0;
      const notPng = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const html = await renderComputerUseReplayHtml(shotEvents(ref(notPng)), { loadScreenshot: async () => notPng });
      expect(html).not.toContain("data:image/png");
      expect(html).toContain("shot-1");
    });

    it("compares the sha256 case-insensitively", async () => {
      seq = 0;
      const html = await renderComputerUseReplayHtml(shotEvents(ref(png, { sha256: sha(png).toUpperCase() })), { loadScreenshot: async () => png });
      expect(html).toContain("data:image/png");
    });

    it("escapes the img alt on the embed path", async () => {
      seq = 0;
      const html = await renderComputerUseReplayHtml(shotEvents(ref(png, { id: '"><svg onload=x>' })), { loadScreenshot: async () => png });
      expect(html).toContain("data:image/png");
      expect(html).not.toContain("<svg");
      expect(html).toContain('alt="screenshot &quot;&gt;&lt;svg onload=x&gt;"');
    });

    it("shows the ref and a warning when the loader throws", async () => {
      seq = 0;
      const html = await renderComputerUseReplayHtml(shotEvents(ref()), { loadScreenshot: async () => { throw new Error("disk"); } });
      expect(html).toContain("image could not be loaded");
      expect(html).toContain("shot-1");
      expect(html).not.toContain("disk");
    });

    it("skips the loader when ref.bytes is over the cap", async () => {
      seq = 0;
      let calls = 0;
      await renderComputerUseReplayHtml(shotEvents(ref(png, { bytes: 100 })), { loadScreenshot: async () => { calls += 1; return png; }, maxScreenshotBytes: 10 });
      expect(calls).toBe(0);
    });

    it("escapes hostile at, kind, risk and seq", async () => {
      seq = 0;
      const e = { protocol: OMEGA_COMPUTER_USE_EVENT_PROTOCOL, seq: "<s>1</s>", at: "<a>t</a>", kind: "<k>x</k>", risk: "<r>hi</r>" } as unknown as ComputerUseEvent;
      const html = await renderComputerUseReplayHtml([e]);
      for (const raw of ["<s>", "<a>", "<k>", "<r>"]) expect(html).not.toContain(raw);
      for (const esc of ["&lt;s&gt;1", "&lt;a&gt;t", "&lt;k&gt;x", "&lt;r&gt;hi"]) expect(html).toContain(esc);
    });
  });

  describe("r3: typed keys, hostile values, the loader budget", () => {
    const keyHtml = (keys: string[], opts = {}) => {
      seq = 0;
      return renderComputerUseReplayHtml(keys.map((k) => ev("action", { action: { type: "key", keys: k } })), opts);
    };

    it("does not spell text out of one printable key per event", async () => {
      const html = await keyHtml(["h", "u", "n", "t", "e", "r", "2"]);
      expect(html).not.toMatch(/key [a-z0-9]</);
      expect((html.match(/key \(hidden\)/g) ?? []).length).toBe(7);
    });

    it("hides a single long token and separators other than whitespace", async () => {
      const html = await keyHtml(["hunter2", "h,u,n", "h;u;n", "shift+a"]);
      for (const raw of ["hunter2", "h,u,n", "h;u;n", "shift+a"]) expect(html).not.toContain(raw);
      expect((html.match(/key \(hidden\)/g) ?? []).length).toBe(4);
    });

    it("counts the keys of a mixed sequence and hides its detail", async () => {
      seq = 0;
      const html = await renderComputerUseReplayHtml([ev("action.failed", { action: { type: "key", keys: "ctrl+a h u" }, detail: "could not press h u" })]);
      expect(html).toContain("key (3 keys)");
      expect(html).toContain("detail hidden");
      expect(html).not.toContain("could not press");
    });

    it("hides the detail of a single printable key", async () => {
      seq = 0;
      const html = await renderComputerUseReplayHtml([ev("action.failed", { action: { type: "key", keys: "h" }, detail: "no such key h" })]);
      expect(html).toContain("detail hidden");
      expect(html).not.toContain("no such key");
    });

    it("keeps real chords visible, with their detail", async () => {
      const html = await keyHtml(["ctrl+s", "Return", "alt+F4", "Tab", "super+l", "Page_Up", "F12", "Up", "ctrl+shift+t"]);
      for (const k of ["key ctrl+s", "key Return", "key alt+F4", "key Tab", "key super+l", "key Page_Up", "key F12", "key Up", "key ctrl+shift+t"]) expect(html).toContain(k);
      seq = 0;
      const failed = await renderComputerUseReplayHtml([ev("action.failed", { action: { type: "key", keys: "ctrl+s" }, detail: "blocked" })]);
      expect(failed).toContain("blocked");
    });

    it("shows every key with showTypedText", async () => {
      const html = await keyHtml(["hunter2"], { showTypedText: true });
      expect(html).toContain("key hunter2");
    });

    const hostileValues: Array<[string, () => unknown]> = [
      ["a throwing toString", () => ({ toString() { throw new Error("x"); } })],
      ["a throwing Symbol.toPrimitive", () => ({ [Symbol.toPrimitive]() { throw new Error("x"); } })],
      ["a Symbol", () => Symbol("s")],
      ["a null-prototype object", () => Object.create(null)]
    ];
    for (const field of ["seq", "at", "kind", "risk", "activeWindow"]) {
      for (const [name, make] of hostileValues) {
        it(`survives ${name} in ${field}`, async () => {
          seq = 0;
          const e = { ...ev("action", { action: { type: "wait", ms: 3 } }), [field]: make() } as unknown as ComputerUseEvent;
          const html = await renderComputerUseReplayHtml([e, ev("action", { action: { type: "wait", ms: 4 } })]);
          expect(html).toContain("wait 3ms");
          expect(html).toContain("wait 4ms");
          expect(html).not.toContain("[object");
        });
      }
    }

    it("hides AltGr and Option characters, which type text", async () => {
      const html = await keyHtml(["altgr+q", "option+e"]);
      expect(html).not.toContain("altgr+q");
      expect(html).not.toContain("option+e");
    });

    it("hides AltGr (ctrl+alt) and macOS Option chords that type text, with their detail", async () => {
      const typed = ["ctrl+alt+q", "ctrl+alt+e", "control+alt+q", "alt+p", "alt+s", "option+s", "ctrl+alt+space"];
      const html = await keyHtml(typed);
      for (const raw of typed) expect(html).not.toContain(`key ${raw}`);
      expect((html.match(/key \(hidden\)/g) ?? []).length).toBe(typed.length);
      seq = 0;
      const failed = await renderComputerUseReplayHtml([ev("action.failed", { action: { type: "key", keys: "alt+p" }, detail: "cannot type pi" })]);
      expect(failed).toContain("detail hidden");
      expect(failed).not.toContain("cannot type pi");
    });

    it("keeps alt+F4, alt+Tab and ctrl+s visible", async () => {
      const html = await keyHtml(["alt+F4", "alt+Tab", "ctrl+s", "ctrl+alt+Delete"]);
      for (const k of ["key alt+F4", "key alt+Tab", "key ctrl+s", "key ctrl+alt+Delete"]) expect(html).toContain(k);
    });

    it("shows the names providers send for non-typing keys as chords", async () => {
      const list = ["ctrl+space", "ctrl+minus", "ctrl+plus", "ctrl+equal", "KP_Enter", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];
      const html = await keyHtml(list);
      for (const k of list) expect(html).toContain(`key ${k}<`);
      // A bare space is hidden too (replay lens r4 P3): shown alone, it reveals the word breaks of text typed one key at a time.
      const bare = await keyHtml(["minus", "equal", "plus", "space", "Space", "SPACE", "KP_Space", " "]);
      expect((bare.match(/key \(hidden\)/g) ?? []).length).toBe(8);
      for (const spelling of ["space", "Space", "SPACE", "KP_Space"]) expect(bare).not.toContain(`key ${spelling}<`);
      expect(bare).not.toContain("key space<");
    });

    it("cuts every text field to a fixed length before escaping", async () => {
      seq = 0;
      const html = await renderComputerUseReplayHtml([
        ev("action", { activeWindow: '"'.repeat(90_000_000), detail: "<".repeat(90_000_000), tool: "&".repeat(1_000_000) }),
        ev("action", { action: { type: "wait", ms: 4 } })
      ]);
      expect(html.length).toBeLessThan(200_000);
      expect(html).toContain("wait 4ms");
      expect(html).not.toContain("unreadable event");
    });

    it("stops adding rows once the output limit is reached", async () => {
      seq = 0;
      const q = "'".repeat(4096);
      const events = Array.from({ length: 1000 }, () => ev("action", { tool: q, risk: q, detail: q, activeWindow: q, action: { type: "open_app", app: q } }));
      const html = await renderComputerUseReplayHtml(events);
      expect(html.length).toBeLessThan(40 * 1024 * 1024);
      expect(html).toContain("output limit was reached");
    }, 120_000);

    it("notes when an index read throws", async () => {
      seq = 0;
      const list = [ev("action", { action: { type: "wait", ms: 5 } }), ev("action", { action: { type: "wait", ms: 6 } })];
      const proxy = new Proxy(list, { get(t, k, r) { if (k === "1") throw new Error("x"); return Reflect.get(t, k, r); } });
      const html = await renderComputerUseReplayHtml(proxy);
      expect(html).toContain("wait 5ms");
      expect(html).toContain('<p class="warn">');
      expect(html).toContain("could not be read");
    });

    it("reads the action once, so an alternating getter cannot show a different key than it hides", async () => {
      for (const start of [0, 1]) {
        seq = 0;
        let n = start;
        const action = { type: "key", get keys() { n += 1; return n % 2 === 0 ? "ctrl+s" : "hunter2"; } };
        const html = await renderComputerUseReplayHtml([ev("action.failed", { action: action as never, detail: "pressed it" })]);
        // One read: the key and its detail are both shown (a chord) or both hidden, never the key hidden with the detail shown or the reverse.
        expect(html).not.toContain("hunter2");
        const shown = html.includes("key ctrl+s");
        expect(html.includes("pressed it")).toBe(shown);
        expect(html.includes("detail hidden")).toBe(!shown);
      }
    });

    it("writes nothing for an object whose toString returns a secret", async () => {
      seq = 0;
      const secret = { toString: () => "hunter2" };
      const html = await renderComputerUseReplayHtml([ev("action", { activeWindow: secret, risk: secret, at: secret } as never)]);
      expect(html).not.toContain("hunter2");
    });

    it("caps the number of events and survives hostile ref width and sha256", async () => {
      const huge = new Proxy([], { get: (t, k) => (k === "length" ? 3e7 : undefined) });
      const html = await renderComputerUseReplayHtml(huge as unknown as ComputerUseEvent[]);
      expect(html).toContain("only the first");
      seq = 0;
      const hostileRef = { id: "a", bytes: 1, sha256: { toString() { throw new Error("x"); } }, width: Symbol("w") } as unknown as ComputerUseScreenshotRef;
      const out = await renderComputerUseReplayHtml([ev("action", { tool: "t1", screenshot: hostileRef })], { loadScreenshot: async () => new Uint8Array(8) });
      expect(out).toContain("t1");
    });

    it("gives an empty replay with a note for a revoked proxy as events", async () => {
      const { proxy, revoke } = Proxy.revocable([], {});
      revoke();
      const html = await renderComputerUseReplayHtml(proxy as unknown as ComputerUseEvent[]);
      expect(html).toContain("<tbody>");
      expect(html).toContain("could not be read");
    });

    it("gives a partial replay for a proxy whose get trap throws", async () => {
      seq = 0;
      const list = [ev("action", { action: { type: "wait", ms: 5 } }), ev("action", { action: { type: "wait", ms: 6 } })];
      const proxy = new Proxy(list, { get(t, k, r) { if (k === "1") throw new Error("x"); return Reflect.get(t, k, r); } });
      const html = await renderComputerUseReplayHtml(proxy);
      expect(html).toContain("wait 5ms");
      expect(html).not.toContain("wait 6ms");
    });

    it("loads one screenshot at a time and never calls the loader once the total budget is used up", async () => {
      seq = 0;
      const events = Array.from({ length: 8 }, (_, i) => ev("screenshot", { screenshot: ref(png, { id: `shot-${i}`, bytes: 0 }) }));
      let calls = 0;
      let active = 0;
      let peak = 0;
      const html = await renderComputerUseReplayHtml(events, {
        maxTotalScreenshotBytes: png.length * 2,
        loadScreenshot: async () => {
          calls += 1;
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
          return png;
        }
      });
      expect((html.match(/data:image\/png/g) ?? []).length).toBe(2);
      expect(calls).toBe(2);
      expect(peak).toBe(1);
    });
  });
});

describe("session replay r4 lens follow-ups", () => {
  const rowsOf = (html: string) => html.split("<tr ").slice(1).filter((r) => r.includes("data-seq"));

  it("hides a bare space and the detail of its row, so word breaks of typed text are not revealed", async () => {
    seq = 0;
    const html = await renderComputerUseReplayHtml([
      ev("action", { action: { type: "key", keys: "h" } }),
      ev("action", { action: { type: "key", keys: "i" } }),
      ev("action.failed", { action: { type: "key", keys: "space" }, detail: "could not press space" }),
      ev("action", { action: { type: "key", keys: "2" } })
    ]);
    expect(html).not.toContain("key space");
    expect(html).not.toContain("could not press space");
    expect((html.match(/key \(hidden\)/g) ?? []).length).toBe(4);
    expect(html).toContain("detail hidden");
  });

  it("hides shift+space and alt+space, and keeps ctrl+space, super+space and cmd+space visible", async () => {
    seq = 0;
    const hidden = await renderComputerUseReplayHtml(["shift+space", "alt+space", "SHIFT+Space"].map((k) => ev("action", { action: { type: "key", keys: k } })));
    expect(hidden).not.toMatch(/key (shift|alt)\+space/i);
    expect((hidden.match(/key \(hidden\)/g) ?? []).length).toBe(3);
    seq = 0;
    const shown = await renderComputerUseReplayHtml(["ctrl+space", "super+space", "cmd+space"].map((k) => ev("action", { action: { type: "key", keys: k } })));
    for (const k of ["ctrl+space", "super+space", "cmd+space"]) expect(shown).toContain(`key ${k}<`);
  });

  it("hides space inside a sequence and counts it", async () => {
    seq = 0;
    const html = await renderComputerUseReplayHtml([ev("action", { action: { type: "key", keys: "ctrl+a space ctrl+v" } })]); // every other token is a visible chord: only the space can hide it
    expect(html).toContain("key (3 keys)");
    expect(html).not.toContain("ctrl+a");
    expect(html).not.toContain("ctrl+v");
  });

  it("never writes the text of a type action in default mode, in the row or its detail", async () => {
    seq = 0;
    const secret = "hunter2-secret";
    const html = await renderComputerUseReplayHtml([
      ev("action", { action: { type: "type", text: secret }, detail: `typed ${secret}` }),
      ev("action.failed", { action: { type: "type", text: secret }, detail: secret })
    ]);
    expect(html).not.toContain("hunter2");
    expect(html).toContain(`type (${secret.length} characters)`);
    expect((html.match(/detail hidden/g) ?? []).length).toBe(2);
  });

  it("cuts a field at 4096 characters: 4096 is whole, 4097 gets the marker", async () => {
    seq = 0;
    const html = await renderComputerUseReplayHtml([
      ev("action", { activeWindow: "w".repeat(4096) }),
      ev("action", { activeWindow: "w".repeat(4097) })
    ]);
    const [whole, cut] = rowsOf(html);
    expect(whole).toContain("w".repeat(4096));
    expect(whole).not.toContain("w".repeat(4097));
    expect(whole).not.toContain("[cut]");
    expect(cut).toContain(`${"w".repeat(4096)}… [cut]`);
    expect(cut).not.toContain("w".repeat(4097));
  });

  it("never leaves a lone high surrogate where the cut falls inside a pair", async () => {
    seq = 0;
    const pair = "\u{1F600}"; // two UTF-16 code units
    const html = await renderComputerUseReplayHtml([
      ev("action", { activeWindow: `${"w".repeat(4095)}${pair}${pair}` }), // the 4096-unit cut lands between the halves of the first pair
      ev("action", { activeWindow: `${"w".repeat(4094)}${pair}${pair}` }) // the cut lands after a whole pair
    ]);
    expect(html).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(html).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    const [split, whole] = rowsOf(html);
    expect(split).toContain(`${"w".repeat(4095)}… [cut]`);
    expect(whole).toContain(`${"w".repeat(4094)}${pair}… [cut]`);
  });

  it("copies the points of a drag once, so a getter that alternates cannot show other values than it checked", async () => {
    seq = 0;
    let reads = 0;
    const from = { get x() { reads += 1; return reads === 1 ? 1 : 999; }, y: 2 };
    const html = await renderComputerUseReplayHtml([ev("action", { action: { type: "drag", from, to: { x: 3, y: 4 } } as never })]);
    expect(reads).toBe(1);
    expect(html).toContain("drag 1,2 to 3,4");
    expect(html).not.toContain("999");
  });

  it("does not split a huge keys string: it is hidden and counted without building a token list", async () => {
    seq = 0;
    const keys = "a ".repeat(2_000_000);
    // Spy on the two String methods that would build a token list; neither may be called on the huge string.
    const onHuge = { split: 0, match: 0 };
    const realSplit = String.prototype.split;
    const realMatch = String.prototype.match;
    const splitSpy = vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: Parameters<typeof realSplit>) {
      if (this.length >= keys.length) onHuge.split += 1;
      return realSplit.apply(this, args);
    });
    const matchSpy = vi.spyOn(String.prototype, "match").mockImplementation(function (this: string, ...args: Parameters<typeof realMatch>) {
      if (this.length >= keys.length) onHuge.match += 1;
      return realMatch.apply(this, args);
    });
    let html: string;
    try {
      html = await renderComputerUseReplayHtml([ev("action", { action: { type: "key", keys }, detail: "d" })]);
    } finally {
      splitSpy.mockRestore();
      matchSpy.mockRestore();
    }
    expect(html).toContain("key (2000000 keys)");
    expect(html).toContain("detail hidden");
    expect(html.length).toBeLessThan(10_000);
    expect(onHuge).toEqual({ split: 0, match: 0 });
  });

  it("hides a keys string over the field cap even when every token is a chord", async () => {
    seq = 0;
    const keys = "ctrl+s ".repeat(1000); // 7000 characters
    const html = await renderComputerUseReplayHtml([ev("action", { action: { type: "key", keys } })]);
    expect(html).toContain("key (1000 keys)");
    expect(html).not.toContain("ctrl+s");
  });

  it("shows a chord string at the cap and hides one past it", async () => {
    seq = 0;
    const atCap = Array.from({ length: 585 }, () => "ctrl+s").join(" "); // 4094 characters, whole tokens
    expect(atCap.length).toBe(4094);
    const html = await renderComputerUseReplayHtml([ev("action", { action: { type: "key", keys: atCap } })]);
    expect(html).toContain("key ctrl+s ctrl+s");
  });

  it("pins the chord cap at exactly 4096 characters visible and 4097 hidden", async () => {
    const chords = (a: number, b: number) => [...Array.from({ length: a }, () => "ctrl+s"), ...Array.from({ length: b }, () => "ctrl+F10")].join(" ");
    const at = chords(584, 1); // 584 * 6 + 8 + 584 spaces = 4096
    const past = chords(579, 5); // 579 * 6 + 5 * 8 + 583 spaces = 4097
    expect(at.length).toBe(4096);
    expect(past.length).toBe(4097);
    seq = 0;
    const html = await renderComputerUseReplayHtml([at, past].map((keys) => ev("action", { action: { type: "key", keys } })));
    const [whole, cut] = rowsOf(html);
    expect(whole).toContain("key ctrl+s ctrl+s");
    expect(whole).not.toContain("keys)");
    expect(cut).toContain("key (584 keys)");
    expect(cut).not.toContain("ctrl+s");
  });

  it("keeps every note when several limits are hit", async () => {
    seq = 0;
    const list = Array.from({ length: 100_001 }, () => ev("action", { action: { type: "wait", ms: 5 } }));
    const proxy = new Proxy(list, { get(t, k, r) { if (k === "1") throw new Error("x"); return Reflect.get(t, k, r); } });
    const html = await renderComputerUseReplayHtml(proxy);
    expect(html).toContain("only the first 100000 events are shown");
    expect(html).toContain("some events could not be read");
  }, 60_000);
});
