/**
 * The in-browser take-over viewer: a loopback HTTP server that serves the pinned noVNC client and a WebSocket bridge to the desktop's VNC server.
 *
 * What binds where: one listener on `127.0.0.1:<random port>`, nothing else. Each WebSocket connection starts its own tunnel
 * process to the desktop (see {@link ViewerBridgeOptions.spawnTunnel}); the desktop publishes no port.
 *
 * The viewer URL is `http://127.0.0.1:<port>/v/<token>`. The token is 192 random bits from `crypto`, compared in constant time, accepted
 * once and for {@link VIEWER_TOKEN_TTL_MS} at most. The first use answers with the page; the page learns the VNC password and a one-use
 * session secret from that response (never from the URL), removes the token from the address bar with `history.replaceState`, and
 * opens the WebSocket, whose Origin must be the page's own. The page reports each change of control (Take over, Hand back) with a same-origin
 * `POST /control` that carries a third secret from the same response; the bridge accepts it only while that page's WebSocket is open and tells
 * {@link ViewerBridgeOptions.onControl}, so the agent's input is refused while the person is in control. Every answer carries `Referrer-Policy: no-referrer` and a Content-Security-Policy
 * with no `unsafe-inline` and no `unsafe-eval`. The noVNC files come from `vendor/novnc/` in this package and each is checked against
 * the sha256 pinned in `novnc-manifest.ts` before the listener opens. Nothing is loaded from a CDN.
 *
 * Bounds on a connection: the listener holds at most {@link MAX_VIEWER_SOCKETS} (16) sockets at once; a further one closes the oldest idle socket
 * (no request in progress, not the page's WebSocket) and is served, or is closed unserved when none is idle; and a
 * `/control` body has {@link CONTROL_BODY_TIMEOUT_MS} (2 s) from its request. A client frame carries at most {@link MAX_FRAME_BYTES} (1 MiB) and the bridge holds at most {@link MAX_BUFFERED_BYTES}
 * (2 MiB) unparsed; a larger one gets close code 1009, and a reserved bit, an unmasked, text, unknown or malformed control frame gets 1002.
 * The bridge pings every {@link VIEWER_PING_MS} (30 s) and closes a client silent for two intervals with 1001; a connection with no request
 * or upgrade after {@link VIEWER_HANDSHAKE_TIMEOUT_MS} (10 s) is destroyed. A tunnel gets SIGTERM and, after {@link TUNNEL_KILL_GRACE_MS} (2 s)
 * SIGKILL, and `close()` resolves only once every tunnel has exited.
 */
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";

import { NOVNC_FILES } from "./novnc-manifest.js";
import { ownOption } from "./own-options.js";
import { RfbClientInput } from "./rfb-client-input.js";

/** How long the URL token stays valid after the viewer opens: 5 minutes. */
export const VIEWER_TOKEN_TTL_MS = 300_000;

/** This package's `vendor/novnc/`, found when a viewer opens and not when the module loads. */
const vendorRoot = (): string => fileURLToPath(new URL("../vendor/novnc/", import.meta.url));
/** The third-party notices served beside noVNC: its MPL-2.0 license and AUTHORS, and pako's MIT license. */
const noticesFile = (): string => fileURLToPath(new URL("../vendor/THIRD-PARTY-NOTICES", import.meta.url));
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** How often the bridge pings an idle client: 30 seconds. Two intervals without any client frame close the connection with code 1001. */
export const VIEWER_PING_MS = 30_000;
/** How long a tunnel gets after SIGTERM before it is sent SIGKILL: 2 seconds. */
export const TUNNEL_KILL_GRACE_MS = 2_000;
/** How long a new connection has to send a request or an upgrade before it is destroyed: 10 seconds. */
export const VIEWER_HANDSHAKE_TIMEOUT_MS = 10_000;

/** How long a refused upgrade's socket may stay open after the 403 is written before it is destroyed: 2 seconds. */
export const REFUSED_UPGRADE_GRACE_MS = 2_000;

/** The most one client frame may carry: noVNC sends key and pointer events and clipboard text, all small. A larger header gets close code 1009. */
export const MAX_FRAME_BYTES = 1024 * 1024;
/** The most the bridge holds unparsed for one connection: two frames' worth. More gets close code 1009. */
export const MAX_BUFFERED_BYTES = 2 * MAX_FRAME_BYTES;
/** How long the page has to open its WebSocket after it was served: 1 minute. */
const SESSION_TTL_MS = 60_000;
const SESSION_PROTOCOL_PREFIX = "omega.";
/** The most a `POST /control` body may hold: `agent` is 5 bytes. A longer body is read to its end and refused. */
const MAX_CONTROL_BODY_BYTES = 16;
/**
 * The longest a control answer waits for the promise `onControl` returned (the agent's input in flight being stopped and released). A Take over
 * whose promise has not settled by then does not go through.
 */
const CONTROL_SETTLE_MS = 3_000;
/**
 * The longest the bridge holds the person's first press after a Take over (and every chunk behind it) for the promise `onPersonInput`
 * returned: 1 second, while the desktop's focus guard checks focus once more. The hold is best effort: past it the bytes go to the desktop
 * as they are. A connection that ends or a viewer that closes during the hold drops the held bytes.
 */
const PERSON_INPUT_HOLD_MS = 1_000;
/**
 * The status of a control report's answer: 204 when the change stands, 503 when a Take over did not go through, and 409 when the host's
 * Take over rejected with an error marked `cannotHandOver: true`: the desktop can't be handed over at all.
 */
type ControlAnswer = 204 | 409 | 503;
/** Whether `error` is marked as a refusal that no later Take over gets past: `cannotHandOver` is exactly `true`. */
const cannotHandOver = (error: unknown): boolean => {
  try { return error !== null && typeof error === "object" && (error as { cannotHandOver?: unknown }).cannotHandOver === true; } catch { return false; }
};
/** How long a `POST /control` body has to arrive, from the request: 2 seconds for a few bytes. A slower one gets the plain 404 and a closed connection. */
export const CONTROL_BODY_TIMEOUT_MS = 2_000;
/**
 * The most sockets the listener holds at once, HTTP and WebSocket alike: 16. A page uses one WebSocket and at most six HTTP connections (a
 * browser's limit per host). A further socket closes the oldest socket that is idle (no request in progress, not the page's accepted
 * WebSocket) and is served; only when none is idle is it closed as it is accepted, before anything on it is read. So sockets that are held
 * open and idle, as a local process can hold them, never keep the page or its control reports out.
 */
export const MAX_VIEWER_SOCKETS = 16;

/** Who the viewer page says holds the desktop: the person (`you`, after Take over) or the agent (after Hand back, and at the start). */
export type ViewerControl = "you" | "agent";

/** What {@link openBrowserViewer} needs. */
export interface ViewerBridgeOptions {
  /** The VNC password the page receives over its own loopback connection. */
  readonly password: string;
  /** Starts a tunnel to the desktop's VNC server; its stdin and stdout carry the raw VNC bytes. */
  readonly spawnTunnel: () => ChildProcess;
  /** @default {@link VIEWER_TOKEN_TTL_MS} */
  readonly tokenTtlMs?: number;
  /** Where the pinned noVNC files are read from. Tests only: the files are still checked against the pinned hashes. @default this package's `vendor/novnc/` */
  readonly noVncRoot?: string;
  /** How often an idle client is pinged. Tests only. @default {@link VIEWER_PING_MS} */
  readonly pingIntervalMs?: number;
  /** How long a connection may stay silent before its request or upgrade. Tests only. @default {@link VIEWER_HANDSHAKE_TIMEOUT_MS} */
  readonly handshakeTimeoutMs?: number;
  /**
   * Told each time the page's control changes: `you` after Take over, `agent` after Hand back. It is told `agent` as well when the person is in
   * control and the page's WebSocket ends or the viewer closes, so a closed tab does not leave the desktop with the person. Called only on a
   * change; it starts at `agent`. An error it throws is ignored. The page's report is answered once the promise it returns settles, for at most
   * 3 seconds; when the promise for `you` rejects or is still pending then, the Take over does not go through: the page gets a non-2xx answer
   * and keeps the agent in control, and this is told `agent`. The answer is 503 (try again) except for one case: rejecting with an error whose
   * `cannotHandOver` property is `true` means the desktop can't be handed over at all (its input is unknown, so trying again does not help);
   * the page gets 409.
   */
  readonly onControl?: (who: ViewerControl) => void | PromiseLike<void>;
  /**
   * Told once per Take over, at the person's first press while in control: a key pressed, or a pointer event with a button held or a wheel
   * step, as the page's WebSocket relays it to the desktop (the bridge reads the client's VNC messages for this and changes none of them).
   * A pointer move with no button held is not a press: it is not told and goes to the desktop at once. Bytes the bridge cannot measure count
   * as a press, and so does every chunk after them. An error it throws is ignored. The desktops end the focus guard of an app start here, so
   * it moves the keyboard after no key or button press of the person's.
   *
   * When it returns a promise (any thenable), the bridge holds the chunk that carried the press, and every chunk the page sends after it, in
   * order, for up to 1 second while the desktops check focus. It forwards them once the promise settles (fulfilled or rejected), after
   * 1 second, or at a Hand back while the viewer is open (before `onControl` is told), whichever comes first. The hold is best effort: on a
   * timeout or a failed check the input goes to whichever window has the keyboard then. A connection that ends while its input is held (a
   * WebSocket close frame included), or a viewer closed then, drops the held input and forwards none of it.
   */
  readonly onPersonInput?: () => void | PromiseLike<void>;
}

const killing = new WeakMap<ChildProcess, Promise<void>>();

/**
 * Ends a tunnel process: SIGTERM, then SIGKILL after {@link TUNNEL_KILL_GRACE_MS} if it is still running. Resolves once the process has exited
 * (or could not start), so a resolved call means no child is left. One call per child; later calls share its answer.
 */
export function killTunnel(child: ChildProcess): Promise<void> {
  const known = killing.get(child);
  if (known !== undefined) return known;
  const ended = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    // A child that never started has no pid, and neither an exit nor a later error is promised.
    if (child.pid === undefined) { child.kill("SIGTERM"); return resolve(); }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, TUNNEL_KILL_GRACE_MS);
    timer.unref();
    const done = () => { clearTimeout(timer); resolve(); };
    child.once("exit", done);
    child.once("error", done);
    child.kill("SIGTERM");
  });
  killing.set(child, ended);
  return ended;
}

/** A running browser viewer. */
export interface BrowserViewer {
  /** The one-time URL; shown once. */
  readonly url: string;
  /** The loopback port the viewer listens on. */
  readonly port: number;
  /** Stops the listener, ends every connection and tunnel, and forgets the token, the session secret and the password. Idempotent. */
  close(): Promise<void>;
}

const PAGE_SCRIPT = `import RFB from "/novnc/core/rfb.js";
const read = (name) => document.querySelector('meta[name="' + name + '"]').content;
const password = read("omega-password");
const session = read("omega-session");
const control = read("omega-control");
document.querySelectorAll("meta[name^='omega-']").forEach((node) => node.remove());
history.replaceState(null, "", "/");
const status = document.getElementById("status");
const rfb = new RFB(document.getElementById("screen"), "ws://" + location.host + "/ws", {
  credentials: { password },
  wsProtocols: ["omega." + session]
});
// The desktop is drawn 1:1: no scaling, so text stays sharp. Below 960 px the window is a phone or a narrow pane: there noVNC scales the
// desktop down to fit the screen area, its aspect kept, so nothing is cropped. noVNC does the scaling (not CSS) because it maps the
// pointer through its own scale, so a click lands where the person sees it.
rfb.scaleViewport = false;
rfb.clipViewport = false;
rfb.resizeSession = false;
const narrow = window.matchMedia?.("(max-width: 959px)");
if (narrow) {
  // Scaled down, the desktop sits at the top of its area, right under the bar and the hints, instead of centred between two empty bands;
  // noVNC centres its canvas with margin:auto, so the page sets the margin as the query changes (a style the CSP allows from script).
  // The body's data-fit names the same answer, so the stylesheet's rules for the 1:1 desktop follow this one query and add no width query.
  const fit = () => {
    rfb.scaleViewport = narrow.matches;
    document.body.dataset.fit = narrow.matches ? "scaled" : "one-to-one";
    const canvas = document.querySelector("#screen canvas");
    if (canvas) canvas.style.margin = narrow.matches ? "0 auto" : "auto";
  };
  fit();
  narrow.addEventListener("change", fit);
}
// noVNC paints its own screen layer rgb(40, 40, 40); the page colour keeps one background behind every card.
rfb.background = "#1e1e1e";
// The person takes over with the Take over button and hands back with Hand back. Until then the desktop is view-only: noVNC
// sends no pointer or key event. Once the person is in control every key goes to the desktop but Ctrl+Alt+Shift+H, which hands back.
rfb.viewOnly = true;
rfb.focusOnClick = false;
const AGENT_TEXT = "The agent is in control. Select Take over to use the desktop.";
// What the bar says for the agent once the bridge answered Take over with 409: the page offers no Take over to select.
const AGENT_BLOCKED_TEXT = "The agent is in control.";
const YOU_TEXT = "You are in control. Select Hand back (or press Ctrl+Alt+Shift+H) when you are done.";
const HINT_TEXT = "Select Take over (top right) to use the desktop yourself.";
const HINT_MS = 4000;
const TAKE_OVER_FAILED_TEXT = "Take over did not reach the desktop. Select Take over to try again.";
const HAND_BACK_FAILED_TEXT = "Hand back did not reach the desktop. Select Hand back to try again.";
// Said when the bridge answers Take over with 409: the desktop's input is unknown, so no Take over and no new link gets past it.
const TAKE_OVER_BLOCKED_TEXT = "The desktop's last input was not confirmed, so it can't be handed to you. Restart the desktop to take over.";
// What a report resolves to when the bridge answers 409.
const BLOCKED = "blocked";
// The waits before each try of a hand-back report. While none is taken the bridge keeps the person in control and the agent's input refused.
const HAND_BACK_WAITS_MS = [0, 250, 750];
// How long a report waits for the bridge's answer before it is aborted and counts as not taken: longer than the bridge's own 3 s for a Take over.
const REPORT_TIMEOUT_MS = 5000;
// What Take over says, disabled, while its report is in flight, and what the bar says meanwhile.
const TAKING_OVER_TEXT = "Taking over…";
const TAKING_OVER_STATUS_TEXT = "Taking over… the agent will pause.";
// The disabled Hand back label and the status sentences for the first try and retries.
const HANDING_BACK_TEXT = "Handing back…";
const HANDING_BACK_STATUS_TEXT = "Handing back… the agent will continue.";
const HAND_BACK_RETRYING_TEXT = "Hand back did not reach the desktop; trying again. Closing this tab also hands the desktop back to the agent.";
// What the bar says after a hand-back the page sent on its own failed: the bridge may hold the person's late Take over, so the agent may be paused.
const AGENT_MAY_BE_PAUSED_TEXT = "The agent may still be paused. Select Hand back to let it continue.";
const statusText = document.getElementById("status-text");
const takeOver = document.getElementById("take-over");
const handBack = document.getElementById("hand-back");
const hint = document.getElementById("hint");
let hintTimer;
const hideHint = () => { clearTimeout(hintTimer); hint.hidden = true; hint.textContent = ""; };
// A hint that stays (a failed change of control: it names a step the person has left to take) has no timer: it goes at the next change of
// control the bridge took, or at the person's next step: selecting Take over or Hand back (the chord included), or a press on the desktop
// that shows the click hint in its place. Any other hint goes after HINT_MS.
const showHint = (text, stays = false) => {
  hint.textContent = text;
  hint.hidden = false;
  clearTimeout(hintTimer);
  if (!stays) hintTimer = setTimeout(hideHint, HINT_MS);
};
// Each change of control goes to the bridge, one report at a time and in order, so the agent's input is refused while the person is in control.
// The secret is in a header of a same-origin request: never in an address. A report resolves to whether the bridge took it.
// A same-origin referrer policy keeps the page's own Origin on the request in every browser, and the address it sends is the bare "/".
// A hand-back the bridge did not take (a failed request or a non-2xx answer) is sent again after each wait in HAND_BACK_WAITS_MS, and a later
// report waits for its last try. Nothing is sent once the page's WebSocket has closed: the bridge then gives the desktop back to the agent itself.
// A try with no answer after REPORT_TIMEOUT_MS is aborted and resolves to null: not taken, and an answer after that is not read. A 409 answer
// resolves to BLOCKED: not taken, and the desktop can't be handed over at all.
const send = (who) => {
  const controller = new AbortController();
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(null); }, REPORT_TIMEOUT_MS); });
  const answered = fetch("/control", {
    method: "POST", mode: "same-origin", headers: { "x-omega-control": control }, body: who, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "same-origin",
    signal: controller.signal
  }).then((answer) => (answer.ok ? true : answer.status === 409 ? BLOCKED : false), () => false);
  return Promise.race([answered, late]).finally(() => clearTimeout(timer));
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let reports = Promise.resolve(true);
// Resolves to true once a try is taken, else to the last try's result: false for a refusal, a failed request or a closed page, null for no answer,
// BLOCKED for a 409.
const reportControl = (who, onRetry) => (reports = reports.then(async () => {
  let last = false;
  for (const ms of who === "agent" ? HAND_BACK_WAITS_MS : [0]) {
    if (ms > 0) {
      onRetry?.();
      await wait(ms);
    }
    if (document.body.dataset.state !== "connected") return false;
    last = await send(who);
    if (last === true) return true;
  }
  return last;
}));
// True after a hand-back the page sent on its own (after a Take over with no answer, see takeOverNow) did not reach the bridge after every
// try: the page stays view-only and shows Hand back with a hint that stays, and Hand back sends the report again with its own tries.
let handBackFailed = false;
const reportAgentAfterUnknownTakeOver = () => {
  void reportControl("agent").then((taken) => {
    // A closed page, or a Take over the bridge took since, has the last word.
    if (taken || document.body.dataset.state !== "connected" || document.body.dataset.control !== "agent") return;
    handBackFailed = true;
    takeOver.hidden = true;
    handBack.hidden = false;
    statusText.textContent = AGENT_MAY_BE_PAUSED_TEXT;
    showHint(HAND_BACK_FAILED_TEXT, true);
    handBack.focus();
  });
};
// What noVNC last sent for its canvas: the pointer position and whether a button is down, so a hand-back can let go of a button the person
// still holds: once view-only, noVNC sends nothing, and the person's own release would not reach the desktop. noVNC sets its buttons on a
// mouse press or release on the canvas (a press there captures the pointer, so the moves and the release that follow reach it too) and on
// a touch drag (its left button) or long press (its right button); a move only moves the pointer.
let pointer = { x: 0, y: 0, buttons: 0 };
const onScreen = (event) => event.target !== null && event.target === document.querySelector("#screen canvas");
const onMouse = (event) => {
  if (!onScreen(event)) return;
  pointer = { x: event.clientX, y: event.clientY, buttons: event.type === "mousemove" ? pointer.buttons : event.buttons };
};
const onGesture = (event) => {
  const type = event.detail?.type;
  if (!onScreen(event) || (type !== "drag" && type !== "longpress")) return;
  pointer = { x: event.detail.clientX, y: event.detail.clientY, buttons: event.type === "gestureend" ? 0 : type === "drag" ? 1 : 2 };
};
for (const type of ["mousedown", "mousemove", "mouseup"]) window.addEventListener(type, onMouse, true);
for (const type of ["gesturestart", "gesturemove", "gestureend"]) window.addEventListener(type, onGesture, true);
// Counts the person's steps back to the agent (Hand back, the chord, the first state on connect). A Take over remembers the count it was
// selected at; when the bridge takes it after a later hand-back was selected, it is not applied: the hand-back's report is queued after it
// and decides the end state, so the page never shows the person in control while the bridge goes back to the agent.
let handBacks = 0;
// True once the bridge answered Take over with 409: Take over stays hidden and does nothing, and the terminal line stays for this page.
let takeOverBlocked = false;
const applyControl = (who) => {
  if (document.body.dataset.state !== "connected") return;
  const you = who === "you";
  if (!you) handBacks += 1;
  handBackFailed = false;
  document.body.dataset.control = who;
  statusText.textContent = you ? YOU_TEXT : takeOverBlocked ? AGENT_BLOCKED_TEXT : AGENT_TEXT;
  rfb.viewOnly = !you;
  rfb.focusOnClick = you;
  takeOver.hidden = you || takeOverBlocked;
  handBack.hidden = !you;
  hideHint();
  if (takeOverBlocked) showHint(TAKE_OVER_BLOCKED_TEXT, true);
  if (you) rfb.focus({ preventScroll: true });
  else {
    rfb.blur();
    // The same focus after the button and after the chord: on Take over, with no keyboard ring.
    takeOver.focus({ preventScroll: true, focusVisible: false });
  }
};
// Hand back, by the button or the chord, while the person is in control. The person stays in control, as the bar and the desktop's green
// frame show, until the bridge confirms it. The bar gives a separate status on retries. The page goes view-only
// before the report, as the bridge lets the agent act the moment it takes it: a key or button the person still holds is let go on the
// desktop first, and the desktop is not driven from both sides. Taken, the page shows the agent in control. Not taken after every try, the
// person is in control as before, input back on, with a hint that stays and the focus on Hand back, which sends the report again. A last try
// with no answer is not a failure but unknown: the bridge may still take a late try and give the agent the desktop. The page then stays
// view-only and asks the bridge again with the same report before it turns the person's input back on (as after a Take over with no answer):
// taken, the agent is shown in control; refused, the person is in control as after a failed hand-back; no answer again, the page stays
// view-only and says the agent may still be paused, with the hint and Hand back, which sends the report again.
let handingBack = false;
const HAND_BACK_LABEL = handBack.textContent;
const showHandBackRetry = () => {
  const { state, pending } = document.body.dataset;
  if (state === "connected" && pending === "hand-back" && statusText.textContent === HANDING_BACK_STATUS_TEXT) {
    statusText.textContent = HAND_BACK_RETRYING_TEXT;
  }
};
const handBackNow = () => {
  if (handingBack || document.body.dataset.state !== "connected" || document.body.dataset.control !== "you") return;
  handingBack = true;
  // noVNC releases the keys it still counts as down when the window loses focus. Do that while input is still on, so a key held at
  // hand-back (a Shift of a Shift-click, or the chord below) is let go on the desktop and does not stay down for the agent. Then a mouse
  // button still down goes the same way: noVNC gets a release with no button at the last pointer position and sends it on.
  window.dispatchEvent(new Event("blur"));
  const canvas = document.querySelector("#screen canvas");
  if (pointer.buttons !== 0 && canvas !== null) {
    canvas.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: pointer.x, clientY: pointer.y, button: 0, buttons: 0 }));
  }
  rfb.viewOnly = true;
  rfb.focusOnClick = false;
  rfb.blur();
  hideHint();
  document.body.dataset.pending = "hand-back";
  statusText.textContent = HANDING_BACK_STATUS_TEXT;
  handBack.textContent = HANDING_BACK_TEXT;
  handBack.disabled = true;
  const stillYou = () => document.body.dataset.state === "connected" && document.body.dataset.control === "you";
  const report = (who) => reportControl(who, showHandBackRetry);
  void report("agent").then((taken) => (taken === null && stillYou() ? report("agent") : taken)).then((taken) => {
    handingBack = false;
    delete document.body.dataset.pending;
    handBack.textContent = HAND_BACK_LABEL;
    handBack.disabled = false;
    if (!stillYou()) return;
    if (taken === null) {
      statusText.textContent = AGENT_MAY_BE_PAUSED_TEXT;
      showHint(HAND_BACK_FAILED_TEXT, true);
      handBack.focus();
      return;
    }
    if (taken) {
      applyControl("agent");
      return;
    }
    rfb.viewOnly = false;
    rfb.focusOnClick = true;
    statusText.textContent = YOU_TEXT;
    showHint(HAND_BACK_FAILED_TEXT, true);
    handBack.focus();
  });
};
// Take over: the page shows the person in control only once the bridge has it, so new agent input is already refused when it says so.
// While its report is in flight the bar says TAKING_OVER_STATUS_TEXT; it says AGENT_TEXT again on every outcome but a taken one.
// One selected while a hand-back is being tried waits for its last try; if both fail, the Hand back hint stays, as that is the step left.
// One the person overrode by selecting Hand back again before its answer came is dropped, taken or not (see handBacks). Until its report
// settles the button says TAKING_OVER_TEXT and is disabled; it is back to Take over on every outcome. One with no answer in time may still
// reach the bridge late, so the page then reports the agent in control, which the bridge takes whether or not it had the Take over; when
// that hand-back is not taken after all its tries, the page shows the failed Hand back as after Hand back itself. Disabled, the button loses
// the focus: on a failed Take over it gets it back if it had it when selected. One the bridge answers with 409 hides Take over for good and
// shows TAKE_OVER_BLOCKED_TEXT, with no retry and no new-link fallback: neither gets past a desktop whose input is unknown.
let takingOver = false;
const takeOverNow = () => {
  if (takingOver || takeOverBlocked || document.body.dataset.state !== "connected" || document.body.dataset.control !== "agent") return;
  takingOver = true;
  hideHint();
  const label = takeOver.textContent;
  const focused = document.activeElement === takeOver;
  takeOver.textContent = TAKING_OVER_TEXT;
  takeOver.disabled = true;
  document.body.dataset.pending = "take-over";
  statusText.textContent = TAKING_OVER_STATUS_TEXT;
  const selectedAt = handBacks;
  void reportControl("you").then((taken) => {
    takingOver = false;
    takeOver.textContent = label;
    takeOver.disabled = false;
    if (document.body.dataset.pending === "take-over") delete document.body.dataset.pending;
    if (document.body.dataset.state === "connected" && document.body.dataset.control === "agent") statusText.textContent = AGENT_TEXT;
    if (taken === null) reportAgentAfterUnknownTakeOver();
    if (document.body.dataset.state !== "connected" || selectedAt !== handBacks) return;
    if (taken === true) applyControl("you");
    else if (taken === BLOCKED) {
      takeOverBlocked = true;
      takeOver.hidden = true;
      statusText.textContent = AGENT_BLOCKED_TEXT;
      showHint(TAKE_OVER_BLOCKED_TEXT, true);
    } else if (!handBackFailed) {
      showHint(TAKE_OVER_FAILED_TEXT, true);
      if (focused) takeOver.focus();
    }
  });
};
// Hand back while the person is in control; after a failed hand-back the page sent on its own, Hand back sends that report again with its
// own tries, says Handing back… meanwhile as above, and shows the agent in control only once the bridge takes it.
const handBackSelected = () => {
  if (document.body.dataset.control === "you") handBackNow();
  else if (handBackFailed && !handingBack && document.body.dataset.control === "agent") {
    handingBack = true;
    hideHint();
    document.body.dataset.pending = "hand-back";
    statusText.textContent = HANDING_BACK_STATUS_TEXT;
    handBack.textContent = HANDING_BACK_TEXT;
    handBack.disabled = true;
    void reportControl("agent", showHandBackRetry).then((taken) => {
      handingBack = false;
      delete document.body.dataset.pending;
      handBack.textContent = HAND_BACK_LABEL;
      handBack.disabled = false;
      if (document.body.dataset.state !== "connected" || document.body.dataset.control !== "agent") return;
      if (taken) {
        applyControl("agent");
        return;
      }
      statusText.textContent = AGENT_MAY_BE_PAUSED_TEXT;
      showHint(HAND_BACK_FAILED_TEXT, true);
      handBack.focus();
    });
  }
};
const setControl = (who) => { if (who === "you") takeOverNow(); else handBackSelected(); };
rfb.addEventListener("connect", () => { document.body.dataset.state = "connected"; document.getElementById("spinner")?.remove(); applyControl("agent"); takeOver.blur(); });
takeOver.addEventListener("click", () => setControl("you"));
handBack.addEventListener("click", () => setControl("agent"));
// Once the person is in control noVNC takes every key, Tab included, so this chord is the keyboard's way back to the agent.
// It runs in the capture phase, before noVNC, and is the only key the page keeps for itself. While a hand-back is being tried it does
// nothing more. After a hand-back that did not reach the bridge the focus is on Hand back, which Enter or Space selects, and the chord works.
// Set when the chord hands back, so the H let go after it does not say Not sent.
let chordKeyUp = false;
document.addEventListener("keydown", (event) => {
  if (document.body.dataset.control !== "you" || !event.ctrlKey || !event.altKey || !event.shiftKey || event.code !== "KeyH") return;
  event.preventDefault();
  event.stopPropagation();
  chordKeyUp = true;
  setControl("agent");
}, true);
// A click on the desktop while the agent is in control sends nothing (the RFB is view-only) and says where the control is; after a failed
// hand-back the Hand back hint stays in its place, while Take over is pending its button already says so, and after a 409 the page offers
// no Take over to point at.
document.getElementById("screen").addEventListener("pointerdown", () => {
  if (document.body.dataset.state !== "connected" || document.body.dataset.control !== "agent" || handBackFailed || takingOver || takeOverBlocked) return;
  showHint(HINT_TEXT);
}, true);
// After Hand back the desktop takes no key from the person (the RFB is view-only and sends nothing), so a key typed on the page says Not
// sent, as a click on the desktop says where the control is; while a hand-back is on its way it says that one is. The page reads the key
// as it is let go and keeps nothing from the desktop. A modifier on its own, a shortcut with Ctrl, Alt or Meta, Tab, Enter and Space (which
// select a button or a link; a button its own click disables leaves the focus on the page) and the H of the Ctrl+Alt+Shift+H chord say
// nothing; neither does a key while a pending Take over, an error line or a 409 has its own line.
const NOT_SENT_TEXT = "Not sent: the agent has the desktop. Select Take over to type on it yourself.";
const NOT_SENT_HANDING_BACK_TEXT = "Not sent: the desktop is being handed back to the agent.";
const QUIET_KEYS = ["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock", "Tab", "Enter", " "];
document.addEventListener("keyup", (event) => {
  if (chordKeyUp && event.code === "KeyH") {
    chordKeyUp = false;
    return;
  }
  const { state, control, pending } = document.body.dataset;
  if (state !== "connected" || event.ctrlKey || event.altKey || event.metaKey || QUIET_KEYS.includes(event.key)) return;
  if (!hint.hidden && hint.classList.contains("hint-error")) return;
  if (pending === "hand-back") showHint(NOT_SENT_HANDING_BACK_TEXT);
  else if (control === "agent" && pending === undefined && !handBackFailed && !takingOver && !takeOverBlocked) showHint(NOT_SENT_TEXT);
});
// One sentence for every disconnect: a server-side close while connected reports clean, only real failures do not, and the next step is the same.
rfb.addEventListener("disconnect", () => {
  document.body.dataset.state = "closed";
  status.textContent = "This viewer has closed or lost its connection to the desktop. Ask your code or the agent for a new viewer link.";
  delete document.body.dataset.control;
  delete document.body.dataset.pending;
  handBackFailed = false;
  takeOver.hidden = true;
  handBack.hidden = true;
  hideHint();
  try { rfb.blur(); } catch (error) { /* the RFB may already be torn down */ }
});
rfb.addEventListener("credentialsrequired", () => { rfb.sendCredentials({ password }); });
// What the agent is doing around take-over, said in the bar: paused while the person is in control, continuing for a moment after Hand back.
// The note follows control, pending changes, the status sentence and error hints without changing the control paths.
const PAUSED_TEXT = "The agent is paused. Select Hand back to let it continue.";
const CONTINUING_TEXT = "The agent is continuing.";
const CONTINUING_MS = 3000;
const controlNote = document.getElementById("control-note");
// While a Hand back is on its way the person is still in control: a line ahead of the bar's sentence says so, beside the paused note, so
// "Handing back…" and the retry sentence do not read as if the agent had the desktop. The page adds it, as the served bar holds three spans.
const CONTROL_LINE_TEXT = "You are in control. ";
const controlLine = typeof document.createElement === "function" ? document.createElement("span") : null;
if (controlLine !== null) {
  controlLine.id = "control-line";
  controlLine.hidden = true;
  controlLine.textContent = CONTROL_LINE_TEXT;
  statusText.parentNode?.insertBefore(controlLine, statusText);
}
const followControlLine = () => {
  if (controlLine === null) return;
  const { state, control, pending } = document.body.dataset;
  controlLine.hidden = !(state === "connected" && control === "you" && pending === "hand-back");
};
let controlNoteTimer;
const showControlNote = (text) => {
  clearTimeout(controlNoteTimer);
  controlNote.textContent = text;
  controlNote.hidden = text === "";
};
// A failed change of control is an error, not a tip: its hint takes the error style, and a second failure in a row adds a way out.
const FAILED_HINTS = [TAKE_OVER_FAILED_TEXT, HAND_BACK_FAILED_TEXT];
const FALLBACK_TEXT = "If it keeps failing, close this tab and open the desktop viewer again from your app.";
const hintFallback = document.getElementById("hint-fallback");
let failuresInARow = 0;
let shownControl;
const clearContinuingNote = () => {
  if (controlNote.textContent === CONTINUING_TEXT) showControlNote("");
};
// While the person is in control the bar's sentence and the hints change with each step of a Hand back: Handing back…, the retry
// sentence, the error line and its way out. Each would move the desktop down or up. So for as long as the person is in control the bar
// and the hints keep the room the tallest of them takes at this width, measured on a hidden copy, and the desktop stays where it is.
const hintsBox = document.getElementById("hints");
const measured = (node, fill) => {
  const probe = node.cloneNode(true);
  probe.removeAttribute("role");
  probe.removeAttribute("aria-live");
  probe.setAttribute("aria-hidden", "true");
  probe.querySelectorAll("[role]").forEach((child) => { child.removeAttribute("role"); child.removeAttribute("aria-live"); });
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.left = "0";
  probe.style.top = "0";
  probe.style.minHeight = "0";
  probe.style.width = node === status ? node.getBoundingClientRect().width + "px" : "";
  fill(probe);
  document.body.append(probe);
  const height = probe.getBoundingClientRect().height;
  probe.remove();
  return height;
};
let reserving = false;
const reserveLines = () => {
  if (typeof status.cloneNode !== "function" || hintsBox === null) return;
  const { state, control } = document.body.dataset;
  const keep = state === "connected" && control === "you";
  if (!keep) {
    if (!reserving) return;
    reserving = false;
    status.style.minHeight = "";
    hintsBox.style.minHeight = "";
    delete hintsBox.dataset.reserve;
    return;
  }
  reserving = true;
  hintsBox.dataset.reserve = "";
  // The wide bar is one 38 px line at every step; below 960 px it wraps, so it keeps the height of its longest sentence.
  if (document.body.dataset.fit === "scaled") {
    status.style.minHeight = "";
    const bar = measured(status, (probe) => {
      const line = probe.querySelector("#control-line");
      if (line !== null) line.hidden = false;
      probe.querySelector("#status-text").textContent = HAND_BACK_RETRYING_TEXT;
    });
    status.style.minHeight = Math.ceil(Math.max(bar, status.getBoundingClientRect().height)) + "px";
  } else status.style.minHeight = "";
  hintsBox.style.minHeight = "";
  const box = measured(hintsBox, (probe) => {
    const shown = probe.querySelector("#hint");
    shown.hidden = false;
    shown.classList.add("hint-error");
    shown.textContent = HAND_BACK_FAILED_TEXT;
    const more = probe.querySelector("#hint-fallback");
    more.hidden = false;
    more.textContent = FALLBACK_TEXT;
  });
  hintsBox.style.minHeight = Math.ceil(box) + "px";
};
// The width query's change (which sets data-fit) comes after the resize, so the room is measured again once both have run.
window.addEventListener("resize", () => { setTimeout(() => { if (reserving) reserveLines(); }, 0); });
const followControl = () => {
  followControlLine();
  const { state, control, pending } = document.body.dataset;
  const who = state === "connected" ? control : undefined;
  const was = shownControl;
  const canContinue = who === "agent" && pending !== "take-over" &&
    (statusText.textContent === AGENT_TEXT || statusText.textContent === AGENT_BLOCKED_TEXT);
  if (who === was) {
    if (!canContinue) clearContinuingNote();
    return;
  }
  shownControl = who;
  // A change of control that went through ends a run of failures.
  failuresInARow = 0;
  if (who === "you") showControlNote(PAUSED_TEXT);
  else if (canContinue && was === "you") {
    showControlNote(CONTINUING_TEXT);
    controlNoteTimer = setTimeout(() => showControlNote(""), CONTINUING_MS);
  } else showControlNote("");
};
const followHint = (records) => {
  const failed = !hint.hidden && FAILED_HINTS.includes(hint.textContent);
  // The 409 line is an error too, but no retry or new link helps, so it does not bring the fallback.
  const blocked = !hint.hidden && hint.textContent === TAKE_OVER_BLOCKED_TEXT;
  // Each time a failure's text is set counts once, the same text set again included.
  if (failed && records.some((record) => record.type === "childList")) failuresInARow += 1;
  hint.classList.toggle("hint-error", failed || blocked);
  if (failed || blocked) clearContinuingNote();
  const fallback = failed && failuresInARow >= 2;
  hintFallback.textContent = fallback ? FALLBACK_TEXT : "";
  hintFallback.hidden = !fallback;
};
// The room is measured once the bar shows what it says for this control, the paused note included.
const controlObserver = new MutationObserver(() => { followControl(); reserveLines(); });
controlObserver.observe(document.body, { attributes: true, attributeFilter: ["data-state", "data-control", "data-pending"] });
controlObserver.observe(statusText, { childList: true, characterData: true, subtree: true });
new MutationObserver(followHint).observe(hint, { attributes: true, attributeFilter: ["hidden"], childList: true, characterData: true, subtree: true });
`;

/**
 * Added to the stylesheet when the bridge has no {@link ViewerBridgeOptions.onControl}: no one pauses the agent at Take over then, so the
 * note that says the agent is paused (or continuing) stays hidden. With a handler the stylesheet is {@link PAGE_CSS} alone.
 */
const NO_CONTROL_NOTE_CSS = "#control-note{display:none!important}\n";

/** The licence line both pages carry: the viewer page and the page for an address that opens nothing. */
const NOTICE_FOOTER = `<footer id="notice">Viewer: noVNC 1.6.0 (MPL-2.0) with pako (MIT). <a href="/THIRD-PARTY-NOTICES" target="_blank" rel="noopener noreferrer">Licenses</a></footer>`;

function pageHtml(password: string, session: string, control: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>Omega desktop viewer</title>
<meta name="omega-password" content="${password}"><meta name="omega-session" content="${session}"><meta name="omega-control" content="${control}">
<link rel="stylesheet" href="/viewer.css"></head>
<body data-state="connecting"><div id="status" role="status" aria-live="polite"><span id="spinner" aria-hidden="true"></span><span id="status-text">Connecting to the desktop…</span><span id="control-note" hidden></span></div><button id="take-over" type="button" hidden>Take over</button><button id="hand-back" type="button" aria-keyshortcuts="Control+Alt+Shift+H" title="Hand back (Ctrl+Alt+Shift+H)" hidden>Hand back</button><div id="hints"><div id="hint" role="status" aria-live="polite" hidden></div><div id="hint-fallback" role="status" aria-live="polite" hidden></div></div><div id="screen"></div>${NOTICE_FOOTER}<script type="module" src="/app.js"></script></body></html>
`;
}

/** What the viewer says for an address that opens nothing. Shared by the page and the tests' expectations. */
const GONE_SENTENCE = "This viewer link was already used or has expired, so reloading it will not reconnect. Ask your code or the agent for a new viewer link.";

/**
 * The page for a viewer address that opens nothing. Static: no script, no inline style, no credential and no outside address.
 */
function gonePage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>Omega desktop viewer</title>
<link rel="stylesheet" href="/viewer.css"></head>
<body data-state="gone"><p id="gone">${GONE_SENTENCE}</p>${NOTICE_FOOTER}</body></html>
`;
}

/**
 * The viewer's one stylesheet, served as /viewer.css (the page allows no inline style). While connected, a window 960 px wide or more has a
 * fixed one-line bar 38 px high whose overflow ends in an ellipsis. Below that the bar wraps instead: the body is a column of the bar, the
 * hints and the desktop, so a taller bar or a shown hint moves the desktop down and covers none of it, the note sits whole on its own line,
 * and the bar keeps its 140 px on the right for the fixed Take over and Hand back buttons.
 *
 * The rules after the narrow block apply at every width while connected: the body is a column of the bar, the hints and the desktop, so a
 * shown hint or error box sits between the bar and the desktop and covers no corner of the canvas (at 960 px and wider it hugs the right
 * edge under the buttons), and the licence line closes the column under the desktop. Below 960 px the page script puts the scaled desktop at the top
 * of its area, right under the bar and the hints, at the full width its aspect allows, instead of centred between two empty bands.
 *
 * The last three rules apply to the 1:1 desktop (the body's data-fit, set by the page script from its one width query) while an error box
 * shows. There the window has room for the 38 px bar, the box's row and the desktop, but not for the licence line's own row as well: at
 * 1440x900 the bar, the box's 6 px gap and its two 16 px lines (58 px in all) and the 800 px desktop take 896 px. So the licence line
 * leaves the column and sits on the left of the box's row, two short lines at most and shorter than the box, and the box leaves it that
 * room on the right. The desktop is not scaled and gets no CSS size; it keeps its whole picture inside the window, clear of both.
 */
const PAGE_CSS = `body[data-state="gone"]{display:flex;align-items:center;justify-content:center}
body[data-state="connecting"] #status{position:fixed;top:50%;left:50%;right:auto;transform:translate(-50%,-50%)}
body[data-state="closed"] #status{position:fixed;top:50%;left:50%;right:auto;transform:translate(-50%,-50%)}
#gone,body[data-state="connecting"] #status,body[data-state="closed"] #status{box-sizing:border-box;width:28em;max-width:calc(100vw - 32px);margin:0;padding:24px 28px;background:#2b2b2b;border:1px solid #555;border-radius:8px;font-size:18px;line-height:1.4;text-align:center}
html,body{margin:0;height:100%;background:#1e1e1e;color:#ddd;font:14px sans-serif}
#status{position:fixed;top:0;left:0;right:0;box-sizing:border-box;min-height:38px;padding:9px 140px 9px 8px;background:#000a;z-index:1}
#screen{width:100%;height:100%}
body[data-state="connected"] #screen{box-sizing:border-box;padding-top:38px}
body[data-state="connected"] #status{height:38px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
body[data-control="agent"] #status{border-left:6px solid #3b82f6;background:#0b1e3acc}
body[data-control="you"] #status{border-left:6px solid #22c55e;background:#06301acc}
body[data-state="closed"] #screen{opacity:.35;filter:grayscale(1);pointer-events:none}
body[data-state="connecting"] #screen{opacity:.5;pointer-events:none}
#take-over,#hand-back{position:fixed;top:4px;right:8px;z-index:2;margin:0;padding:4px 14px;border:1px solid #ddd;border-radius:4px;background:#ddd;color:#111;font:bold 14px sans-serif;cursor:pointer}
#hand-back{background:#22c55e;border-color:#22c55e}
#take-over:focus-visible,#hand-back:focus-visible{outline:3px solid #fff;outline-offset:2px}
#take-over:disabled,#hand-back:disabled{cursor:progress;background:#9ca3af;border-color:#9ca3af;color:#111}
#take-over[hidden],#hand-back[hidden],#hint[hidden],#hint-fallback[hidden],#control-note[hidden]{display:none}
#hints{position:fixed;top:44px;right:8px;z-index:2;display:flex;flex-direction:column;align-items:flex-end;gap:4px;max-width:calc(100vw - 32px)}
#hint,#hint-fallback{box-sizing:border-box;max-width:100%;padding:8px 12px;background:#2b2b2b;border:1px solid #555;border-radius:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#hint::before{content:"\\2191  "}
#hints:has(>#hint.hint-error){box-sizing:border-box;padding:8px 12px;gap:2px;align-items:flex-start;background:#3d2200;border:1px solid #f59e0b;border-radius:6px;color:#fde68a}
#hints:has(>#hint.hint-error)>#hint,#hints:has(>#hint.hint-error)>#hint-fallback{padding:0;margin:0;background:none;border:0;border-radius:0;color:inherit}
#hint.hint-error::before{content:"\\26A0\\FE0E  ";content:"\\26A0\\FE0E  " / "Error: "}
#control-note{margin-left:10px;padding:2px 8px;background:#2b2b2b;border:1px solid #555;border-radius:6px;color:#ddd}
body[data-pending] #control-note{display:none}
body[data-pending="hand-back"] #screen{cursor:progress}
#hints{pointer-events:none}
body[data-control="you"] #screen canvas{outline:3px solid #22c55e!important;outline-offset:-3px}
#spinner{display:block;width:20px;height:20px;margin:0 auto 12px;border:3px solid #555;border-top-color:#ddd;border-radius:50%;animation:omega-spin .9s linear infinite}
@keyframes omega-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){#spinner{width:auto;height:auto;border:0;border-radius:0;animation:none;line-height:1}
#spinner::before{content:"…"}}
@media (max-width:959px){body[data-state="connected"]{display:flex;flex-direction:column}
body[data-state="connected"] #status{position:relative;flex:none;height:auto;white-space:normal;overflow:visible}
body[data-state="connected"] #control-note:not([hidden]){display:table;margin:4px 0 0}
body[data-state="connected"] #screen{flex:1 1 0;min-height:0;height:auto;padding-top:0}
body[data-state="connected"] #hints{position:static;flex:none;max-width:none;margin:0 8px}
#hint,#hint-fallback{margin-top:4px;white-space:normal}}
body[data-state="connected"][data-pending] #control-note{display:none}
body[data-state="connected"]{display:flex;flex-direction:column}
body[data-state="connected"] #status{position:relative;flex:none}
body[data-state="connected"] #screen{flex:1 1 0;min-height:0;height:auto;padding-top:0}
body[data-state="connected"] #hints{position:static;flex:none;align-self:flex-end;max-width:calc(100% - 16px);margin:0 8px}
body[data-state="connected"] #hints:has(>:not([hidden])){margin-top:6px}
body[data-state="connected"] #notice{position:static;flex:none;align-self:flex-end}
#notice{position:fixed;bottom:0;right:0;padding:2px 8px;background:#000a;font-size:11px;z-index:1}
#notice a{color:#ddd}
body[data-state="connected"][data-fit="one-to-one"]:has(#hint.hint-error:not([hidden])) #notice{position:fixed;top:44px;bottom:auto;left:8px;right:auto;max-width:220px}
body[data-state="connected"][data-fit="one-to-one"] #hints:has(>#hint.hint-error:not([hidden])){max-width:calc(100% - 260px)}
body[data-state="connected"][data-fit="one-to-one"] #hints:has(>#hint.hint-error)>#hint,body[data-state="connected"][data-fit="one-to-one"] #hints:has(>#hint.hint-error)>#hint-fallback{line-height:16px}
#control-line{font-weight:bold}
body[data-state="connected"] #hints[data-reserve]{margin-top:6px}
body[data-state="connected"][data-fit="one-to-one"]:has(#hints[data-reserve]) #notice{position:fixed;top:44px;bottom:auto;left:8px;right:auto;max-width:220px}
body[data-state="connected"][data-fit="one-to-one"] #hints[data-reserve]{max-width:calc(100% - 260px)}
body[data-state="connected"][data-control="you"][data-pending="hand-back"] #control-note:not([hidden]){display:inline}
body[data-state="connected"][data-fit="scaled"][data-control="you"][data-pending="hand-back"] #control-note:not([hidden]){display:table;margin:4px 0 0}
`;

/** The request path without its query string. */
function requestPath(request: IncomingMessage): string {
  const target = Object.hasOwn(request, "url") ? request.url : undefined;
  return (target ?? "").split("?")[0] ?? "";
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Equal-length digests of both values, compared in constant time. */
function sameSecret(expected: string, given: string): boolean {
  return timingSafeEqual(createHash("sha256").update(expected).digest(), createHash("sha256").update(given).digest());
}

/** What the `/v/` check compares against when no token is live: a fixed random value, so the compare runs in that state too. */
const NO_LIVE_TOKEN = randomBytes(24).toString("base64url");

/** What the `/control` check compares against when no control secret is live, for the same reason as {@link NO_LIVE_TOKEN}. */
const NO_LIVE_CONTROL = randomBytes(24).toString("base64url");

/**
 * Whether `presented` is the live control secret: one {@link sameSecret} in every state, a live secret or none alike, as {@link viewerTokenOpens}.
 */
function controlSecretMatches(live: string | undefined, presented: string): boolean {
  const same = sameSecret(live ?? NO_LIVE_CONTROL, presented);
  return live !== undefined && presented.length > 0 && same;
}

/**
 * Whether `presented` is the live viewer token. Runs exactly one {@link sameSecret} in every state: a live token, none (used, expired or
 * closed over) and an empty presented token alike, so the time the check takes is no signal for whether a token is live.
 */
export function viewerTokenOpens(live: string | undefined, presented: string): boolean {
  const same = sameSecret(live ?? NO_LIVE_TOKEN, presented);
  return live !== undefined && live.length > 0 && presented.length > 0 && same;
}

async function loadNoVnc(root: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const [relative, expected] of Object.entries(NOVNC_FILES)) {
    const bytes = await readFile(`${root}${relative}`);
    if (sha256Hex(bytes) !== expected) throw new Error(`the vendored noVNC file ${relative} does not match its pinned sha256`);
    files.set(relative, bytes);
  }
  return files;
}

/** One WebSocket frame header and payload from the server, unmasked. */
function frame(opcode: number, payload: Uint8Array): Buffer {
  const length = payload.length;
  const header = length < 126 ? Buffer.from([0x80 | opcode, length]) : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff]) : (() => {
    const big = Buffer.alloc(10);
    big[0] = 0x80 | opcode;
    big[1] = 127;
    big.writeBigUInt64BE(BigInt(length), 2);
    return big;
  })();
  return Buffer.concat([header, payload]);
}

/** Starts the viewer's listener on `127.0.0.1`. */
export async function openBrowserViewer(options: ViewerBridgeOptions): Promise<BrowserViewer> {
  const assets = await loadNoVnc(options.noVncRoot ?? vendorRoot());
  const notices = await readFile(noticesFile());
  const password = options.password;
  const ttl = options.tokenTtlMs ?? VIEWER_TOKEN_TTL_MS;
  let token: string | undefined = randomBytes(24).toString("base64url");
  let session: string | undefined;
  let sessionExpiry: NodeJS.Timeout | undefined;
  let secrets = true;
  // The control secret of the page that was served, and the one that is live: the page's WebSocket is open. Only a live one is accepted.
  let pageControl: string | undefined;
  let control: string | undefined;
  let controlState: ViewerControl = "agent";
  // Counts the changes, so a Take over that did not go through is undone only when nothing has changed since.
  let changes = 0;
  // The Take over whose promise is still settling: a repeated `you` report shares its answer.
  let takingOver: Promise<ControlAnswer> | undefined;
  const onControl = ownOption(options, "onControl");
  const onPersonInput = ownOption(options, "onPersonInput");
  const css = onControl === undefined ? PAGE_CSS + NO_CONTROL_NOTE_CSS : PAGE_CSS;
  // Whether the person pressed since the last Take over: only the first press after each one is told.
  let pressed = false;
  // How many Take overs there were: a connection forgets where the pointer was at each, as the agent may have moved it since.
  let takeOvers = 0;
  // Each connection's held input: a Hand back forwards it before `onControl` is told, so the agent acts after the person's keys; a connection
  // that ends or a viewer that closes drops it, so a closing viewer types nothing.
  const heldInputs = new Set<{ readonly release: () => void; readonly drop: () => void }>();
  /**
   * A press the page's WebSocket relayed: told to `onPersonInput` when it is the first while the person is in control. Returns what the
   * input waits for before it goes to the desktop: the promise `onPersonInput` returned, if it returned a thenable.
   */
  const personPressed = (press: "click" | "key"): Promise<unknown> | undefined => {
    if (controlState !== "you" || pressed) return undefined;
    pressed = true;
    try {
      // The desktops of this package read what the press is: "click" names the window under the pointer, "key" is every other press.
      const told = (onPersonInput as ((press: "click" | "key") => void | PromiseLike<void>) | undefined)?.(press);
      // A thenable's `then` is called in a later job, and what it throws rejects the promise: either way the input goes on.
      return told !== null && (typeof told === "object" || typeof told === "function") && typeof (told as { then?: unknown }).then === "function"
        ? Promise.resolve(told) : undefined;
    } catch { return undefined; /* the caller's error does not reach the page or the bridge */ }
  };
  /**
   * Records the change and tells `onControl`. Returns `undefined` when there is nothing to wait for, or a promise that resolves to the answer's
   * status once the promise `onControl` returned settled, or after {@link CONTROL_SETTLE_MS}: 204 when the change stands. A hand-back stands
   * either way. A Take over whose promise rejects (the host could not release what the agent held) or is still pending does not: the bridge
   * goes back to the agent and tells `onControl("agent")`, so the person does not get a desktop with the agent's keys or buttons in an unknown
   * state. It resolves to 409 when the rejection's error is marked `cannotHandOver`, and to 503 otherwise.
   */
  const setControlState = (who: ViewerControl): Promise<ControlAnswer> | undefined => {
    if (who === controlState) return who === "you" ? takingOver : undefined;
    controlState = who;
    if (who === "you") { pressed = false; takeOvers += 1; }
    else for (const entry of [...heldInputs]) entry.release();
    const change = (changes += 1);
    let settling: unknown;
    try { settling = onControl?.(who); } catch { /* the caller's error does not reach the page or the bridge */ }
    if (settling === null || typeof settling !== "object" || typeof (settling as { then?: unknown }).then !== "function") return undefined;
    const settled = new Promise<ControlAnswer>((resolve) => {
      const timer = setTimeout(() => resolve(503), CONTROL_SETTLE_MS);
      timer.unref?.();
      const done = (answer: ControlAnswer) => { clearTimeout(timer); resolve(answer); };
      try { (settling as PromiseLike<void>).then(() => done(204), (error: unknown) => done(cannotHandOver(error) ? 409 : 503)); } catch { done(503); }
    });
    if (who === "agent") return settled.then(() => 204);
    const stands = settled.then((answer): ControlAnswer => {
      if (takingOver === stands) takingOver = undefined;
      if (change !== changes) return answer === 409 ? 409 : 503;
      if (answer !== 204) setControlState("agent");
      return answer;
    });
    takingOver = stands;
    return stands;
  };
  /**
   * The page's WebSocket ended or the viewer closed: the secret is forgotten, held input is dropped (not forwarded), and the desktop goes back
   * to the agent.
   */
  const endControl = () => {
    control = undefined;
    for (const entry of [...heldInputs]) entry.drop();
    setControlState("agent");
  };
  const sockets = new Set<Socket>();
  // The sockets of accepted WebSockets, and how many requests are in progress on each HTTP socket: neither kind is closed for a new socket.
  const bridged = new WeakSet<Socket>();
  const requestsOn = new WeakMap<Socket, number>();
  const tunnels = new Set<ChildProcess>();
  let origin = "";
  let host = "";
  let csp = "";

  const headers = (type: string): Record<string, string> => ({
    "content-type": type,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": csp,
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "x-frame-options": "DENY"
  });
  /** The plain 404; with `close`, the connection ends once it is written. */
  const notFound = (response: ServerResponse, close = false) => {
    response.writeHead(404, close ? { ...headers("text/plain; charset=utf-8"), connection: "close" } : headers("text/plain; charset=utf-8"));
    response.end("not found\n");
  };

  /**
   * The answer for a viewer address that opens nothing: a used, an expired, a closed-over, an unissued or a mistyped token. The status stays 404
   * and the body is byte-identical for all of them, so the answer is no oracle for whether a token was once valid; a 410 would claim the server
   * remembers which tokens it issued. After `close()` the listener is gone, so the browser shows its own connection error: there is nothing left
   * to serve from, and a listener is not kept open for this.
   */
  const gone = (response: ServerResponse) => {
    response.writeHead(404, headers("text/html; charset=utf-8"));
    response.end(gonePage());
  };

  /**
   * `POST /control` from the page: the body is `you` or `agent`. The body is read to its end before anything is checked, and the secret is
   * compared once in every state, so a refusal looks and takes the same whether or not a secret is live. Anything wrong gets the plain 404.
   * A body that has not ended {@link CONTROL_BODY_TIMEOUT_MS} after the request gets the plain 404 as well, and its connection is closed.
   */
  const controlRequest = (request: IncomingMessage, response: ServerResponse, givenHost: unknown, givenOrigin: unknown, given: unknown) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let late = false;
    const deadline = setTimeout(() => {
      late = true;
      if (response.headersSent) request.socket.destroy();
      else notFound(response, true);
    }, CONTROL_BODY_TIMEOUT_MS);
    deadline.unref();
    request.on("close", () => clearTimeout(deadline));
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_CONTROL_BODY_BYTES && !late) chunks.push(chunk);
    });
    request.on("error", () => request.socket.destroy());
    request.on("end", () => {
      clearTimeout(deadline);
      if (late) return;
      const body = size <= MAX_CONTROL_BODY_BYTES ? Buffer.concat(chunks).toString("latin1") : "";
      const matches = controlSecretMatches(control, typeof given === "string" ? given : "");
      if (!secrets || !matches || givenHost !== host || givenOrigin !== origin || (body !== "you" && body !== "agent")) return notFound(response);
      // The state changes before the answer leaves, so the agent's input is refused by the time the page shows the person in control,
      // and the answer waits for what `onControl` returned: the agent's input in flight is stopped and what it held is released first.
      // A Take over that did not go through gets a 503 with no body, or a 409 when the desktop can't be handed over at all, and the page
      // keeps the agent in control.
      const answer = (status: ControlAnswer) => {
        if (response.writableEnded || response.destroyed) return;
        response.writeHead(status, headers("text/plain; charset=utf-8"));
        response.end();
      };
      const settling = setControlState(body);
      if (settling === undefined) answer(204);
      else void settling.then(answer);
    });
  };

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    // A null-prototype copy of the headers: a header name is never looked up on `Object.prototype`.
    const incoming: Record<string, string | string[] | undefined> = Object.assign(Object.create(null), request.headers);
    if (request.method === "POST" && requestPath(request) === "/control") return controlRequest(request, response, incoming.host, incoming.origin, incoming["x-omega-control"]);
    if (incoming.host !== host || request.method !== "GET") return notFound(response);
    const given = incoming.origin;
    if (given !== undefined && given !== origin) return notFound(response);
    const path = requestPath(request);
    if (path.startsWith("/v/")) {
      const presented = path.slice(3);
      if (!viewerTokenOpens(token, presented)) return gone(response);
      token = undefined;
      session = randomBytes(24).toString("base64url");
      const served = randomBytes(24).toString("base64url");
      pageControl = served;
      // The page opens its WebSocket at once; a session no one used within this time is forgotten, with its control secret.
      clearTimeout(sessionExpiry);
      sessionExpiry = setTimeout(() => { session = undefined; pageControl = undefined; }, Math.min(ttl, SESSION_TTL_MS));
      sessionExpiry.unref();
      response.writeHead(200, headers("text/html; charset=utf-8"));
      response.end(pageHtml(password, session, served));
      return;
    }
    if (!secrets) return notFound(response);
    if (path === "/app.js") {
      response.writeHead(200, headers("text/javascript; charset=utf-8"));
      response.end(PAGE_SCRIPT);
      return;
    }
    if (path === "/THIRD-PARTY-NOTICES") {
      response.writeHead(200, headers("text/plain; charset=utf-8"));
      response.end(notices);
      return;
    }
    if (path === "/viewer.css") {
      response.writeHead(200, headers("text/css; charset=utf-8"));
      response.end(css);
      return;
    }
    if (path.startsWith("/novnc/")) {
      const bytes = assets.get(path.slice("/novnc/".length));
      if (bytes === undefined) return notFound(response);
      // The license and authors files are text; only the scripts are JavaScript.
      response.writeHead(200, headers(path.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/plain; charset=utf-8"));
      response.end(bytes);
      return;
    }
    notFound(response);
  });

  server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    // Node hands the socket over without an error listener: a reset during the handshake must not crash the host.
    socket.on("error", () => socket.destroy());
    // The handshake timeout from the connection stays on until the request has passed every check; only an accepted upgrade lifts it.
    const refuse = () => {
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      // A peer that never reads or closes cannot keep the refused socket open: it is destroyed once the grace has passed.
      setTimeout(() => socket.destroy(), REFUSED_UPGRADE_GRACE_MS).unref();
    };
    // A null-prototype copy of the headers: a header name is never looked up on `Object.prototype`.
    const incoming: Record<string, string | string[] | undefined> = Object.assign(Object.create(null), request.headers);
    const protocols = String(incoming["sec-websocket-protocol"] ?? "").split(",").map((entry) => entry.trim());
    const wanted = session === undefined ? undefined : `${SESSION_PROTOCOL_PREFIX}${session}`;
    const key = incoming["sec-websocket-key"];
    const path = requestPath(request);
    if (!secrets || incoming.host !== host || incoming.origin !== origin || path !== "/ws" || typeof key !== "string" || wanted === undefined
      || !protocols.some((entry) => entry.length === wanted.length && sameSecret(wanted, entry))) return refuse();
    socket.setTimeout(0);
    session = undefined;
    // The page's control secret is live for as long as this WebSocket is open.
    control = pageControl;
    pageControl = undefined;
    clearTimeout(sessionExpiry);
    const accept = createHash("sha1").update(key + WEBSOCKET_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\nsec-websocket-protocol: ${wanted}\r\n\r\n`);
    bridge(socket, head);
  });

  const bridge = (socket: Socket, head: Buffer) => {
    sockets.add(socket);
    bridged.add(socket);
    const tunnel = options.spawnTunnel();
    tunnels.add(tunnel);
    // A tunnel leaves the set only when it has exited, so close() still waits for one whose connection ended first.
    const gone = () => { tunnels.delete(tunnel); };
    tunnel.once("exit", gone);
    tunnel.once("error", gone);
    let buffered: Buffer = Buffer.alloc(0);
    // The client's VNC bytes, read for the person's presses only; they go to the tunnel unchanged.
    const input = new RfbClientInput();
    let readFor = takeOvers;
    let finished = false;
    let closing = false;
    // True while the tunnel's stdin has not taken the last write: the socket is paused and no further frame is parsed.
    let waitingForDrain = false;
    // The person's first press after a Take over, held for the promise `onPersonInput` returned: the frames behind it wait and are only scanned
    // for a close frame. The socket keeps reading (bounded by MAX_BUFFERED_BYTES), so a page that ends its connection or sends a close frame
    // during the hold closes it and the held press is dropped.
    let held: { readonly payload: Buffer; readonly timer: NodeJS.Timeout; readonly entry: { readonly release: () => void; readonly drop: () => void } } | undefined;
    // True between a binary frame with FIN clear and the continuation that completes it.
    let fragmenting = false;
    // Liveness: any client frame, a pong included, counts. Two intervals with none close the connection with 1001.
    let heard = false;
    let missed = 0;
    let pinger: NodeJS.Timeout | undefined;
    /** Writes the close frame, then ends the connection; a peer that is not reading cannot hold the connection open past the grace. */
    const closeAfter = (payload: Buffer) => {
      socket.write(frame(0x8, payload), finish);
      setTimeout(finish, TUNNEL_KILL_GRACE_MS).unref();
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      clearInterval(pinger);
      if (held !== undefined) held.entry.drop();
      endControl();
      socket.destroy();
      void killTunnel(tunnel);
      sockets.delete(socket);
    };
    /** Sends one close frame with `code`, then ends the connection; nothing more is parsed. */
    const closeWith = (code: number) => {
      if (finished || closing) return;
      closing = true;
      closeAfter(Buffer.from([code >> 8, code & 0xff]));
    };
    tunnel.stdout!.on("data", (chunk: Buffer) => {
      for (let offset = 0; offset < chunk.length; offset += 65_536) {
        if (!socket.write(frame(0x2, chunk.subarray(offset, offset + 65_536)))) tunnel.stdout!.pause();
      }
    });
    socket.on("drain", () => tunnel.stdout!.resume());
    // A tunnel that ends goes through the same guard as every other close: one close frame per connection.
    tunnel.stdout!.on("end", () => closeWith(1000));
    pinger = setInterval(() => {
      // While the socket is paused for the tunnel's backpressure or an input is held the client's pongs are not parsed, so a missed ping proves nothing.
      if (waitingForDrain || held !== undefined || closing) return;
      missed = heard ? 0 : missed + 1;
      heard = false;
      if (missed >= 2) return closeWith(1001);
      socket.write(frame(0x9, Buffer.alloc(0)));
    }, options.pingIntervalMs ?? VIEWER_PING_MS);
    pinger.unref();
    const onDrain = () => {
      heard = true;
      missed = 0;
      waitingForDrain = false;
      socket.resume();
      // A frame already buffered is handled now and does not wait for the client's next byte.
      receive(Buffer.alloc(0));
    };
    /** Writes a client payload to the tunnel; a write the tunnel's stdin did not take pauses the socket for its drain. */
    const forward = (payload: Buffer) => {
      if (!tunnel.stdin!.write(payload)) {
        waitingForDrain = true;
        socket.pause();
        tunnel.stdin!.once("drain", onDrain);
      }
    };
    /**
     * Holds `payload` and the frames behind it while `pending` is unsettled, for at most {@link PERSON_INPUT_HOLD_MS}, then forwards it and
     * goes on. `drop` discards it instead and forwards nothing: the connection ended or the viewer closed.
     */
    const hold = (payload: Buffer, pending: Promise<unknown>) => {
      /** Forgets the held input; true when it was still held. */
      const unhold = (): boolean => {
        if (held?.payload !== payload) return false;
        clearTimeout(held.timer);
        heldInputs.delete(entry);
        held = undefined;
        return true;
      };
      const drop = () => { unhold(); };
      const release = () => {
        if (!unhold()) return;
        if (finished || closing) return;
        heard = true;
        missed = 0;
        forward(payload);
        if (waitingForDrain) return;
        socket.resume();
        // A frame already buffered is handled at once and does not wait for the client's next byte.
        receive(Buffer.alloc(0));
      };
      const entry = { release, drop };
      held = { payload, timer: setTimeout(release, PERSON_INPUT_HOLD_MS), entry };
      heldInputs.add(entry);
      pending.then(release, release);
    };
    /**
     * The payload of the first complete close frame in the frames that wait behind a held press, unmasked; undefined when there is none. The
     * scan stops at an incomplete frame or at one the parser rejects: the parser closes for those when the hold ends.
     */
    const queuedClose = (): Buffer | undefined => {
      let at = 0;
      while (buffered.length - at >= 2) {
        const first = buffered[at]!;
        const opcode = first & 0x0f;
        if ((first & 0x70) !== 0 || (buffered[at + 1]! & 0x80) === 0) return undefined;
        let length = buffered[at + 1]! & 0x7f;
        let offset = at + 2;
        if (length === 126) {
          if (buffered.length - at < 4) return undefined;
          length = buffered.readUInt16BE(at + 2);
          offset = at + 4;
        } else if (length === 127) {
          if (buffered.length - at < 10) return undefined;
          const wide = buffered.readBigUInt64BE(at + 2);
          if (wide > BigInt(MAX_FRAME_BYTES)) return undefined;
          length = Number(wide);
          offset = at + 10;
        }
        if (length > MAX_FRAME_BYTES || buffered.length < offset + 4 + length) return undefined;
        if (opcode === 0x8) {
          if ((first & 0x80) === 0 || length > 125) return undefined;
          const mask = buffered.subarray(offset, offset + 4);
          const payload = Buffer.from(buffered.subarray(offset + 4, offset + 4 + length));
          for (let index = 0; index < payload.length; index += 1) payload[index] = payload[index]! ^ mask[index % 4]!;
          return payload;
        }
        at = offset + 4 + length;
      }
      return undefined;
    };
    const receive = (chunk: Buffer) => {
      if (finished || closing) return;
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > MAX_BUFFERED_BYTES) return closeWith(1009);
      if (held !== undefined) {
        // A close frame behind the held press closes the connection as one received at any other time does; the held press and every frame
        // queued with the close frame are dropped, so a closing viewer types nothing.
        const close = queuedClose();
        if (close === undefined) return;
        held.entry.drop();
        buffered = Buffer.alloc(0);
        closing = true;
        return closeAfter(close.subarray(0, 2));
      }
      while (!waitingForDrain && held === undefined) {
        if (buffered.length < 2) return;
        const first = buffered[0]!;
        const opcode = first & 0x0f;
        const fin = (first & 0x80) !== 0;
        // Reserved bits, unmasked client frames, unknown opcodes and text frames (VNC is binary) are protocol errors.
        if ((first & 0x70) !== 0 || (buffered[1]! & 0x80) === 0) return closeWith(1002);
        if (opcode === 0x1 || (opcode >= 0x3 && opcode <= 0x7) || opcode >= 0xb) return closeWith(1002);
        if (opcode === 0x0 && !fragmenting) return closeWith(1002);
        if (opcode === 0x2 && fragmenting) return closeWith(1002);
        let length = buffered[1]! & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffered.length < 4) return;
          length = buffered.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffered.length < 10) return;
          const wide = buffered.readBigUInt64BE(2);
          if (wide > BigInt(MAX_FRAME_BYTES)) return closeWith(1009);
          length = Number(wide);
          offset = 10;
        }
        // A control frame is never fragmented and carries at most 125 bytes.
        if (opcode >= 0x8 && (!fin || length > 125)) return closeWith(1002);
        if (length > MAX_FRAME_BYTES) return closeWith(1009);
        if (buffered.length < offset + 4 + length) return;
        const mask = buffered.subarray(offset, offset + 4);
        const payload = Buffer.from(buffered.subarray(offset + 4, offset + 4 + length));
        for (let index = 0; index < payload.length; index += 1) payload[index] = payload[index]! ^ mask[index % 4]!;
        buffered = buffered.subarray(offset + 4 + length);
        heard = true;
        if (opcode === 0x2 || opcode === 0x0) {
          fragmenting = !fin;
          // A pointer move alone (no button held) is not a press: it goes on at once and the focus guard keeps running.
          const before = input.presses;
          const clicks = input.clicks;
          if (readFor !== takeOvers) { readFor = takeOvers; input.forgetPoint(); }
          input.read(payload);
          const pending = input.presses > before ? personPressed(input.clicks > clicks ? "click" : "key") : undefined;
          if (pending !== undefined) {
            hold(payload, pending);
            // A close frame that came in the same chunk as the press is read during the hold too: the page may send nothing after it.
            return receive(Buffer.alloc(0));
          }
          forward(payload);
        } else if (opcode === 0x8) {
          closing = true;
          return closeAfter(payload.subarray(0, 2));
        } else if (opcode === 0x9) {
          socket.write(frame(0xa, payload));
        }
      }
    };
    socket.on("data", receive);
    // Bytes that came in the same packet as the handshake.
    if (head.length > 0) receive(head);
    socket.on("close", finish);
    // The server keeps a socket half-open when the page ends its side; a page that went away ends the connection (and the person's control) at once.
    socket.on("end", finish);
    socket.on("error", finish);
    // A tunnel that cannot start (no docker binary, no file descriptors) ends this connection and nothing else.
    tunnel.on("error", finish);
    tunnel.on("close", finish);
    tunnel.stdin!.on("error", finish);
  };

  // A connection that sends neither a request nor an upgrade within the timeout is destroyed; the first of either lifts the timer.
  const handshakeTimeout = options.handshakeTimeoutMs ?? VIEWER_HANDSHAKE_TIMEOUT_MS;
  server.headersTimeout = handshakeTimeout;
  server.requestTimeout = handshakeTimeout;
  // The cap is this listener's own and not `server.maxConnections`, which refuses every socket past it: a local process holding 16 idle
  // keep-alive sockets (one request every few seconds keeps each) would lock the page out and fail its Hand back. Instead a socket past the cap
  // closes the oldest one that is idle (no request in progress, not the page's accepted WebSocket) and is served. Only when all are busy is it
  // closed before anything on it is read; a busy socket frees itself soon: a `/control` body has 2 s, an answer at most 3 s more. `sockets`
  // holds every open socket in the order it was accepted, an upgraded one included until it closes.
  server.on("connection", (socket: Socket) => {
    if (sockets.size >= MAX_VIEWER_SOCKETS) {
      let oldestIdle: Socket | undefined;
      for (const held of sockets) if (!bridged.has(held) && (requestsOn.get(held) ?? 0) === 0) { oldestIdle = held; break; }
      // Node's HTTP parser is attached but has read nothing yet: destroyed now, the socket is never served.
      if (oldestIdle === undefined) { socket.destroy(); return; }
      sockets.delete(oldestIdle);
      oldestIdle.destroy();
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setTimeout(handshakeTimeout, () => socket.destroy());
  });
  // A request is in progress from its head to the end of its answer (written, or the connection gone); a pipelined one counts as well.
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    const socket = request.socket;
    socket.setTimeout(0);
    requestsOn.set(socket, (requestsOn.get(socket) ?? 0) + 1);
    let done = false;
    const ended = () => {
      if (done) return;
      done = true;
      requestsOn.set(socket, (requestsOn.get(socket) ?? 1) - 1);
    };
    response.once("finish", ended);
    response.once("close", ended);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  host = `127.0.0.1:${port}`;
  origin = `http://${host}`;
  csp = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src ws://${host} ${host}/control; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  const url = `${origin}/v/${token}`;
  const expiry = setTimeout(() => { token = undefined; }, ttl);
  expiry.unref();

  let closed: Promise<void> | undefined;
  return {
    url,
    port,
    close() {
      closed ??= (async () => {
        clearTimeout(expiry);
        clearTimeout(sessionExpiry);
        token = undefined;
        session = undefined;
        pageControl = undefined;
        secrets = false;
        endControl();
        for (const socket of sockets) socket.destroy();
        const ending = [...tunnels].map((tunnel) => killTunnel(tunnel));
        sockets.clear();
        await Promise.all([new Promise<void>((resolve) => server.close(() => resolve())), ...ending]);
      })();
      return closed;
    }
  };
}
