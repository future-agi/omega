import { spawn } from "node:child_process";
import { request } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { RfbClientInput } from "./rfb-client-input.js";
import { openBrowserViewer, type BrowserViewer, type ViewerControl } from "./viewer-bridge.js";
import { delay, get, maskedBinary, readPage, watch, webSocket } from "./viewer.test-support.js";
import { checkFocusAtPersonInput, PersonControl, personPressSignal } from "./xdotool-input.js";

/**
 * The focus guard an app start leaves after Take over ends at the person's first key or pointer-button press as the viewer relays it, not at
 * a pointer move alone (a PointerEvent with no button held). A move goes to the desktop at once and is not held; the first press is the input
 * the bridge holds (for at most 1 s) while the guard looks once more, and the guard ends after that look.
 */

const HANDSHAKE = Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([2]), Buffer.alloc(16, 7), Buffer.from([1])]);
const key = (down: boolean, keysym = 0x61) => { const bytes = Buffer.alloc(8); bytes[0] = 4; bytes[1] = down ? 1 : 0; bytes.writeUInt32BE(keysym, 4); return bytes; };
const pointer = (mask: number, x = 10, y = 20) => { const bytes = Buffer.alloc(6); bytes[0] = 5; bytes[1] = mask; bytes.writeUInt16BE(x, 2); bytes.writeUInt16BE(y, 4); return bytes; };
/** noVNC's extended PointerEvent: the low mask bits with the marker bit 128 set, x, y, then the higher button bits. */
const extendedPointer = (low: number, high: number) => { const bytes = Buffer.alloc(7); bytes[0] = 5; bytes[1] = (low & 0x7f) | 0x80; bytes.writeUInt16BE(300, 2); bytes.writeUInt16BE(200, 4); bytes[6] = high; return bytes; };
const setEncodings = (encodings: readonly number[]) => {
  const bytes = Buffer.alloc(4 + 4 * encodings.length); bytes[0] = 2; bytes.writeUInt16BE(encodings.length, 2);
  encodings.forEach((encoding, index) => bytes.writeInt32BE(encoding, 4 + 4 * index));
  return bytes;
};

describe("RfbClientInput tells a press from a pointer move", () => {
  it("counts a key pressed, a button held and a wheel step as presses, and a move with no button held as input only", () => {
    const input = new RfbClientInput();
    input.read(Buffer.concat([HANDSHAKE, setEncodings([0, -316])]));
    const before = input.presses;
    expect(input.read(Buffer.concat([pointer(0), pointer(0, 300, 200), key(false)]))).toBe(2);
    expect(input.presses).toBe(before);
    expect(input.read(extendedPointer(0, 0))).toBe(1);
    expect(input.presses).toBe(before);
    expect(input.read(pointer(1))).toBe(1);
    expect(input.presses).toBe(before + 1);
    expect(input.read(Buffer.concat([pointer(0), pointer(0x08), pointer(0), extendedPointer(0, 1), key(true)]))).toBe(5);
    expect(input.presses).toBe(before + 4);
    expect(input.lost).toBe(false);
  });

  it("counts a chunk past the end of the reading as a press", () => {
    const input = new RfbClientInput();
    expect(input.read(Buffer.concat([HANDSHAKE, Buffer.from([99, 0, 0, 0])]))).toBe(1);
    expect(input.presses).toBe(1);
    expect(input.read(pointer(0))).toBe(1);
    expect(input.presses).toBe(2);
  });
});

const viewers: BrowserViewer[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const viewer of viewers.splice(0)) await viewer.close();
});

/**
 * Opens a bridge whose tunnel is `cat` and whose control is a {@link PersonControl}, with an action running under it so that Take over has a
 * reason; `takeOver` reports `you` and resolves to the guard's press signal for that Take over.
 */
async function desktop() {
  const control = new PersonControl();
  const viewer = await openBrowserViewer({
    password: "Abcd2345",
    spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }),
    onControl: (who) => control.onControl(who),
    onPersonInput: () => control.onPersonInput()
  });
  viewers.push(viewer);
  const body = (await get(viewer.url)).body;
  const secret = /<meta name="omega-control" content="([^"]+)">/u.exec(body)?.[1];
  const { status, socket, rest } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${readPage(body).session}` });
  sockets.push(socket);
  socket.on("error", () => undefined);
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
  const takeOver = async () => {
    let reason: unknown;
    const running = control.run(undefined, (signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => { reason = signal.reason; reject(signal.reason); }, { once: true });
    }));
    running.catch(() => undefined);
    expect(await report("you")).toBe(204);
    const pressed = personPressSignal(reason);
    expect(pressed?.aborted).toBe(false);
    return { reason, pressed: pressed! };
  };
  const send = async (bytes: Buffer) => { socket.write(maskedBinary(bytes)); await delay(50); };
  /** The bytes the tunnel (`cat`) echoed back to the page so far: what reached the desktop, in order. */
  const echoed = () => Buffer.concat(watched.frames().filter((entry) => entry.opcode === 0x2).map((entry) => entry.payload));
  return { control, report, takeOver, send, echoed };
}

describe("the focus guard after Take over and the person's pointer moves", () => {
  it("keeps running through pointer moves with no button held, and ends at the first key press", async () => {
    const { takeOver, send } = await desktop();
    await send(HANDSHAKE);
    const { pressed } = await takeOver();
    await send(pointer(0, 100, 100));
    await send(Buffer.concat([pointer(0, 120, 100), pointer(0, 140, 110)]));
    await send(key(false));
    expect(pressed.aborted).toBe(false);
    await send(key(true));
    expect(pressed.aborted).toBe(true);
  });

  it("keeps running through pointer moves, and ends at the first button press", async () => {
    const { takeOver, send } = await desktop();
    await send(HANDSHAKE);
    const { pressed } = await takeOver();
    await send(pointer(0, 100, 100));
    expect(pressed.aborted).toBe(false);
    await send(pointer(1, 100, 100));
    expect(pressed.aborted).toBe(true);
  });

  it("forwards a move at once while the guard runs, and holds the first key press for the guard's last look", async () => {
    const { takeOver, send, echoed } = await desktop();
    await send(HANDSHAKE);
    const { reason, pressed } = await takeOver();
    let looks = 0;
    let look: () => void = () => undefined;
    checkFocusAtPersonInput(reason, () => { looks += 1; return new Promise<void>((resolve) => { look = resolve; }); });
    await send(pointer(0, 100, 100));
    expect(echoed()).toEqual(Buffer.concat([HANDSHAKE, pointer(0, 100, 100)]));
    expect(looks).toBe(0);
    await send(key(true, 0x62));
    await send(pointer(0, 110, 100));
    expect(looks).toBe(1);
    expect(pressed.aborted).toBe(false);
    expect(echoed()).toEqual(Buffer.concat([HANDSHAKE, pointer(0, 100, 100)]));
    look();
    await delay(100);
    expect(pressed.aborted).toBe(true);
    expect(echoed()).toEqual(Buffer.concat([HANDSHAKE, pointer(0, 100, 100), key(true, 0x62), pointer(0, 110, 100)]));
  });

  it("starts over at each Take over: a move after a new Take over does not end its guard", async () => {
    const { report, takeOver, send } = await desktop();
    await send(HANDSHAKE);
    const first = await takeOver();
    await send(key(true));
    expect(first.pressed.aborted).toBe(true);
    expect(await report("agent")).toBe(204);
    const second = await takeOver();
    await send(pointer(0, 50, 50));
    expect(second.pressed.aborted).toBe(false);
    await send(pointer(4, 50, 50));
    expect(second.pressed.aborted).toBe(true);
  });
});
