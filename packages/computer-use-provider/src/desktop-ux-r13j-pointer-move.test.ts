import { spawn } from "node:child_process";
import { request } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { RfbClientInput } from "./rfb-client-input.js";
import { openBrowserViewer, type BrowserViewer, type ViewerControl } from "./viewer-bridge.js";
import { get, maskedBinary, readPage, webSocket } from "./viewer.test-support.js";

/**
 * The shipped Docker desktop's window manager gives the keyboard to the window under the pointer (sloppy focus), so after Take over a person
 * picks a window by moving the pointer into it, with no press. The reader counts every PointerEvent the client sends as the person's input,
 * no button held and a wheel step included; the focus guard an app start leaves ends at the person's first key or button press, not at a
 * pointer move alone, so the bridge tells `onPersonInput` at the first press after each Take over and not at a move
 * (desktop-guard-pointer-move.test.ts).
 */
const HANDSHAKE = Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([2]), Buffer.alloc(16, 7), Buffer.from([1])]);
const key = (down: boolean, keysym = 0x61) => { const bytes = Buffer.alloc(8); bytes[0] = 4; bytes[1] = down ? 1 : 0; bytes.writeUInt32BE(keysym, 4); return bytes; };
const pointer = (mask: number, x = 10, y = 20) => { const bytes = Buffer.alloc(6); bytes[0] = 5; bytes[1] = mask; bytes.writeUInt16BE(x, 2); bytes.writeUInt16BE(y, 4); return bytes; };
const setPixelFormat = () => { const bytes = Buffer.alloc(20); bytes[0] = 0; return bytes; };
const setEncodings = (count: number) => { const bytes = Buffer.alloc(4 + 4 * count); bytes[0] = 2; bytes.writeUInt16BE(count, 2); return bytes; };
const updateRequest = () => { const bytes = Buffer.alloc(10); bytes[0] = 3; return bytes; };

describe("RfbClientInput counts a pointer move as the person's input", () => {
  it("counts a PointerEvent with no button held, one per message, and a wheel step", () => {
    const input = new RfbClientInput();
    expect(input.read(Buffer.concat([HANDSHAKE, setPixelFormat(), setEncodings(9), updateRequest()]))).toBe(0);
    expect(input.read(pointer(0))).toBe(1);
    expect(input.read(Buffer.concat([pointer(0, 300, 200), pointer(0, 301, 200)]))).toBe(2);
    expect(input.read(pointer(8))).toBe(1);
    expect(input.read(pointer(16))).toBe(1);
    expect(input.read(key(false))).toBe(0);
    expect(input.lost).toBe(false);
  });

  it("counts a move split across reads once it has all arrived", () => {
    const input = new RfbClientInput();
    input.read(HANDSHAKE);
    const move = pointer(0, 640, 400);
    expect(input.read(move.subarray(0, 3))).toBe(0);
    expect(input.read(move.subarray(3))).toBe(1);
  });
});

const viewers: BrowserViewer[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const viewer of viewers.splice(0)) await viewer.close();
});

/** Opens a bridge whose tunnel is `cat`, its page, and its WebSocket; `report` posts a change of control and resolves to the answer's status. */
async function bridge(options: { readonly onControl?: (who: ViewerControl) => void | PromiseLike<void>; readonly onPersonInput?: () => void }) {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }), ...options });
  viewers.push(viewer);
  const body = (await get(viewer.url)).body;
  const secret = /<meta name="omega-control" content="([^"]+)">/u.exec(body)?.[1];
  const { status, socket } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${readPage(body).session}` });
  sockets.push(socket);
  socket.on("error", () => undefined);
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
  return { report, send };
}

describe("the bridge tells onPersonInput at the person's first press after each Take over, not at a pointer move", () => {
  it("does not tell it at a move with no button held; tells it at a button press, once per Take over, and not while the agent is in control", async () => {
    let inputs = 0;
    const { report, send } = await bridge({ onControl: () => undefined, onPersonInput: () => { inputs += 1; } });
    await send(Buffer.concat([HANDSHAKE, setPixelFormat(), setEncodings(4), updateRequest()]));
    await send(pointer(0, 50, 50));
    expect(inputs).toBe(0);
    expect(await report("you")).toBe(204);
    await send(key(false));
    expect(inputs).toBe(0);
    await send(pointer(0, 100, 100));
    expect(inputs).toBe(0);
    await send(pointer(1, 120, 100));
    expect(inputs).toBe(1);
    await send(pointer(0, 120, 100));
    expect(inputs).toBe(1);
    expect(await report("agent")).toBe(204);
    expect(await report("you")).toBe(204);
    await send(pointer(0, 140, 100));
    expect(inputs).toBe(1);
    await send(pointer(1, 140, 100));
    expect(inputs).toBe(2);
  });
});
