// The WebRTC transport in a REAL browser: two Chromium pages, each with a real `RTCPeerConnection`,
// connect over loopback ICE and carry Omega frames on a real SCTP data channel. Nothing is faked:
// the peer, the data channel and the ICE candidates are Chromium's own. Only the signaling relay
// (which every app supplies) is this test's: it passes SDP and candidates between the two pages.
//
// Opt-in: it runs only with OMEGA_TEST_WEBRTC_CHROMIUM=1, so `pnpm test` (and CI, which installs
// Playwright's Chromium for other packages) skips it. It has been run on macOS, not on Linux. It
// also skips when Playwright's Chromium or the core dist is missing. To run it:
//   pnpm --filter @omega/core build
//   OMEGA_TEST_WEBRTC_CHROMIUM=1 pnpm --filter @omega/realtime-web-provider exec vitest run src/webrtc-chromium.live.test.ts
//
// The pages load `@omega/core`'s built `realtime-webrtc-transport.js` (and the two modules it
// imports) as plain ES modules from a local HTTP server, so the code under test is the shipped dist.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The workspace link to @omega/core, resolved to its real directory, then its dist.
const CORE_DIST = join(realpathSync(join(dirname(fileURLToPath(import.meta.url)), "../node_modules/@omega/core")), "dist");

const OPTED_IN = process.env.OMEGA_TEST_WEBRTC_CHROMIUM === "1";

const BROWSER_AVAILABLE = ((): boolean => {
  if (!OPTED_IN) return false;
  try {
    const executable = chromium.executablePath();
    return existsSync(executable) && existsSync(join(CORE_DIST, "realtime-webrtc-transport.js"));
  } catch {
    return false;
  }
})();
if (!OPTED_IN) {
  // eslint-disable-next-line no-console
  console.warn("[realtime-web-provider] SKIPPING WebRTC Chromium live test: set OMEGA_TEST_WEBRTC_CHROMIUM=1 to run it.");
} else if (!BROWSER_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn("[realtime-web-provider] SKIPPING WebRTC Chromium live test: Playwright chromium or core dist missing.");
}

// Each page builds one end: a real RTCPeerConnection, the Omega transport around it, and a
// signaling relay whose outgoing half calls back into Node (window.relay) and whose incoming
// half is window.deliver. Remote ICE candidates are queued until the remote description is set,
// as any WebRTC app must do.
const PAGE_SCRIPT = `
import { createWebRtcRealtimeTransport } from "/core/realtime-webrtc-transport.js";

window.startEnd = async (role) => {
  const pc = new RTCPeerConnection({ iceServers: [] });
  let resolveRemote;
  const remote = new Promise((resolve) => { resolveRemote = resolve; });
  const pending = [];
  let remoteSet = false;
  window.deliver = async (message) => {
    if (message.kind === "description") {
      resolveRemote(message.description);
      // The transport applies the description; wait for it, then flush queued candidates.
      const wait = () => pc.remoteDescription ? Promise.resolve() : new Promise((r) => setTimeout(() => r(wait()), 5));
      await wait();
      remoteSet = true;
      for (const candidate of pending.splice(0)) await pc.addIceCandidate(candidate);
    } else if (remoteSet) {
      await pc.addIceCandidate(message.candidate);
    } else {
      pending.push(message.candidate);
    }
  };
  const signaling = {
    sendLocalDescription: (description) => window.relay({ kind: "description", description: { type: description.type, sdp: description.sdp } }),
    waitForRemoteDescription: () => remote,
    sendIceCandidate: (candidate) => window.relay({ kind: "candidate", candidate: candidate.toJSON ? candidate.toJSON() : candidate })
  };
  const transport = createWebRtcRealtimeTransport({ peer: pc, signaling, role, channelLabel: "omega-media", openTimeoutMs: 10000 });
  window.transport = transport;
  window.pc = pc;
  window.heard = [];
  transport.onReceive((frame) => {
    const text = frame.mimeType === "text/plain" ? new TextDecoder().decode(frame.data) : null;
    window.heard.push({ mimeType: frame.mimeType, bytes: frame.data.byteLength, sequence: frame.sequence ?? null, text });
    if (role === "answerer" && text !== null) {
      const answer = text.includes("88") ? "Order 88 ships tomorrow." : "Which order?";
      transport.send({ data: new TextEncoder().encode(answer), mimeType: "text/plain", sequence: frame.sequence, final: true });
    }
  });
  const session = await transport.negotiate({ codecs: ["opus"] });
  return { kind: session.kind, remoteSdpType: String(session.answer.remoteSdpType) };
};
`;

function serve(): Promise<Server> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><html><body><script type="module" src="/end.js"></script></body></html>`);
      return;
    }
    if (url.pathname === "/end.js") {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end(PAGE_SCRIPT);
      return;
    }
    if (url.pathname.startsWith("/core/")) {
      const file = normalize(join(CORE_DIST, url.pathname.slice("/core/".length)));
      if (file.startsWith(CORE_DIST) && file.endsWith(".js") && existsSync(file)) {
        response.writeHead(200, { "content-type": "text/javascript" });
        response.end(readFileSync(file));
        return;
      }
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

describe.skipIf(!BROWSER_AVAILABLE)("WebRTC transport in real Chromium (two pages, loopback ICE)", () => {
  let server: Server;
  let browser: Browser;
  let caller: Page;
  let agent: Page;

  beforeAll(async () => {
    server = await serve();
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Default Chromium settings: no flags, no STUN or TURN server; the pages connect over host candidates.
    browser = await chromium.launch({ headless: true });
    caller = await browser.newPage();
    agent = await browser.newPage();
    // The signaling relay: whatever one page sends is delivered to the other.
    await caller.exposeFunction("relay", (message: unknown) => agent.evaluate((m) => (window as any).deliver(m), message));
    await agent.exposeFunction("relay", (message: unknown) => caller.evaluate((m) => (window as any).deliver(m), message));
    for (const page of [caller, agent]) {
      await page.goto(origin);
      await page.waitForFunction(() => typeof (window as any).startEnd === "function");
    }
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await new Promise((resolve) => server?.close(resolve));
  });

  it("negotiates, connects and carries frames both ways on a real data channel", async () => {
    const [callerSession, agentSession] = await Promise.all([
      caller.evaluate(() => (window as any).startEnd("offerer")),
      agent.evaluate(() => (window as any).startEnd("answerer"))
    ]);
    expect(callerSession).toEqual({ kind: "webrtc", remoteSdpType: "answer" });
    expect(agentSession).toEqual({ kind: "webrtc", remoteSdpType: "offer" });

    await caller.evaluate(() => {
      const t = (window as any).transport;
      t.send({ data: new Uint8Array(320), mimeType: "audio/pcm", sequence: 1 });
      t.send({ data: new TextEncoder().encode("Where is order 88?"), mimeType: "text/plain", sequence: 2, final: true });
    });
    await caller.waitForFunction(() => (window as any).heard.length >= 1, undefined, { timeout: 10_000 });

    const agentHeard = await agent.evaluate(() => (window as any).heard);
    const callerHeard = await caller.evaluate(() => (window as any).heard);
    const state = await caller.evaluate(() => ({
      connection: (window as any).pc.connectionState,
      sctp: (window as any).pc.sctp?.state ?? null,
      stats: (window as any).transport.stats()
    }));
    // getStats() reports candidate pairs a beat after connectionState flips to "connected" (seen as
    // "expected 0 > 0" on a loaded host), so wait for the first succeeded pair instead of sampling once.
    const succeededPairs = () =>
      (window as any).pc.getStats().then((report: any) => {
        const out: string[] = [];
        report.forEach((entry: any) => {
          if (entry.type === "candidate-pair" && entry.state === "succeeded") out.push(entry.state);
        });
        return out;
      });
    await caller.waitForFunction(async () => (await (window as any).pc.getStats().then((r: any) => {
      let n = 0;
      r.forEach((e: any) => { if (e.type === "candidate-pair" && e.state === "succeeded") n += 1; });
      return n;
    })) > 0, undefined, { timeout: 10_000, polling: 100 });
    const pairs = await caller.evaluate(succeededPairs);

    // eslint-disable-next-line no-console
    console.log(
      [
        `caller negotiated: ${callerSession.kind}, remote ${callerSession.remoteSdpType}`,
        `agent negotiated: ${agentSession.kind}, remote ${agentSession.remoteSdpType}`,
        `peer connection: ${state.connection}, sctp ${state.sctp}, succeeded ICE pairs ${pairs.length}`,
        ...agentHeard.map((f: any) => `agent heard: ${f.mimeType} ${f.bytes} bytes, sequence ${f.sequence}`),
        ...callerHeard.map((f: any) => `caller heard: ${f.text}`),
        `caller stats: ${state.stats.kind}, sent ${state.stats.framesSent}, received ${state.stats.framesReceived}`
      ].join("\n")
    );

    expect(state.connection).toBe("connected");
    expect(state.sctp).toBe("connected");
    expect(pairs.length).toBeGreaterThan(0);
    expect(agentHeard).toEqual([
      { mimeType: "audio/pcm", bytes: 320, sequence: 1, text: null },
      { mimeType: "text/plain", bytes: 18, sequence: 2, text: "Where is order 88?" }
    ]);
    expect(callerHeard).toEqual([{ mimeType: "text/plain", bytes: 24, sequence: 2, text: "Order 88 ships tomorrow." }]);
    expect(state.stats.framesSent).toBe(2);
    expect(state.stats.framesReceived).toBe(1);
  }, 60_000);

  it("closing one end reaches the other end's peer connection", async () => {
    await caller.evaluate(() => (window as any).transport.close());
    await agent.waitForFunction(
      () => ["closed", "disconnected", "failed"].includes((window as any).pc.connectionState) ||
        (window as any).pc.sctp?.state === "closed",
      undefined,
      { timeout: 30_000 }
    );
    const afterClose = await caller.evaluate(() => {
      try {
        (window as any).transport.send({ data: new Uint8Array(1) });
        return "sent";
      } catch (error) {
        return String((error as Error).message);
      }
    });
    expect(afterClose).not.toBe("sent");
  }, 60_000);
});
