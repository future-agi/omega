// The runtime inside the sandboxed generative-UI frame. The server bundles this file, with the project's component
// module and Studio's own react and react-dom, into each entry bundle; it imports nothing else (only react,
// react-dom/client and ./protocol, which is self-contained).
//
// Entry contract: the server's generated entry is, in effect,
//
//   import * as projectModule from "<the langgraph.json `ui` file>";
//   import { installFrameRuntime } from "<this file>";
//   installFrameRuntime(projectModule);
//
// The frame document's bootstrap runs that bundle when the host posts omega-ui:load; installFrameRuntime then listens
// (to the frame's parent window only) for omega-ui:props, renders the named component (a named export, or a key of the
// default-export object) with those props, posts omega-ui:size as the content's height changes, and posts
// omega-ui:error when the component is unknown or throws. A component tells the host something with emitHostEvent.
// Every message in either direction carries the load's nonce: the frame document's bootstrap takes it from the host's
// hello, checks it on omega-ui:load and leaves it on window.__omegaUiNonce for this runtime, which ignores a props message
// whose nonce differs and posts nothing until it has one. Nothing here reaches the network or the host page's DOM: it can only post typed messages to its parent.

import { Component, createElement, type ComponentType, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  isStudioUiNonce, parseStudioUiPropsMessage, STUDIO_UI_ERROR_MESSAGE, STUDIO_UI_EVENT_MESSAGE, STUDIO_UI_MAX_ERROR_LENGTH,
  STUDIO_UI_MAX_FRAME_HEIGHT, STUDIO_UI_SIZE_MESSAGE, type JsonObject, type StudioUiFrameMessage
} from "./protocol.js";

/** What the frame bootstrap leaves on the frame's window once a bundle with the right nonce has loaded. */
const NONCE_KEY = "__omegaUiNonce";
const frameNonce = (win: Window): string | undefined => {
  const value = (win as unknown as Record<string, unknown>)[NONCE_KEY];
  return isStudioUiNonce(value) ? value : undefined;
};
type FrameMessageBody = StudioUiFrameMessage extends infer M ? M extends unknown ? Omit<M, "nonce"> : never : never;

export interface FrameRuntimeOptions {
  /** The project module's exports (default export object, or named exports): component name -> React component. */
  readonly components: Readonly<Record<string, unknown>>;
  readonly createElement: (type: ComponentType<never> | string, props: object | null) => ReactElement;
  readonly createRoot: (container: Element) => Pick<Root, "render" | "unmount">;
  /** Defaults: the global window, and a new element at the end of its document's body. */
  readonly win?: Window;
  /** The load's nonce. Default: the one the bootstrap left on `win`. Without one the runtime renders and posts nothing. */
  readonly nonce?: string;
  readonly root?: HTMLElement;
  readonly ResizeObserver?: new (callback: () => void) => { observe(target: Element): void; disconnect(): void };
}
export interface FrameRuntime { stop(): void }

/** Starts the runtime with Studio's react and react-dom: what the server's generated entry calls with the project's module. */
export function installFrameRuntime(projectModule: Readonly<Record<string, unknown>>): FrameRuntime {
  return startFrameRuntime({ components: projectModule, createElement, createRoot });
}

/** Listens (only to win.parent) for omega-ui:props, renders the named component, reports omega-ui:size / omega-ui:error. */
export function startFrameRuntime(options: FrameRuntimeOptions): FrameRuntime {
  const win = options.win ?? window;
  const nonce = options.nonce ?? frameNonce(win);
  const root = options.root ?? win.document.body.appendChild(win.document.createElement("div"));
  const reactRoot = options.createRoot(root);
  const fail = (message: string) => post(win, { type: STUDIO_UI_ERROR_MESSAGE, message: message.slice(0, STUDIO_UI_MAX_ERROR_LENGTH) }, nonce);
  let lastHeight: number | undefined;
  const measure = () => {
    const height = Math.min(STUDIO_UI_MAX_FRAME_HEIGHT, Math.max(0, Math.round(root.scrollHeight)));
    if (height === lastHeight) return;
    lastHeight = height;
    post(win, { type: STUDIO_UI_SIZE_MESSAGE, height }, nonce);
  };
  const Observer = options.ResizeObserver ?? (win as Window & { ResizeObserver?: FrameRuntimeOptions["ResizeObserver"] }).ResizeObserver;
  const observer = Observer === undefined ? undefined : new Observer(measure);
  observer?.observe(root);
  // A boundary that caught an error is replaced (a new key) by the next props, so they get a fresh try.
  let attempt = 0;
  let failed = false;
  let stopped = false;
  const onMessage = (event: MessageEvent) => {
    if (stopped || nonce === undefined || event.source !== win.parent) return;
    const message = parseStudioUiPropsMessage(event.data);
    if (message === undefined || message.nonce !== nonce) return;
    const found = componentOf(options.components, message.name);
    if (found === undefined) {
      reactRoot.render(null);
      fail(`unknown component: ${message.name}`);
      return;
    }
    if (failed) { attempt += 1; failed = false; }
    const onError = (error: unknown) => {
      failed = true;
      fail(`${message.name} failed to render: ${error instanceof Error ? error.message : String(error)}`);
    };
    reactRoot.render(options.createElement(RenderBoundary as unknown as ComponentType<never>, {
      key: attempt, onError, children: options.createElement(found as ComponentType<never>, message.props)
    }));
  };
  win.addEventListener("message", onMessage);
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      win.removeEventListener("message", onMessage);
      observer?.disconnect();
      reactRoot.unmount();
    }
  };
}

/** Tells the host page something happened: posts {type:"omega-ui:event", name, payload, nonce} to win.parent (nothing before the frame has a nonce). */
export function emitHostEvent(name: string, payload: Record<string, unknown>, win: Window = window): void {
  post(win, { type: STUDIO_UI_EVENT_MESSAGE, name, payload: payload as JsonObject }, frameNonce(win));
}

function post(win: Window, message: FrameMessageBody, nonce: string | undefined): void {
  if (nonce === undefined) return;
  win.parent.postMessage({ ...message, nonce } as StudioUiFrameMessage, "*");
}

/** The module's own named export, else the default-export object's own key; only a function or a React element type. */
function componentOf(components: Readonly<Record<string, unknown>>, name: string): unknown {
  if (name === "default") return undefined;
  const named = Object.hasOwn(components, name) ? components[name] : undefined;
  if (isComponent(named)) return named;
  const fallback = Object.hasOwn(components, "default") ? components.default : undefined;
  if (typeof fallback !== "object" || fallback === null) return undefined;
  const value = Object.hasOwn(fallback, name) ? (fallback as Record<string, unknown>)[name] : undefined;
  return isComponent(value) ? value : undefined;
}
/** A function component or class, or a memo / forwardRef / lazy object (they carry React's `$$typeof`). */
function isComponent(value: unknown): boolean {
  return typeof value === "function" || (typeof value === "object" && value !== null && Object.hasOwn(value, "$$typeof"));
}

interface BoundaryProps { readonly onError: (error: unknown) => void; readonly children?: ReactNode }
/** Catches a render error of the component so it is reported, not thrown through the frame. */
class RenderBoundary extends Component<BoundaryProps, { readonly failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { readonly failed: boolean } { return { failed: true }; }
  override componentDidCatch(error: unknown): void { this.props.onError(error); }
  override render(): ReactNode { return this.state.failed ? null : this.props.children; }
}
