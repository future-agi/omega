// One generative UI message, drawn in a sandboxed frame. The entry's component bundle is fetched with Studio's
// authenticated client (`loadBundle`) and posted, as text, into a sandbox="allow-scripts" iframe (never
// allow-same-origin: the frame has an opaque origin and cannot reach the page, its storage or its token), followed by the
// component's name and props. The page never runs the bundle itself. Each frame load starts with a handshake: the page
// posts a hello holding a fresh random nonce and posts nothing else until the frame's ready reply, from that frame's own
// window, echoes it; every later message in either direction carries the nonce. A second load event on the same frame
// (it navigated to another document) ends the session: nothing more is posted to it and it is replaced by the placeholder.
// From the frame it accepts only the fixed messages of the protocol (size, event, error), with the nonce, and only from
// that frame's own window. A missing or failed bundle, or a component the frame cannot render, is a calm placeholder.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type SyntheticEvent } from "react";
import {
  parseStudioUiFrameMessage, STUDIO_UI_HELLO_MESSAGE, STUDIO_UI_LOAD_MESSAGE, STUDIO_UI_MAX_FRAME_HEIGHT, STUDIO_UI_PROPS_MESSAGE, STUDIO_UI_READY_MESSAGE,
  type JsonObject, type StudioEntryUi, type StudioUiHostMessage
} from "./protocol.js";

/** What the frame reports upward from omega-ui:event: data, never code. */
export interface GenUiEvent { readonly id: string; readonly name: string; readonly payload: JsonObject }

export interface GenUiFrameProps {
  readonly entryId: string;
  /** The UI message's id (shown as data-ui-id) and its component name (the export the frame renders). */
  readonly id: string;
  readonly name: string;
  readonly props: JsonObject;
  /** The entry's GET .../ui list: where the bundle (name === entryId) or its build error comes from. */
  readonly ui: StudioEntryUi;
  /** Fetches a bundle file ("<bundle.name>.js") with Studio's authenticated client; resolves to the JS text. */
  readonly loadBundle: (entryId: string, file: string) => Promise<string>;
  readonly onEvent?: ((event: GenUiEvent) => void) | undefined;
  /** Default "/studio/v1/ui-frame". */
  readonly frameSrc?: string | undefined;
}

export const GEN_UI_FRAME_SRC = "/studio/v1/ui-frame";

/** 128 random bits as 32 lowercase hex characters. */
function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** One frame element's handshake. `nonce` is undefined once the session has ended. */
interface Session { element: Element | undefined; loads: number; nonce: string | undefined; confirmed: boolean }

type Problem = "no-bundle" | "no-bundler" | "build-error" | "load-failed" | "render-failed";

export function GenUiFrame(props: GenUiFrameProps): ReactElement {
  const { entryId, id, name, ui, loadBundle } = props;
  const bundle = ui.bundles.find((item) => item.name === entryId);
  const buildError = bundle === undefined ? ui.errors.find((item) => item.name === entryId) : undefined;
  const bundleKey = bundle === undefined ? undefined : `${entryId}\n${bundle.js}\n${bundle.hash}`;
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [code, setCode] = useState<{ readonly key: string; readonly text: string } | undefined>();
  const [problem, setProblem] = useState<{ readonly key: string | undefined; readonly kind: Problem } | undefined>();
  const [confirmations, setConfirmations] = useState(0);
  const session = useRef<Session>({ element: undefined, loads: 0, nonce: undefined, confirmed: false });
  const [height, setHeight] = useState<number | undefined>();
  // What the current frame document was already sent: the code once per document, then each new props.
  const sent = useRef<{ code: string | undefined; props: string | undefined }>({ code: undefined, props: undefined });
  const latest = useRef(props); latest.current = props;

  useEffect(() => {
    if (bundle === undefined || bundleKey === undefined) return;
    let live = true;
    loadBundle(entryId, bundle.js).then(
      (text) => { if (live) setCode({ key: bundleKey, text }); },
      () => { if (live) setProblem({ key: bundleKey, kind: "load-failed" }); }
    );
    return () => { live = false; };
    // The bundle's file and hash name what is fetched; `loadBundle` may be recreated each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bundleKey]);

  const post = useCallback((message: StudioUiHostMessage) => {
    // A sandboxed frame's origin is opaque: "*" is the only target that reaches it. The payload carries no credential;
    // after the hello, only a frame that echoed the nonce is sent anything.
    frame.current?.contentWindow?.postMessage(message, "*");
  }, []);

  const propsText = JSON.stringify(props.props);
  const ready = code !== undefined && code.key === bundleKey ? code.text : undefined;
  useEffect(() => {
    const { nonce, confirmed } = session.current;
    if (confirmations === 0 || !confirmed || nonce === undefined || ready === undefined) return;
    if (sent.current.code !== ready) {
      post({ type: STUDIO_UI_LOAD_MESSAGE, code: ready, nonce });
      sent.current = { code: ready, props: undefined };
    }
    const now = `${name}\n${id}\n${propsText}`;
    if (sent.current.props === now) return;
    sent.current.props = now;
    post({ type: STUDIO_UI_PROPS_MESSAGE, name, props: latest.current.props, id, nonce });
  }, [confirmations, ready, name, id, propsText, post]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const own = frame.current?.contentWindow;
      if (own === null || own === undefined || event.source !== own) return;
      const message = parseStudioUiFrameMessage(event.data);
      if (message === undefined) return;
      const { nonce, confirmed } = session.current;
      if (nonce === undefined || message.nonce !== nonce) return;
      if (message.type === STUDIO_UI_READY_MESSAGE) {
        if (!confirmed) { session.current.confirmed = true; setConfirmations((count) => count + 1); }
        return;
      }
      if (!confirmed) return;
      if (message.type === "omega-ui:size") setHeight(Math.min(message.height, STUDIO_UI_MAX_FRAME_HEIGHT));
      else if (message.type === "omega-ui:event") latest.current.onEvent?.({ id: latest.current.id, name: message.name, payload: message.payload });
      else setProblem({ key: bundleKey, kind: "render-failed" });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bundleKey]);

  // The frame's first document starts a session: a fresh nonce, sent in a hello that is the only thing posted until the
  // frame echoes it. A frame element that loads again navigated away from the document the nonce was given to, so the
  // session ends and the frame is replaced. A rebuilt bundle is a fresh frame element, with its own session.
  const onLoad = useCallback((event: SyntheticEvent<HTMLIFrameElement>) => {
    const current = session.current;
    if (current.element !== event.currentTarget) { current.element = event.currentTarget; current.loads = 0; }
    current.loads += 1;
    if (current.loads > 1) {
      current.nonce = undefined; current.confirmed = false;
      setProblem({ key: bundleKey, kind: "render-failed" });
      return;
    }
    current.nonce = newNonce(); current.confirmed = false;
    sent.current = { code: undefined, props: undefined };
    post({ type: STUDIO_UI_HELLO_MESSAGE, nonce: current.nonce });
  }, [bundleKey, post]);

  const shown: Problem | undefined = bundle === undefined ? (buildError === undefined ? "no-bundle" : NO_BUNDLER.test(buildError.message) ? "no-bundler" : "build-error")
    : problem !== undefined && problem.key === bundleKey ? problem.kind : undefined;
  const style = useMemo(() => height === undefined ? undefined : { height: `${String(height)}px` }, [height]);
  if (shown !== undefined) return <GenUiPlaceholder id={id} name={name} reason={shown} file={shown === "build-error" ? buildError?.file : undefined} />;
  return (
    <div className="gen-ui" data-testid="gen-ui" data-ui-id={id} data-ui-name={name}>
      <iframe key={bundleKey} ref={frame} className="gen-ui-frame" src={props.frameSrc ?? GEN_UI_FRAME_SRC} sandbox="allow-scripts" referrerPolicy="no-referrer"
        title={`Component ${name}`} style={style} onLoad={onLoad} />
    </div>
  );
}

/** What the server's list says of every file where Omega was installed without the part that builds components (studio ui/bundle-unavailable.ts). */
export const NO_BUNDLER = /does not include the UI bundler/;

const PLACEHOLDER_COPY: Readonly<Record<Problem, string>> = {
  "no-bundle": "This entry has no component bundle for this message.",
  "no-bundler": "This install of Omega can't build components, so this one isn't drawn. Your file was not looked at.",
  "build-error": "This entry's components did not build.",
  "load-failed": "This component could not be loaded.",
  "render-failed": "This component could not be shown."
};

/** Where a component would be: what it is, and, for a build failure, the file to look at. Never the failure's text. */
export function GenUiPlaceholder({ id, name, reason, file }: {
  readonly id: string; readonly name: string; readonly reason: Problem; readonly file?: string | undefined;
}): ReactElement {
  return (
    <div className="gen-ui-placeholder" data-testid="gen-ui-placeholder" data-reason={reason} data-ui-id={id} role="note">
      <span className="gen-ui-placeholder-name">{name}</span>
      <span className="quiet">
        {PLACEHOLDER_COPY[reason]}
        {reason === "build-error" && file !== undefined && <> Check <code>{file}</code>.</>}
      </span>
    </div>
  );
}
