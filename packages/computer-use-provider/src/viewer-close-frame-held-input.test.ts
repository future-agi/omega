import { spawn } from "node:child_process";
import { request } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer, type ViewerControl } from "./viewer-bridge.js";
import { clientFrame, delay, get, maskedBinary, readPage, watch, webSocket } from "./viewer.test-support.js";

/**
 * The bridge holds the person's first press after a Take over for the promise `onPersonInput` returned. A WebSocket close frame that the page
 * sends while the press is held, with its TCP connection still open, closes the connection as a close frame received at any other time does,
 * and drops the held press and every frame queued behind it: none of them reaches the tunnel, so a closing viewer types nothing.
 *
 * Stubbed: the tunnel is `cat`, and `onPersonInput` returns a promise the test settles.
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
  const { status, socket, rest } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${readPage(body).session}` });
  sockets.push(socket);
  expect(status).toBe(101);
  const client = watch(socket, rest);
  const report = (who: ViewerControl) => new Promise<number>((resolve, reject) => {
    const outgoing = request({
      host: "127.0.0.1", port: viewer.port, method: "POST", path: "/control", agent: false,
      headers: { host: `127.0.0.1:${viewer.port}`, origin: `http://127.0.0.1:${viewer.port}`, "x-omega-control": secret!, "content-length": String(who.length) }
    }, (incoming) => { incoming.resume(); incoming.on("end", () => resolve(incoming.statusCode ?? 0)); });
    outgoing.on("error", reject);
    outgoing.end(who);
  });
  const send = async (bytes: Buffer) => { socket.write(bytes); await delay(50); };
  return { report, send, written, client };
}

describe("a WebSocket close frame that arrives while the person's first press is held", () => {
  it("closes the connection with the page's code and drops the held press and the frames queued before and after the close frame", async () => {
    const calls: ViewerControl[] = [];
    let settle: () => void = () => undefined;
    const { report, send, written, client } = await bridge({
      onControl: (who) => { calls.push(who); },
      onPersonInput: () => new Promise<void>((resolve) => { settle = resolve; })
    });
    await send(maskedBinary(HANDSHAKE));
    expect(await report("you")).toBe(204);
    await send(maskedBinary(key(true, 0x61)));
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
    // The release queued behind the held press, the page's close frame (1000), and a press the page sent after its close frame; the page's
    // TCP connection stays open.
    await send(Buffer.concat([maskedBinary(key(false, 0x61)), clientFrame(0x88, Buffer.from([0x03, 0xe8])), maskedBinary(key(true, 0x62))]));
    await delay(250);
    expect(client.closeCode()).toBe(1000);
    expect(await client.closedWithin(1_000)).toBe(true);
    expect(calls).toEqual(["you", "agent"]);
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
    // The focus check settling after the close forwards nothing either.
    settle();
    await delay(1_200);
    expect(calls).toEqual(["you", "agent"]);
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
  });

  it("closes with the page's code when the close frame arrives alone while the press is held, and forwards nothing at the hold's end", async () => {
    const calls: ViewerControl[] = [];
    const { report, send, written, client } = await bridge({
      onControl: (who) => { calls.push(who); },
      onPersonInput: () => new Promise<void>(() => undefined)
    });
    await send(maskedBinary(HANDSHAKE));
    expect(await report("you")).toBe(204);
    await send(maskedBinary(key(true, 0x61)));
    await send(clientFrame(0x88, Buffer.from([0x0f, 0xa0])));
    await delay(250);
    expect(client.closeCode()).toBe(4000);
    expect(calls).toEqual(["you", "agent"]);
    await delay(1_200);
    expect(calls).toEqual(["you", "agent"]);
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
  });
  it("drops the press when the close frame comes in the same chunk as the press it holds, and closes with the page's code", async () => {
    const calls: ViewerControl[] = [];
    const { report, send, written, client } = await bridge({
      onControl: (who) => { calls.push(who); },
      onPersonInput: () => new Promise<void>(() => undefined)
    });
    await send(maskedBinary(HANDSHAKE));
    expect(await report("you")).toBe(204);
    // The press and the page's close frame (1000) in one write: the page sends nothing after its close frame.
    await send(Buffer.concat([maskedBinary(key(true, 0x61)), clientFrame(0x88, Buffer.from([0x03, 0xe8]))]));
    await delay(250);
    expect(client.closeCode()).toBe(1000);
    expect(calls).toEqual(["you", "agent"]);
    await delay(1_200);
    expect(Buffer.concat(written)).toEqual(HANDSHAKE);
  });
});
