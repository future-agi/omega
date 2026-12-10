// Starts a Chromium that listens for the Chrome DevTools Protocol on a loopback port, for the attach
// example, and stops it. Tests use it; the page's example only receives the endpoint. The Chromium runs
// behind a loopback forwarding proxy for every host, as allowedOrigins on an attached browser requires;
// the proxy relays only to loopback hosts, so nothing leaves the machine.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveChromiumExecutablePath } from "@omega/browser-tools-provider";

export interface CdpBrowser {
  readonly endpoint: string;
  /** True while the browser still answers on its DevTools endpoint. */
  alive(): Promise<boolean>;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function loopback(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return bare === "localhost" || bare === "::1" || /^127\.\d+\.\d+\.\d+$/.test(bare);
}

/** A forwarding proxy that relays requests and CONNECT tunnels to loopback hosts only (403 for any other). */
async function startLoopbackProxy(): Promise<{ readonly url: string; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((request, response) => {
    let target: URL;
    try {
      target = new URL(request.url ?? "");
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (!loopback(target.hostname)) {
      response.writeHead(403).end();
      return;
    }
    const upstream = http.request(
      { host: target.hostname.replace(/^\[|\]$/g, ""), port: target.port || 80, path: `${target.pathname}${target.search}`, method: request.method, headers: request.headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      }
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  server.on("connect", (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(request.url ?? "");
    sockets.add(socket);
    socket.on("error", () => undefined).on("close", () => sockets.delete(socket));
    if (match === null || !loopback(match[1]!)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const upstream = net.connect({ host: match[1]!.replace(/^\[|\]$/g, ""), port: Number(match[2]) }, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("error", () => socket.destroy()).on("close", () => {
      sockets.delete(upstream);
      socket.destroy();
    });
  });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

export async function startCdpBrowser(): Promise<CdpBrowser> {
  const executable = resolveChromiumExecutablePath();
  if (executable === undefined) throw new Error("No Chromium executable found; run playwright install chromium.");
  const proxy = await startLoopbackProxy();
  const port = await freePort();
  const profile = await mkdtemp(join(tmpdir(), "omega-cdp-profile-"));
  const child: ChildProcess = spawn(
    executable,
    [
      "--headless=new",
      "--no-sandbox",
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      // allowedOrigins on an attached Chromium reads its command line, which Chromium answers only with
      // --enable-automation; it needs WebRTC kept on proxied connections under both switch names (the full
      // Chromium honours the first, the headless shell the second), and one proxy for every host, loopback
      // included, so that a page's WebTransport cannot leave directly.
      "--enable-automation",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      `--proxy-server=${proxy.url}`,
      "--proxy-bypass-list=<-loopback>",
      // The switches Playwright passes too: no keychain prompt, no background traffic.
      "--use-mock-keychain",
      "--password-store=basic",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--no-service-autorun",
      "about:blank"
    ],
    { stdio: "ignore" }
  );
  const endpoint = `http://127.0.0.1:${port}`;
  const alive = () => fetch(`${endpoint}/json/version`).then((r) => r.ok, () => false);
  // The DevTools endpoint can answer before Chromium has opened its about:blank tab. A client that
  // attaches in that window finds no page, opens its own, and then sees the startup tab arrive as
  // an extra one. Ready means the endpoint lists that tab.
  const hasPage = () =>
    fetch(`${endpoint}/json/list`).then(
      async (r) => r.ok && ((await r.json()) as { type: string }[]).some((target) => target.type === "page"),
      () => false
    );
  const stop = async () => {
    child.kill("SIGKILL");
    await proxy.close();
    await rm(profile, { recursive: true, force: true }).catch(() => undefined);
  };
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (await hasPage()) return { endpoint, alive, stop };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stop();
  throw new Error(`Chromium did not open its DevTools endpoint and its startup tab on ${endpoint}.`);
}
