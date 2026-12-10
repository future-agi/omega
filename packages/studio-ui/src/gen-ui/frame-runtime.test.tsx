// @vitest-environment jsdom
// The runtime the server bundles into each entry bundle: it renders the named component of the project's module when the
// host posts omega-ui:props, reports its height with omega-ui:size, reports problems with omega-ui:error, and lets a
// component tell the host something (emitHostEvent). Run in jsdom with a fake component and a fake ResizeObserver.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitHostEvent, startFrameRuntime, type FrameRuntime } from "./frame-runtime.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeObserver {
  static last: FakeObserver | undefined;
  constructor(readonly callback: () => void) { FakeObserver.last = this; }
  observe(): void {}
  disconnect(): void {}
}

const NONCE = "0123456789abcdef0123456789abcdef";
let posted: unknown[];
let runtime: FrameRuntime | undefined;
let root: HTMLElement;

function Greeting(props: { who?: string }) { return createElement("p", { "data-testid": "greeting" }, `Hello ${props.who ?? "nobody"}`); }
function Boom() { throw new Error("component exploded"); }

function start(components: Record<string, unknown>): void {
  runtime = startFrameRuntime({
    components, createElement, createRoot: (el) => createRoot(el), win: window, root, ResizeObserver: FakeObserver, nonce: NONCE
  });
}
/** The host posts to the frame: the event's source is the frame's parent (jsdom's window.parent is window). */
async function hostSays(data: unknown, source: MessageEventSource | null = window.parent): Promise<void> {
  await act(async () => { window.dispatchEvent(new MessageEvent("message", { data, source })); });
}
const props = (name: string, p: object = {}, nonce: unknown = NONCE) => ({ type: "omega-ui:props", name, props: p, id: "ui_1", nonce });

beforeEach(() => {
  posted = [];
  FakeObserver.last = undefined;
  root = document.createElement("div");
  document.body.append(root);
  vi.spyOn(window.parent, "postMessage").mockImplementation(((message: unknown) => { posted.push(message); }) as never);
});
afterEach(() => { runtime?.stop(); runtime = undefined; root.remove(); vi.restoreAllMocks(); });

describe("the frame runtime", () => {
  it("renders the named export with the host's props", async () => {
    start({ Greeting });
    await hostSays(props("Greeting", { who: "Ada" }));
    expect(root.textContent).toBe("Hello Ada");
  });

  it("finds the component on a default-export object as well as a named export", async () => {
    start({ default: { Greeting }, Other: Greeting });
    await hostSays(props("Greeting", { who: "Bo" }));
    expect(root.textContent).toBe("Hello Bo");
    await hostSays(props("Other", { who: "Cy" }));
    expect(root.textContent).toBe("Hello Cy");
  });

  it("renders new props into the same component without remounting it", async () => {
    start({ Greeting });
    await hostSays(props("Greeting", { who: "Ada" }));
    const node = root.querySelector("p");
    await hostSays(props("Greeting", { who: "Grace" }));
    expect(root.querySelector("p")).toBe(node);
    expect(root.textContent).toBe("Hello Grace");
  });

  it("posts omega-ui:error for an unknown component and renders nothing", async () => {
    start({ Greeting });
    await hostSays(props("Missing"));
    expect(root.textContent).toBe("");
    expect(posted).toContainEqual({ type: "omega-ui:error", message: expect.stringContaining("Missing"), nonce: NONCE });
  });

  it("posts omega-ui:error (not a throw) when the component throws while rendering", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    start({ Boom });
    await hostSays(props("Boom"));
    expect(posted.some((m) => (m as { type?: string }).type === "omega-ui:error")).toBe(true);
  });

  it("ignores props messages that did not come from the parent window or are not the fixed shape", async () => {
    start({ Greeting });
    const other = document.createElement("iframe");
    document.body.append(other);
    await hostSays(props("Greeting", { who: "Mallory" }), other.contentWindow);
    await hostSays({ type: "omega-ui:props", name: 3, props: {}, id: "x", nonce: NONCE });
    await hostSays("omega-ui:props");
    expect(root.textContent).toBe("");
    await hostSays(props("Greeting", { who: "Ada" }));
    expect(root.textContent).toBe("Hello Ada");
    other.remove();
  });

  it("posts omega-ui:size with whole-pixel content height when the observer fires", async () => {
    start({ Greeting });
    await hostSays(props("Greeting"));
    Object.defineProperty(root, "scrollHeight", { configurable: true, value: 120.4 });
    await act(async () => { FakeObserver.last?.callback(); });
    expect(posted).toContainEqual({ type: "omega-ui:size", height: 120, nonce: NONCE });
  });

  it("ignores props messages with no nonce, a wrong nonce, or a malformed one", async () => {
    start({ Greeting });
    await hostSays({ type: "omega-ui:props", name: "Greeting", props: { who: "NoNonce" }, id: "ui_1" });
    await hostSays(props("Greeting", { who: "Wrong" }, "f".repeat(32)));
    await hostSays(props("Greeting", { who: "Number" }, 7));
    await hostSays(props("Greeting", { who: "Short" }, "abc"));
    expect(root.textContent).toBe("");
    expect(posted.filter((m) => (m as { type?: string }).type === "omega-ui:error")).toEqual([]);
    await hostSays(props("Greeting", { who: "Ada" }));
    expect(root.textContent).toBe("Hello Ada");
  });

  it("puts the nonce on every message it posts to the host", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    start({ Boom, Greeting });
    await hostSays(props("Missing"));
    await hostSays(props("Boom"));
    Object.defineProperty(root, "scrollHeight", { configurable: true, value: 40 });
    await act(async () => { FakeObserver.last?.callback(); });
    expect(posted.length).toBeGreaterThanOrEqual(3);
    for (const message of posted) expect((message as { nonce?: unknown }).nonce, JSON.stringify(message)).toBe(NONCE);
  });

  it("emitHostEvent posts omega-ui:event with the name, a data payload and the frame's nonce", () => {
    Object.defineProperty(window, "__omegaUiNonce", { configurable: true, value: NONCE });
    try {
      emitHostEvent("approve", { order: 7 }, window);
      expect(posted).toEqual([{ type: "omega-ui:event", name: "approve", payload: { order: 7 }, nonce: NONCE }]);
    } finally { delete (window as { __omegaUiNonce?: string }).__omegaUiNonce; }
  });

  it("emitHostEvent posts nothing before the frame has a nonce", () => {
    emitHostEvent("approve", { order: 7 }, window);
    expect(posted).toEqual([]);
  });

  it("stop() unmounts the component and stops listening", async () => {
    start({ Greeting });
    await hostSays(props("Greeting", { who: "Ada" }));
    expect(root.textContent).toBe("Hello Ada");
    await act(async () => { runtime?.stop(); });
    await hostSays(props("Greeting", { who: "Late" }));
    expect(root.textContent).not.toContain("Late");
    expect(root.textContent).toBe("");
  });
});
