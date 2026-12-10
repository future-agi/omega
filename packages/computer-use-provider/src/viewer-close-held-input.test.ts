import { spawn } from "node:child_process";
import { request } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer, type ViewerControl } from "./viewer-bridge.js";
import { delay, get, maskedBinary, readPage, webSocket } from "./viewer.test-support.js";

/**
 * The bridge holds the person's first input after a Take over for the promise `onPersonInput` returned. A viewer closed while that input is
 * held drops it: the held bytes are not written to the tunnel, and a Hand back the close reports does not release them. A page that ends its
 * connection while the input is held drops it the same way.
 */

const HANDSHAKE = Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([2]), Buffer.alloc(16, 7), Buffer.from([1])]);
const key = (down: boolean, keysym = 0x61) => { const bytes = Buffer.alloc(8); bytes[0] = 4; bytes[1] = down ? 1 : 0; bytes.writeUInt32BE(keysym, 4); return bytes; };

const viewers: BrowserViewer[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const viewer of viewers.splice(0)) await viewer.close();
});

/** Opens a bridge whose tunnel is `cat` and records every chunk the bridge writes to it, its page, and its WebSocket. */
async function bridge(options: { readonly onControl: (who: ViewerControl) => void | PromiseLike<void>; readonly onPersonInput: () => void | PromiseLike<void> }) {
  const written: Buffer[] = [];
  const spawnTunnel = () => {
    const child = spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] });
    const write = child.stdin.write.bind(child.stdin) as (chunk: Buffer) => boolean;
    child.stdin.write = ((chunk: Buffer) => { written.push(Buffer.from(chunk)); return write(chunk); }) as typeof child.stdin.write;
    return child;
  };
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel, ...options });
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
  const send = async (bytes: Buffer) => { socket.write(maskedBinary(bytes)); await delay(50); };
  return { viewer, report, send, written, socket };
}

describe("a viewer closed while the person's first input is held", () => {
  it("delivers no key to the tunnel: the held input is dropped, and the Hand back the close reports does not forward it", async () => {
    const calls: ViewerControl[] = [];
    let atHandBack: Buffer | undefined;
    let settle: () => void = () => undefined;
    const { viewer, report, send, written } = await bridge({
      onControl: (who) => { calls.push(who); if (who === "agent") atHandBack = Buffer.concat(written); },
      onPersonInput: () => new Promise<void>((resolve) => { settle = resolve; })
    });
    await send(HANDSHAKE);
    expect(await report("you")).toBe(204);
    await send(key(true, 0x61));
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
    await viewer.close();
    settle();
    await delay(1_200);
    expect(calls).toEqual(["you", "agent"]);
    expect(atHandBack).toEqual(HANDSHAKE);
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
  });

  it("delivers no key to the tunnel when the page ends its connection while the input is held, and hands back at once", async () => {
    const calls: ViewerControl[] = [];
    let atHandBack: Buffer | undefined;
    const { report, send, written, socket } = await bridge({
      onControl: (who) => { calls.push(who); if (who === "agent") atHandBack = Buffer.concat(written); },
      onPersonInput: () => new Promise<void>(() => undefined)
    });
    await send(HANDSHAKE);
    expect(await report("you")).toBe(204);
    await send(key(true, 0x61));
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
    // A clean close from the page: its close frame, then its end of the TCP connection.
    const closeFrame = maskedBinary(Buffer.from([0x03, 0xe8]));
    closeFrame[0] = 0x88;
    socket.write(closeFrame);
    socket.end();
    await delay(300);
    expect(calls).toEqual(["you", "agent"]);
    expect(atHandBack).toEqual(HANDSHAKE);
    await delay(1_200);
    expect(calls).toEqual(["you", "agent"]);
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
  });
});
