// A stand-in host for the omega-embed/1 browser proof (test-only): a loopback HTTP server whose
// /dashboard/studio page does what Future AGI's Studio tab does. It takes `#connect=<url>&t=<token>` out of
// its address bar first, keeps only the URL (sessionStorage), frames `<url>/?embed=1` without a sandbox,
// accepts `embed.hello` only from that frame's window and origin, answers `embed.key` with that exact
// targetOrigin and drops its copy, and sends `embed.theme`. `?hold=1` keeps the key until the test calls
// `__sendKey()`. `/sender#<token>` is a page that posts the key to its parent's first frame from its own origin.
// Every message the host page hears lands in `window.__embedLog` (from anywhere else: `{ ignored: origin }`).

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const HOST_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Host</title>
<style>
  html, body { margin: 0; height: 100%; font: 14px system-ui, sans-serif; background: #fff; color: #1a1a1a; }
  html[data-mode="dark"], html[data-mode="dark"] body { background: #141416; color: #ececec; }
  .bar { height: 40px; display: flex; align-items: center; padding: 0 16px; border-bottom: 1px solid rgba(127,127,127,.25); }
  iframe { display: block; width: 100%; height: calc(100% - 41px); border: 0; }
</style></head>
<body><div class="bar"><span>Future AGI · Studio</span><span id="state" style="margin-left:auto;opacity:.6">starting</span></div>
<iframe id="studio" title="Omega Studio" allow="local-network-access; loopback-network" referrerpolicy="no-referrer" class="ph-no-capture rr-block"></iframe>
<script>
(() => {
  const log = window.__embedLog = [];
  window.__keysSent = 0;
  const params = new URLSearchParams(location.hash.slice(1));
  const connect = params.get("connect");
  let token = params.get("t");
  history.replaceState(null, "", location.pathname + location.search);
  if (connect) sessionStorage.setItem("host.connect", connect);
  const base = connect || sessionStorage.getItem("host.connect");
  const state = document.getElementById("state");
  if (!base) { state.textContent = "no Studio link"; return; }
  const expected = new URL(base).origin;
  const frame = document.getElementById("studio");
  let mode = "dark";
  const hold = new URLSearchParams(location.search).get("hold") === "1";
  window.__sendKey = () => {
    if (!token) return false;
    frame.contentWindow.postMessage({ type: "embed.key", token }, expected);
    token = undefined;
    window.__keysSent += 1;
    return true;
  };
  window.__post = (message) => {
    if (message.type === "embed.theme") { mode = message.mode; document.documentElement.dataset.mode = mode; }
    frame.contentWindow.postMessage(message, expected);
  };
  document.documentElement.dataset.mode = mode;
  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow || event.origin !== expected) { log.push({ ignored: event.origin }); return; }
    const message = event.data;
    log.push(message);
    if (message && message.type === "embed.hello") {
      if (!hold) window.__sendKey();
      frame.contentWindow.postMessage({ type: "embed.theme", mode }, expected);
    }
    if (message && message.type === "embed.gate") state.textContent = message.state;
  });
  frame.src = base.replace(/\\/+$/, "") + "/?embed=1";
})();
</script></body></html>`;

const SENDER_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>sender</title></head><body><script>
  const token = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  parent.frames[0].postMessage({ type: "embed.key", token }, "*");
  document.title = "sent";
</script></body></html>`;

export interface EmbedHost {
  readonly server: Server;
  /** `http://localhost:<port>`: a different site from Studio's 127.0.0.1, like Future AGI's app. */
  readonly origin: string;
  /** Paths requested, in order. */
  readonly requests: string[];
  close(): Promise<void>;
}

export async function startEmbedHost(): Promise<EmbedHost> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    requests.push(path);
    const page = path === "/dashboard/studio" ? HOST_PAGE : path === "/sender" ? SENDER_PAGE : undefined;
    if (page === undefined) { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(page);
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  return {
    server, origin, requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}
