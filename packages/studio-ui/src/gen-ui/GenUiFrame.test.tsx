// @vitest-environment jsdom
// The sandboxed generative-UI frame. The parent fetches the entry's bundle with Studio's authenticated client (the
// supplied loader), posts it into a sandbox="allow-scripts" iframe (no allow-same-origin) and then the props; it accepts
// only typed messages from that frame's own window; it never runs component code itself.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, StudioEntryUi } from "@omega/studio-protocol";
import { GenUiFrame, type GenUiEvent, type GenUiFrameProps } from "./GenUiFrame.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CODE = "/*bundle*/ window.__MARKER_SECRET__ = 1;";
const UI: StudioEntryUi = { bundles: [{ name: "graph", file: "src/ui.tsx", hash: "abc123", js: "graph.js", css: "graph.css" }], errors: [] };

let container: HTMLElement;
let root: Root;
let loadBundle: ReturnType<typeof vi.fn<(entryId: string, file: string) => Promise<string>>>;

function propsOf(extra: Partial<GenUiFrameProps> = {}): GenUiFrameProps {
  return { entryId: "graph", id: "ui_1", name: "RefundCard", props: { order: 7 }, ui: UI, loadBundle, ...extra };
}
async function mount(extra: Partial<GenUiFrameProps> = {}): Promise<void> {
  await act(async () => { root.render(<GenUiFrame {...propsOf(extra)} />); });
}
const iframe = () => container.querySelector("iframe");
const placeholder = () => container.querySelector('[data-testid="gen-ui-placeholder"]');
/** The frame's window, with postMessage recorded. */
function frameWindow(): { readonly win: Window; readonly posted: unknown[]; readonly origins: unknown[] } {
  const win = iframe()?.contentWindow;
  if (win === null || win === undefined) throw new Error("no iframe contentWindow");
  const posted: unknown[] = []; const origins: unknown[] = [];
  vi.spyOn(win, "postMessage").mockImplementation(((message: unknown, origin: unknown) => { posted.push(message); origins.push(origin); }) as never);
  return { win, posted, origins };
}
async function frameLoads(): Promise<void> {
  await act(async () => { iframe()?.dispatchEvent(new Event("load")); });
}
async function fromFrame(data: unknown, source: MessageEventSource | null): Promise<void> {
  await act(async () => { window.dispatchEvent(new MessageEvent("message", { data, source })); });
}

type Frame = ReturnType<typeof frameWindow>;
const typeOf = (message: unknown): unknown => (message as { type?: unknown }).type;
const helloOf = (frame: Frame): { readonly type: string; readonly nonce: string } | undefined =>
  frame.posted.find((message) => typeOf(message) === "omega-ui:hello") as { type: string; nonce: string } | undefined;
/** The frame document loads and answers the hello with its nonce, as the sandbox bootstrap does. Returns the nonce. */
async function handshake(frame: Frame): Promise<string> {
  await frameLoads();
  const hello = helloOf(frame);
  if (hello === undefined) throw new Error("the parent posted no hello");
  await fromFrame({ type: "omega-ui:ready", nonce: hello.nonce }, frame.win);
  return hello.nonce;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  loadBundle = vi.fn(async () => CODE);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); });

describe("GenUiFrame's iframe", () => {
  it("is sandboxed with allow-scripts alone, loads the dedicated frame route, and sends no referrer", async () => {
    await mount();
    const frame = iframe();
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("src")).toBe("/studio/v1/ui-frame");
    expect(frame?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame?.hasAttribute("srcdoc")).toBe(false);
    expect(frame?.hasAttribute("allow")).toBe(false);
    expect(frame?.getAttribute("title")).toContain("RefundCard");
    expect(container.getAttribute("sandbox")).toBeNull();
  });

  it("takes the frame route from frameSrc when given", async () => {
    await mount({ frameSrc: "/other/ui-frame" });
    expect(iframe()?.getAttribute("src")).toBe("/other/ui-frame");
  });
});

describe("GenUiFrame's handshake", () => {
  it("posts only a hello with a fresh nonce when the frame loads, then the bundle and props once the frame echoes it", async () => {
    await mount();
    expect(loadBundle).toHaveBeenCalledWith("graph", "graph.js");
    const frame = frameWindow();
    await frameLoads();
    expect(frame.posted).toHaveLength(1);
    const hello = helloOf(frame);
    expect(hello?.type).toBe("omega-ui:hello");
    expect(hello?.nonce).toMatch(/^[0-9a-f]{32}$/);
    await fromFrame({ type: "omega-ui:ready", nonce: hello?.nonce }, frame.win);
    expect(frame.posted.slice(1)).toEqual([
      { type: "omega-ui:load", code: CODE, nonce: hello?.nonce },
      { type: "omega-ui:props", name: "RefundCard", props: { order: 7 }, id: "ui_1", nonce: hello?.nonce }
    ]);
    // A sandboxed frame has an opaque origin: only "*" can address it; the payload holds no token.
    expect(frame.origins).toEqual(["*", "*", "*"]);
    expect(JSON.stringify(frame.posted)).not.toMatch(/token|authorization|cookie/i);
  });

  it("uses a different nonce for each mounted frame", async () => {
    await mount();
    const first = frameWindow();
    await frameLoads();
    const one = helloOf(first)?.nonce;
    await mount({ ui: { bundles: [{ ...UI.bundles[0]!, hash: "def456" }], errors: [] } });
    const second = frameWindow();
    await frameLoads();
    const two = helloOf(second)?.nonce;
    expect(one).toMatch(/^[0-9a-f]{32}$/);
    expect(two).toMatch(/^[0-9a-f]{32}$/);
    expect(two).not.toBe(one);
  });

  it("posts nothing but the hello until the ready reply echoes the nonce, even when the bundle is loaded", async () => {
    await mount();
    const frame = frameWindow();
    await frameLoads();
    expect(frame.posted.map(typeOf)).toEqual(["omega-ui:hello"]);
    await fromFrame({ type: "omega-ui:ready" }, frame.win);
    await fromFrame({ type: "omega-ui:ready", nonce: "0".repeat(32) }, frame.win);
    await fromFrame({ type: "omega-ui:ready", nonce: 7 }, frame.win);
    expect(frame.posted.map(typeOf)).toEqual(["omega-ui:hello"]);
  });

  it("ignores a ready reply from another window, even with the right nonce", async () => {
    await mount();
    const frame = frameWindow();
    await frameLoads();
    const stranger = document.createElement("iframe");
    document.body.append(stranger);
    await fromFrame({ type: "omega-ui:ready", nonce: helloOf(frame)?.nonce }, stranger.contentWindow);
    await fromFrame({ type: "omega-ui:ready", nonce: helloOf(frame)?.nonce }, null);
    expect(frame.posted.map(typeOf)).toEqual(["omega-ui:hello"]);
    stranger.remove();
  });

  it("waits for the bundle when the frame is ready first, and posts the code and props once it arrives", async () => {
    let release: (code: string) => void = () => undefined;
    loadBundle.mockImplementation(() => new Promise<string>((resolve) => { release = resolve; }));
    await mount();
    const frame = frameWindow();
    await handshake(frame);
    expect(frame.posted.map(typeOf)).toEqual(["omega-ui:hello"]);
    await act(async () => { release(CODE); });
    expect(frame.posted.map(typeOf)).toEqual(["omega-ui:hello", "omega-ui:load", "omega-ui:props"]);
  });

  it("posts only new props, with the nonce, and not the code again, when the props change", async () => {
    await mount();
    const frame = frameWindow();
    const nonce = await handshake(frame);
    frame.posted.length = 0;
    await mount({ props: { order: 8 } });
    expect(frame.posted).toEqual([{ type: "omega-ui:props", name: "RefundCard", props: { order: 8 }, id: "ui_1", nonce }]);
    expect(loadBundle).toHaveBeenCalledTimes(1);
  });

  it("replaces the frame with the failure placeholder when it loads a second document, and posts nothing more to it", async () => {
    await mount();
    const frame = frameWindow();
    await handshake(frame);
    frame.posted.length = 0;
    await frameLoads();
    expect(placeholder()).not.toBeNull();
    expect(placeholder()?.getAttribute("data-reason")).toBe("render-failed");
    expect(iframe()).toBeNull();
    await mount({ props: { order: 9 } });
    expect(frame.posted).toEqual([]);
  });

  it("ends the session on a second load before the ready reply, and does not accept the earlier nonce", async () => {
    await mount();
    const frame = frameWindow();
    await frameLoads();
    const nonce = helloOf(frame)?.nonce;
    await frameLoads();
    expect(placeholder()).not.toBeNull();
    await fromFrame({ type: "omega-ui:ready", nonce }, frame.win);
    expect(frame.posted.map(typeOf)).toEqual(["omega-ui:hello"]);
  });
});

describe("GenUiFrame's messages from the frame", () => {
  it("resizes the iframe from omega-ui:size, clamped to the protocol's maximum", async () => {
    await mount();
    const frame = frameWindow();
    const { win } = frame;
    const nonce = await handshake(frame);
    await fromFrame({ type: "omega-ui:size", height: 180, nonce }, win);
    expect(iframe()?.style.height).toBe("180px");
    await fromFrame({ type: "omega-ui:size", height: 4000, nonce }, win);
    expect(iframe()?.style.height).toBe("4000px");
    await fromFrame({ type: "omega-ui:size", height: 9999, nonce }, win);
    expect(Number.parseInt(iframe()?.style.height ?? "0", 10)).toBeLessThanOrEqual(4000);
  });

  it("surfaces omega-ui:event through onEvent as data", async () => {
    const onEvent = vi.fn<(event: GenUiEvent) => void>();
    await mount({ onEvent });
    const frame = frameWindow();
    const { win } = frame;
    const nonce = await handshake(frame);
    await fromFrame({ type: "omega-ui:event", name: "approve", payload: { order: 7 }, nonce }, win);
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith({ id: "ui_1", name: "approve", payload: { order: 7 } });
  });

  it("drops frame messages that carry no nonce, a wrong nonce, or come before the ready reply", async () => {
    const onEvent = vi.fn<(event: GenUiEvent) => void>();
    await mount({ onEvent });
    const frame = frameWindow();
    const { win } = frame;
    await frameLoads();
    const nonce = helloOf(frame)?.nonce;
    await fromFrame({ type: "omega-ui:event", name: "early", payload: {}, nonce }, win);
    await fromFrame({ type: "omega-ui:ready", nonce }, win);
    await fromFrame({ type: "omega-ui:event", name: "bare", payload: {} }, win);
    await fromFrame({ type: "omega-ui:event", name: "wrong", payload: {}, nonce: "f".repeat(32) }, win);
    await fromFrame({ type: "omega-ui:size", height: 61 }, win);
    await fromFrame({ type: "omega-ui:size", height: 62, nonce: "f".repeat(32) }, win);
    await fromFrame({ type: "omega-ui:error", message: "no nonce" }, win);
    expect(onEvent).not.toHaveBeenCalled();
    expect(iframe()?.style.height).toBe("");
    expect(placeholder()).toBeNull();
    await fromFrame({ type: "omega-ui:event", name: "good", payload: {}, nonce }, win);
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it("ignores messages from any other window, and messages that do not parse", async () => {
    const onEvent = vi.fn<(event: GenUiEvent) => void>();
    await mount({ onEvent });
    const frame = frameWindow();
    const { win } = frame;
    const nonce = await handshake(frame);
    const stranger = document.createElement("iframe");
    document.body.append(stranger);
    await fromFrame({ type: "omega-ui:event", name: "x", payload: {}, nonce }, stranger.contentWindow);
    await fromFrame({ type: "omega-ui:event", name: "x", payload: {}, nonce }, null);
    await fromFrame({ type: "omega-ui:event", name: "x", payload: {}, extra: 1, nonce }, win);
    await fromFrame({ type: "omega-ui:load", code: "alert(1)", nonce }, win);
    await fromFrame("omega-ui:event", win);
    await fromFrame({ type: "omega-ui:size", height: 50, nonce }, stranger.contentWindow);
    expect(onEvent).not.toHaveBeenCalled();
    expect(iframe()?.style.height).not.toBe("50px");
    stranger.remove();
  });

  it("replaces the frame with a calm placeholder when the frame reports omega-ui:error (an unknown component)", async () => {
    await mount({ name: "NoSuchComponent" });
    const frame = frameWindow();
    const { win } = frame;
    const nonce = await handshake(frame);
    await fromFrame({ type: "omega-ui:error", message: "unknown component: NoSuchComponent", nonce }, win);
    expect(placeholder()).not.toBeNull();
    expect(iframe()).toBeNull();
    expect(container.textContent).not.toMatch(/Error:|\bat \w+ \(/);
  });

  it("stops listening when unmounted", async () => {
    const onEvent = vi.fn<(event: GenUiEvent) => void>();
    await mount({ onEvent });
    const frame = frameWindow();
    const { win } = frame;
    const nonce = await handshake(frame);
    act(() => root.unmount());
    await fromFrame({ type: "omega-ui:event", name: "late", payload: {}, nonce }, win);
    expect(onEvent).not.toHaveBeenCalled();
    root = createRoot(container);
  });
});

describe("GenUiFrame's placeholders", () => {
  it("shows a placeholder, no frame and no fetch, when the entry has no bundle for the name", async () => {
    await mount({ ui: { bundles: [], errors: [] } });
    expect(placeholder()).not.toBeNull();
    expect(iframe()).toBeNull();
    expect(loadBundle).not.toHaveBeenCalled();
  });

  it("names the component file when the entry's UI failed to build, and never fetches", async () => {
    await mount({ ui: { bundles: [], errors: [{ name: "graph", file: "src/ui.tsx", message: "Could not resolve ./missing" }] } });
    const note = placeholder();
    expect(note).not.toBeNull();
    expect(note?.getAttribute("data-reason")).toBe("build-error");
    expect(note?.textContent).toContain("src/ui.tsx");
    expect(iframe()).toBeNull();
    expect(loadBundle).not.toHaveBeenCalled();
  });

  it("does not blame the file where this install of Omega cannot build any", async () => {
    const source = readFileSync("../studio/src/ui/bundle-unavailable.ts", "utf8");
    const said = /\$\{printable\(file\)\}: ([^`]+)`/.exec(source)?.[1];
    expect(said).toBeDefined();
    await mount({ ui: { bundles: [], errors: [{ name: "graph", file: "src/ui.tsx", message: `src/ui.tsx: ${said}` }] } });
    expect(placeholder()?.getAttribute("data-reason")).toBe("no-bundler");
    expect(placeholder()?.textContent).toContain("This install of Omega can't build components");
    expect(placeholder()?.textContent).not.toMatch(/src\/ui\.tsx|did not build/);
  });

  it("shows a placeholder when the bundle fails to load, without echoing the failure's internals", async () => {
    loadBundle.mockRejectedValue(new Error("500 secret-stack-detail"));
    await mount();
    expect(placeholder()).not.toBeNull();
    expect(placeholder()?.getAttribute("data-reason")).toBe("load-failed");
    expect(container.textContent).not.toContain("secret-stack-detail");
  });
});

describe("GenUiFrame never runs component output itself", () => {
  it("does not eval, build a Function, create a script, or write the code into the page", async () => {
    const evalSpy = vi.spyOn(globalThis, "eval");
    const FunctionSpy = vi.spyOn(globalThis, "Function" as never);
    const create = vi.spyOn(document, "createElement");
    await mount();
    const frame = frameWindow();
    const { win } = frame;
    const nonce = await handshake(frame);
    await fromFrame({ type: "omega-ui:size", height: 100, nonce }, win);
    await fromFrame({ type: "omega-ui:event", name: "go", payload: { code: "alert(1)" } satisfies JsonObject, nonce }, win);
    expect(evalSpy).not.toHaveBeenCalled();
    expect(FunctionSpy).not.toHaveBeenCalled();
    expect(create.mock.calls.filter(([tag]) => String(tag).toLowerCase() === "script")).toEqual([]);
    expect(container.querySelector("script")).toBeNull();
    expect(container.innerHTML).not.toContain("__MARKER_SECRET__");
    expect(document.documentElement.innerHTML).not.toContain("__MARKER_SECRET__");
    expect((window as unknown as { __MARKER_SECRET__?: number }).__MARKER_SECRET__).toBeUndefined();
  });
});
