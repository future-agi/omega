import { spawn } from "node:child_process";
import { request } from "node:http";
import type { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startKeepingFocus } from "./desktop-state.js";
import { RfbClientInput } from "./rfb-client-input.js";
import { openBrowserViewer, type BrowserViewer, type ViewerControl } from "./viewer-bridge.js";
import { delay, get, maskedBinary, readPage, watch, webSocket } from "./viewer.test-support.js";
import { PersonControl, personPressSignal } from "./xdotool-input.js";

/**
 * The focus guard an app start leaves after Take over ends at the person's first press: a key or pointer-button press, not a pointer move
 * alone (desktop-guard-pointer-move.test.ts), so it moves the keyboard after no press of theirs. The bridge sees it in the client's VNC
 * messages its WebSocket relays (a KeyEvent with the down flag, a PointerEvent with a button or wheel bit set) and tells `onPersonInput`,
 * once per Take over and only while the person is in control; the desktops'
 * PersonControl aborts the guard's press signal there. A focus restore still running at the start's 3 s deadline is waited for, so the
 * Take over waits for it (the bridge answers 503 when it outlasts the bridge's 3 s). A bridge with no `onControl` hides the note that says
 * the agent is paused; with one, the stylesheet is the page's own.
 */

const HANDSHAKE = Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([2]), Buffer.alloc(16, 7), Buffer.from([1])]);
const key = (down: boolean, keysym = 0x61) => { const bytes = Buffer.alloc(8); bytes[0] = 4; bytes[1] = down ? 1 : 0; bytes.writeUInt32BE(keysym, 4); return bytes; };
const pointer = (mask: number, x = 10, y = 20) => { const bytes = Buffer.alloc(6); bytes[0] = 5; bytes[1] = mask; bytes.writeUInt16BE(x, 2); bytes.writeUInt16BE(y, 4); return bytes; };
const setPixelFormat = () => { const bytes = Buffer.alloc(20); bytes[0] = 0; return bytes; };
const setEncodings = (count: number) => { const bytes = Buffer.alloc(4 + 4 * count); bytes[0] = 2; bytes.writeUInt16BE(count, 2); return bytes; };
const updateRequest = () => { const bytes = Buffer.alloc(10); bytes[0] = 3; return bytes; };

describe("RfbClientInput reads the person's presses from the client's VNC bytes", () => {
  it("skips the RFB 3.8 handshake with VNC authentication and the setup messages, and counts each move as the person's input", () => {
    const input = new RfbClientInput();
    expect(input.read(Buffer.concat([HANDSHAKE, setPixelFormat(), setEncodings(9), updateRequest(), key(false)]))).toBe(0);
    expect(input.read(Buffer.concat([pointer(0), pointer(0, 300, 200), key(false)]))).toBe(2);
    expect(input.lost).toBe(false);
  });

  it("counts a key pressed and a pointer button held, not a key's release, and a button's release as a pointer event", () => {
    const input = new RfbClientInput();
    input.read(HANDSHAKE);
    expect(input.read(key(true))).toBe(1);
    expect(input.read(key(false))).toBe(0);
    expect(input.read(pointer(1))).toBe(1);
    expect(input.read(pointer(4))).toBe(1);
    expect(input.read(pointer(0))).toBe(1);
  });

  it("reads a message split across reads, byte by byte", () => {
    const input = new RfbClientInput();
    const bytes = Buffer.concat([HANDSHAKE, setEncodings(3), pointer(0), key(true)]);
    let presses = 0;
    for (const byte of bytes) presses += input.read(Buffer.from([byte]));
    expect(presses).toBe(2);
    expect(input.lost).toBe(false);
  });

  it("skips a cut text in either length form, a fence and a desktop size", () => {
    const input = new RfbClientInput();
    input.read(HANDSHAKE);
    const cut = Buffer.alloc(8 + 5); cut[0] = 6; cut.writeInt32BE(5, 4);
    const extended = Buffer.alloc(8 + 4); extended[0] = 6; extended.writeInt32BE(-4, 4);
    const fence = Buffer.alloc(9 + 3); fence[0] = 248; fence[8] = 3;
    const size = Buffer.alloc(8 + 16); size[0] = 251; size[6] = 1;
    expect(input.read(Buffer.concat([cut, extended, fence, size, key(true)]))).toBe(1);
    expect(input.lost).toBe(false);
  });

  it("reads RFB 3.3, where the client sends its VNC answer with no choice of security type", () => {
    const input = new RfbClientInput();
    expect(input.read(Buffer.concat([Buffer.from("RFB 003.003\n", "latin1"), Buffer.alloc(16, 2), Buffer.from([1]), setPixelFormat(), pointer(1)]))).toBe(1);
  });

  it("counts bytes it cannot measure as a press, and each chunk after them as one", () => {
    const unknownMessage = new RfbClientInput();
    expect(unknownMessage.read(Buffer.concat([HANDSHAKE, Buffer.from([99, 0, 0, 0])]))).toBe(1);
    expect(unknownMessage.lost).toBe(true);
    expect(unknownMessage.read(key(false))).toBe(1);
    const otherSecurity = new RfbClientInput();
    expect(otherSecurity.read(Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([19])]))).toBe(1);
    const notRfb = new RfbClientInput();
    expect(notRfb.read(Buffer.from("GET / HTTP/1.1\r\n"))).toBe(1);
  });
});

describe("PersonControl's press signal", () => {
  it("aborts at the first press after Take over, not at a press while the agent is in control, and a new Take over starts a new one", async () => {
    const control = new PersonControl();
    let reason: unknown;
    const running = control.run(undefined, (signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => { reason = signal.reason; reject(signal.reason); }, { once: true });
    }));
    control.onPersonInput();
    const taking = control.onControl("you");
    await expect(running).rejects.toMatchObject({ reason: "person_in_control" });
    await taking;
    const pressed = personPressSignal(reason);
    expect(pressed?.aborted).toBe(false);
    control.onPersonInput();
    expect(pressed?.aborted).toBe(true);
    expect(control.onControl("agent")).toBeUndefined();
    expect(personPressSignal({})).toBeUndefined();
  });

  it("aborts at Hand back when the person pressed nothing", async () => {
    const control = new PersonControl();
    let reason: unknown;
    const running = control.run(undefined, (signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => { reason = signal.reason; reject(signal.reason); }, { once: true });
    }));
    await control.onControl("you");
    await running.catch(() => undefined);
    expect(personPressSignal(reason)?.aborted).toBe(false);
    control.onControl("agent");
    expect(personPressSignal(reason)?.aborted).toBe(true);
  });
});

describe("the focus guard after Take over ends at the person's first press", () => {
  let t0 = 0;
  const at = () => Date.now() - t0;
  beforeEach(() => { vi.useFakeTimers(); t0 = Date.now(); });
  afterEach(() => { vi.useRealTimers(); });

  function started(active: () => string, options: { readonly restore?: () => Promise<unknown>; readonly lookMs?: number } = {}) {
    const restores: { readonly window: string | undefined; readonly at: number }[] = [];
    let looks = 0;
    let looking = false;
    const io = {
      // A look reads the active window when it starts, and answers `lookMs` later.
      active: async () => {
        looks += 1;
        const now = active();
        if (options.lookMs === undefined) return now;
        looking = true;
        await new Promise((resolve) => setTimeout(resolve, options.lookMs));
        looking = false;
        return now;
      },
      start: async () => undefined,
      restore: async (window: string | undefined) => { restores.push({ window, at: at() }); return options.restore?.(); },
      windows: async () => new Set(["1"])
    };
    const control = new PersonControl();
    const close = new AbortController();
    const guards: Promise<void>[] = [];
    let settled: "pending" | "resolved" | "rejected" = "pending";
    const action = control.run(undefined, (signal) => startKeepingFocus(io, signal, { stop: close.signal, track: (running) => { guards.push(running); } }));
    action.then(() => { settled = "resolved"; }, () => { settled = "rejected"; });
    let taking: Promise<void> | undefined;
    let took: "pending" | "resolved" | "rejected" = "pending";
    setTimeout(() => {
      taking = control.onControl("you");
      taking?.then(() => { took = "resolved"; }, () => { took = "rejected"; });
    }, 100);
    return { control, close, guards, restores, looks: () => looks, looking: () => looking, settled: () => settled, took: () => took };
  }

  it("gives the keyboard back before the press, and not after it: the window the person clicked into keeps it", async () => {
    let active = "1";
    const run = started(() => active);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(run.settled()).toBe("rejected");
    expect(run.guards).toHaveLength(1);
    active = "9";
    await vi.advanceTimersByTimeAsync(200);
    expect(run.restores.map((restore) => restore.window)).toEqual(["1"]);
    active = "1";
    await vi.advanceTimersByTimeAsync(200);
    // The person clicks into the app's window: the click is their first press. The viewer holds it for the guard's last look (the
    // keyboard is on the person's window), then it lands and the guard has ended, so the keyboard stays where the click put it.
    await run.control.onPersonInput();
    active = "9";
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(run.guards);
    const looks = run.looks();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(run.restores.map((restore) => restore.window)).toEqual(["1"]);
    expect(run.looks()).toBe(looks);
    expect(vi.getTimerCount()).toBe(0);
    run.close.abort();
  });

  it("looks once more when a look was running as the first input came: a window that took the keyboard during that look loses it before the input lands", async () => {
    let active = "1";
    // The restore gives the keyboard back to the person's window.
    const run = started(() => active, { lookMs: 40, restore: async () => { active = "1"; } });
    await vi.advanceTimersByTimeAsync(2_200);
    expect(run.settled()).toBe("rejected");
    expect(run.guards).toHaveLength(1);
    while (!run.looking()) await vi.advanceTimersByTimeAsync(5);
    // The app's window takes the keyboard after the running look read the active window, and the person presses a key.
    active = "9";
    const landed = run.control.onPersonInput().then(() => active);
    await vi.advanceTimersByTimeAsync(500);
    expect(await landed).toBe("1");
    expect(run.restores.map((restore) => restore.window)).toEqual(["1"]);
    await Promise.all(run.guards);
    expect(vi.getTimerCount()).toBe(0);
    run.close.abort();
  });

  it("runs no guard at all when the person pressed before the start settled", async () => {
    let active = "1";
    const run = started(() => active);
    await vi.advanceTimersByTimeAsync(150);
    run.control.onPersonInput();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.settled()).toBe("rejected");
    active = "9";
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(run.guards);
    expect(run.restores).toEqual([]);
    run.close.abort();
  });

  it("waits for a focus restore still running at the 3 s deadline: the start and the Take over settle only after it", async () => {
    let finish: () => void = () => undefined;
    const run = started(() => (at() >= 1_000 ? "9" : "1"), { restore: () => new Promise<void>((resolve) => { finish = resolve; }) });
    await vi.advanceTimersByTimeAsync(3_500);
    expect(run.restores.map((restore) => restore.window)).toEqual(["1"]);
    expect(run.settled()).toBe("pending");
    expect(run.took()).toBe("pending");
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.settled()).toBe("rejected");
    expect(run.took()).toBe("resolved");
    run.close.abort();
    await Promise.all(run.guards);
  });
});

const viewers: BrowserViewer[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const viewer of viewers.splice(0)) await viewer.close();
});

/** Opens a bridge whose tunnel is `cat`, its page, and its WebSocket; `report` posts a change of control and resolves to the answer's status. */
async function bridge(options: { readonly onControl?: (who: ViewerControl) => void | PromiseLike<void>; readonly onPersonInput?: (press?: "click" | "key") => void | PromiseLike<void>; readonly written?: Buffer[] }) {
  const { written, ...viewerOptions } = options;
  const spawnTunnel = () => {
    const child = spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] });
    // Records every chunk the bridge writes to the tunnel.
    if (written !== undefined) {
      const write = child.stdin.write.bind(child.stdin) as (chunk: Buffer) => boolean;
      child.stdin.write = ((chunk: Buffer) => { written.push(Buffer.from(chunk)); return write(chunk); }) as typeof child.stdin.write;
    }
    return child;
  };
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel, ...viewerOptions });
  viewers.push(viewer);
  const body = (await get(viewer.url)).body;
  const secret = /<meta name="omega-control" content="([^"]+)">/u.exec(body)?.[1];
  const css = (await get(`http://127.0.0.1:${viewer.port}/viewer.css`)).body;
  const { status, socket, rest } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${readPage(body).session}` });
  sockets.push(socket);
  const watched = watch(socket, rest);
  expect(status).toBe(101);
  const report = (who: ViewerControl) => new Promise<number>((resolve, reject) => {
    const outgoing = request({
      host: "127.0.0.1", port: viewer.port, method: "POST", path: "/control", agent: false,
      headers: { host: `127.0.0.1:${viewer.port}`, origin: `http://127.0.0.1:${viewer.port}`, "x-omega-control": secret!, "content-length": String(who.length) }
    }, (incoming) => { incoming.resume(); incoming.on("end", () => resolve(incoming.statusCode ?? 0)); });
    outgoing.on("error", reject);
    outgoing.end(who);
  });
  const send = async (bytes: Buffer) => { socket.write(maskedBinary(bytes)); await new Promise((resolve) => setTimeout(resolve, 50)); };
  /** The bytes the tunnel (`cat`) echoed back to the page so far: what reached the desktop, in order. */
  const echoed = () => Buffer.concat(watched.frames().filter((entry) => entry.opcode === 0x2).map((entry) => entry.payload));
  return { viewer, css, report, send, socket, echoed };
}

describe("the bridge tells onPersonInput at the person's first press after each Take over", () => {
  it("tells it once per Take over, for a key press or any pointer event but no key release, and nothing while the agent is in control", async () => {
    let presses = 0;
    const { report, send } = await bridge({ onControl: () => undefined, onPersonInput: () => { presses += 1; } });
    await send(HANDSHAKE);
    await send(Buffer.concat([setPixelFormat(), setEncodings(4), updateRequest()]));
    // View-only: noVNC sends nothing, but a press relayed while the agent is in control is not the person's.
    await send(key(true));
    expect(presses).toBe(0);
    expect(await report("you")).toBe(204);
    await send(key(false));
    expect(presses).toBe(0);
    await send(pointer(1, 100, 100));
    expect(presses).toBe(1);
    await send(key(true));
    expect(presses).toBe(1);
    expect(await report("agent")).toBe(204);
    expect(await report("you")).toBe(204);
    await send(key(true));
    expect(presses).toBe(2);
  });

  it("tells it whether that press is a click, which names a window, or a key or a wheel step, which does not", async () => {
    const told: string[] = [];
    const { report, send } = await bridge({ onControl: () => undefined, onPersonInput: (press) => { told.push(String(press)); } });
    await send(HANDSHAKE);
    for (const press of [pointer(1), pointer(4), key(true), pointer(8)]) {
      expect(await report("you")).toBe(204);
      await send(pointer(0));
      await send(press);
      await send(key(true));
      expect(await report("agent")).toBe(204);
    }
    expect(told).toEqual(["click", "click", "key", "key"]);
    // Taken over with the keyboard, the mouse at rest on the picture: no move comes first, and the desktop's pointer is where the agent
    // left it. The point is the one of the last Take over, which says nothing now.
    expect(await report("you")).toBe(204);
    await send(pointer(1));
    expect(told.slice(4)).toEqual(["key"]);
  });

  it("answers a Take over whose focus restore outlasts the bridge's 3 s with 503, and goes back to the agent", async () => {
    const control = new PersonControl();
    const calls: ViewerControl[] = [];
    const { report } = await bridge({ onControl: (who) => { calls.push(who); return control.onControl(who); } });
    let finish: () => void = () => undefined;
    const began = Date.now();
    const io = {
      // The app's window takes the keyboard 1 s into the start; the restore that gives it back hangs.
      active: async () => (Date.now() - began >= 1_000 ? "9" : "1"),
      start: async () => undefined,
      restore: () => new Promise<void>((resolve) => { finish = resolve; }),
      windows: async () => new Set(["1"])
    };
    const close = new AbortController();
    const action = control.run(undefined, (signal) => startKeepingFocus(io, signal, { stop: close.signal, track: () => undefined }));
    action.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await report("you")).toBe(503);
    expect(calls).toEqual(["you", "agent"]);
    expect(control.personInControl).toBe(false);
    finish();
    close.abort();
    await action.catch(() => undefined);
  }, 15_000);
});

describe("the bridge holds the person's first input while the promise onPersonInput returned is pending", () => {
  it("delivers no key to the desktop before the guard re-checks focus: the first input and every chunk after it wait, in order", async () => {
    let settle: () => void = () => undefined;
    let told = 0;
    const { report, send, echoed } = await bridge({ onControl: () => undefined, onPersonInput: () => { told += 1; return new Promise<void>((resolve) => { settle = resolve; }); } });
    await send(HANDSHAKE);
    expect(await report("you")).toBe(204);
    await send(key(true, 0x61));
    await send(key(false, 0x61));
    await send(key(true, 0x62));
    expect(told).toBe(1);
    expect(echoed()).toEqual(HANDSHAKE);
    settle();
    await delay(100);
    expect(echoed()).toEqual(Buffer.concat([HANDSHAKE, key(true, 0x61), key(false, 0x61), key(true, 0x62)]));
    await send(key(true, 0x63));
    expect(echoed()).toEqual(Buffer.concat([HANDSHAKE, key(true, 0x61), key(false, 0x61), key(true, 0x62), key(true, 0x63)]));
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("the guard failed"))],
    ["throws", () => { throw new Error("the guard failed"); }]
  ] as const)("forwards the input at once when onPersonInput %s", async (_name, onPersonInput) => {
    const { report, send, echoed } = await bridge({ onControl: () => undefined, onPersonInput });
    await send(HANDSHAKE);
    expect(await report("you")).toBe(204);
    await send(key(true));
    expect(echoed()).toEqual(Buffer.concat([HANDSHAKE, key(true)]));
  });

  it("forwards the held input after a bounded hold when the promise stays pending", async () => {
    const { report, send, echoed } = await bridge({ onControl: () => undefined, onPersonInput: () => new Promise<void>(() => undefined) });
    await send(HANDSHAKE);
    expect(await report("you")).toBe(204);
    await send(key(true));
    expect(echoed()).toEqual(HANDSHAKE);
    await delay(1_200);
    expect(echoed()).toEqual(Buffer.concat([HANDSHAKE, key(true)]));
  });

  it("forwards the held input before it tells onControl of a Hand back, so the agent acts after the person's keys reach the desktop", async () => {
    const written: Buffer[] = [];
    let atHandBack: Buffer | undefined;
    const onControl = (who: ViewerControl) => { if (who === "agent") atHandBack = Buffer.concat(written); };
    const { report, send } = await bridge({ onControl, onPersonInput: () => new Promise<void>(() => undefined), written });
    await send(HANDSHAKE);
    expect(await report("you")).toBe(204);
    await send(key(true, 0xffe3));
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
    expect(await report("agent")).toBe(204);
    expect(atHandBack).toEqual(Buffer.concat([HANDSHAKE, key(true, 0xffe3)]));
  });

  it("writes nothing to the tunnel after the page's WebSocket closed while the input was held", async () => {
    let settle: () => void = () => undefined;
    const written: Buffer[] = [];
    const { report, send, socket } = await bridge({ onControl: () => undefined, onPersonInput: () => new Promise<void>((resolve) => { settle = resolve; }), written });
    await send(HANDSHAKE);
    expect(await report("you")).toBe(204);
    await send(key(true));
    socket.destroy();
    await delay(100);
    settle();
    await delay(1_200);
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
  });
});

describe("the paused note on a bridge with no onControl", () => {
  it("is hidden by the stylesheet with no handler, and the stylesheet is the page's own with one", async () => {
    const without = await bridge({});
    const withHandler = await bridge({ onControl: () => undefined });
    expect(without.css).toBe(`${withHandler.css}#control-note{display:none!important}\n`);
    expect(withHandler.css).not.toContain("display:none!important");
  });
});
