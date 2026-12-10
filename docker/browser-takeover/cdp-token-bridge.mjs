#!/usr/bin/env node
// Authenticate the first HTTP head of each TCP connection before opening Chromium's loopback CDP socket.
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const TOKEN_DIR = "/run/omega-cdp";
const TOKEN_PATH = `${TOKEN_DIR}/token`;
const MAX_HEAD = 8192;
const HEAD_MS = 5000;
const TOKEN_WAIT_MS = 30000;
const FORBIDDEN = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const unavailable = () => new Error("CDP bridge unavailable");
// G8: a non-upgrade connection carries exactly one request; a WebSocket upgrade is piped raw only after Chromium's 101.
const RESPONSE_MS = 30000;
const SWITCHING = Buffer.from("HTTP/1.1 101 ", "latin1");

function privateDirectory() {
  const dir = fs.lstatSync(TOKEN_DIR);
  if (!dir.isDirectory() || dir.uid !== 0 || dir.gid !== 0 || (dir.mode & 0o7777) !== 0o700 ||
      fs.statfsSync(TOKEN_DIR).type !== 0x01021994) throw unavailable();
  return dir;
}

// The accept helper publishes by changing 0000 -> 0400 only after the complete write.
// Missing/in-progress files wait for a bounded interval; all other failures terminate closed.
async function readToken() {
  const deadline = performance.now() + TOKEN_WAIT_MS;
  while (performance.now() < deadline) {
    const dir = privateDirectory();
    let fd;
    try {
      const stat = fs.lstatSync(TOKEN_PATH);
      if (!stat.isFile() || stat.uid !== 0 || stat.gid !== 0 || stat.nlink !== 1 || stat.dev !== dir.dev) throw unavailable();
      if ((stat.mode & 0o7777) === 0) {
        await delay(100);
        continue;
      }
      if ((stat.mode & 0o7777) !== 0o400 || stat.size !== 64) throw unavailable();
      fd = fs.openSync(TOKEN_PATH, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const opened = fs.fstatSync(fd);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== 64 ||
          opened.uid !== 0 || opened.gid !== 0 || opened.nlink !== 1 || (opened.mode & 0o7777) !== 0o400) throw unavailable();
      const bytes = fs.readFileSync(fd);
      if (bytes.length !== 64 || !/^[0-9a-f]{64}$/u.test(bytes.toString("latin1"))) throw unavailable();
      return bytes;
    } catch (error) {
      if (error?.code !== "ENOENT") throw unavailable();
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    await delay(100);
  }
  throw unavailable();
}

// T1's provider must attach exactly one dedicated network. Never guess among multiple interfaces,
// use a wildcard, or fall back to loopback when interface discovery fails.
export function containerAddress(interfaces = os.networkInterfaces()) {
  const external = Object.values(interfaces).filter((entries) => {
    if (!Array.isArray(entries) || entries.some((entry) => !entry || typeof entry.internal !== "boolean" ||
        (entry.family !== "IPv4" && entry.family !== "IPv6") ||
        net.isIP(entry.address) !== (entry.family === "IPv4" ? 4 : 6))) throw unavailable();
    return entries.some((entry) => entry.internal === false);
  });
  if (external.length !== 1) throw unavailable();
  const addresses = external[0].filter((entry) => entry.internal === false && entry.family === "IPv4");
  if (addresses.length !== 1) throw unavailable();
  const address = addresses[0].address;
  if (!net.isIPv4(address)) throw unavailable();
  const octets = address.split(".").map(Number);
  if (octets[0] === 0 || octets[0] === 127 || octets[0] >= 224 ||
      (octets[0] === 169 && octets[1] === 254)) throw unavailable();
  return address;
}

function authenticatedHead(bytes, token) {
  const lines = bytes.toString("latin1").split("\r\n");
  const first = lines.shift();
  // Only bodyless origin-form GETs are needed by discovery and the WebSocket handshake.
  if (!/^GET \/[^\x00-\x20\x7f-\xff#]* HTTP\/1\.1$/u.test(first ?? "")) throw unavailable();
  const forwarded = [first];
  const single = [first];
  const names = new Set();
  let credential;
  let connection = [];
  let upgrade;
  for (const line of lines.slice(0, -2)) {
    const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([\t\x20-\x7e]*)$/u.exec(line);
    if (match === null) throw unavailable();
    const name = match[1].toLowerCase();
    const value = match[2].trim();
    if (names.has(name) || name === "origin" || name === "transfer-encoding") throw unavailable();
    names.add(name);
    if (name === "content-length" && value !== "0") throw unavailable();
    if (name === "x-omega-cdp-token") credential = value;
    else forwarded.push(line);
    if (name === "connection") connection = value.toLowerCase().split(",").map((option) => option.trim());
    if (name === "upgrade") upgrade = value.toLowerCase();
    // G8-1: a non-upgrade head loses every connection option; one "Connection: close" replaces them below.
    if (!["x-omega-cdp-token", "connection", "keep-alive", "proxy-connection"].includes(name)) single.push(line);
  }
  if (!names.has("host") || credential === undefined || credential.length !== 64 ||
      !/^[0-9a-f]{64}$/u.test(credential)) throw unavailable();
  const presented = Buffer.from(credential, "ascii");
  if (presented.length !== token.length || !timingSafeEqual(presented, token)) throw unavailable();
  // G8-2: an upgrade is exactly "Upgrade: websocket" plus the Connection "upgrade" option. Any other Upgrade
  // value (h2c, a list), or either header without the other, is refused before any upstream connect.
  const upgrading = upgrade !== undefined || connection.includes("upgrade");
  if (upgrading && (upgrade !== "websocket" || !connection.includes("upgrade"))) throw unavailable();
  if (upgrading) return { upgrade: true, head: Buffer.from(`${forwarded.join("\r\n")}\r\n\r\n`, "latin1") };
  return { upgrade: false, head: Buffer.from(`${[...single, "Connection: close"].join("\r\n")}\r\n\r\n`, "latin1") };
}

// G8S-1: only the first non-upgrade response head is inspected. Use the request head's strict CRLF/header
// discipline, including duplicate-name refusal; no connection-persistence header survives the rewrite.
function closingResponseHead(bytes) {
  const lines = bytes.toString("latin1").split("\r\n");
  const first = lines.shift();
  if (!/^HTTP\/1\.1 [1-5][0-9]{2} [\t\x20-\x7e]*$/u.test(first ?? "")) throw unavailable();
  const forwarded = [first];
  const names = new Set();
  for (const line of lines.slice(0, -2)) {
    const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([\t\x20-\x7e]*)$/u.exec(line);
    if (match === null) throw unavailable();
    const name = match[1].toLowerCase();
    if (names.has(name)) throw unavailable();
    names.add(name);
    if (!["connection", "keep-alive", "proxy-connection"].includes(name)) forwarded.push(line);
  }
  return Buffer.from(`${[...forwarded, "Connection: close"].join("\r\n")}\r\n\r\n`, "latin1");
}

export function createCdpTokenBridge(token, internalPort) {
  if (!Buffer.isBuffer(token) || token.length !== 64 || !/^[0-9a-f]{64}$/u.test(token.toString("latin1")) ||
      !Number.isInteger(internalPort) || internalPort < 1 || internalPort > 65535) throw unavailable();
  return net.createServer((client) => {
    let pending = Buffer.alloc(0);
    let upstream;
    let responseTimer;
    let decided = false;
    const headTimer = setTimeout(refuse, HEAD_MS);
    const cleanup = () => {
      clearTimeout(headTimer);
      clearTimeout(responseTimer);
      upstream?.destroy();
    };
    client.once("error", cleanup);
    client.once("close", cleanup);
    client.once("end", () => { if (!decided) refuse(); });

    function refuse() {
      if (decided) return;
      decided = true;
      clearTimeout(headTimer);
      client.removeListener("data", onData);
      client.pause();
      const closeTimer = setTimeout(() => client.destroy(), 1000);
      closeTimer.unref();
      client.once("close", () => clearTimeout(closeTimer));
      client.end(FORBIDDEN, () => client.destroy());
      pending = Buffer.alloc(0);
    }

    function onData(chunk) {
      const previousLength = pending.length;
      const scan = Buffer.concat([pending, chunk.subarray(0, MAX_HEAD + 1 - previousLength)]);
      const delimiter = scan.indexOf("\r\n\r\n");
      if (delimiter < 0) {
        if (scan.length > MAX_HEAD) refuse();
        else pending = scan;
        return;
      }
      const headLength = delimiter + 4;
      if (headLength > MAX_HEAD) { refuse(); return; }
      let request;
      try {
        request = authenticatedHead(scan.subarray(0, headLength), token);
      } catch {
        refuse();
        return;
      }
      // No connect(), write(), or pipe() exists before the authentication above.
      decided = true;
      clearTimeout(headTimer);
      client.removeListener("data", onData);
      client.pause();
      pending = Buffer.alloc(0);
      // G8-1: bytes after a non-upgrade head are dropped, never forwarded. After a WebSocket upgrade head they
      // stay held until Chromium answers 101.
      const rest = request.upgrade ? chunk.subarray(headLength - previousLength) : Buffer.alloc(0);
      upstream = net.connect({ host: "127.0.0.1", port: internalPort });
      const connectTimer = setTimeout(() => { upstream.destroy(); client.destroy(); }, 5000);
      responseTimer = setTimeout(() => { upstream.destroy(); client.destroy(); }, RESPONSE_MS);
      upstream.once("connect", () => {
        clearTimeout(connectTimer);
        if (client.destroyed) { upstream.destroy(); return; }
        upstream.write(request.head);
        if (request.upgrade) awaitSwitch(rest);
        else awaitResponseHead();
      });
      upstream.once("error", () => client.destroy());
      upstream.once("close", (hadError) => {
        clearTimeout(connectTimer);
        if (hadError || !upstream.readableEnded) client.destroy();
      });
    }

    // G8-1: one response travels upstream -> client and the client is never read again, so no later request
    // reaches Chromium. Both sides close when Chromium ends the response, or at RESPONSE_MS if it keeps the socket open.
    function respondOnce(prefix) {
      if (prefix.length > 0) client.write(prefix);
      upstream.once("end", () => client.end(() => client.destroy()));
      upstream.pipe(client, { end: false });
    }

    // G8S-1: advertise close even if Chromium ignores the request's close option, so an Agent cannot pool a
    // socket whose client side will never be read again. Buffer at most MAX_HEAD + 1, never the response body.
    function awaitResponseHead() {
      let answer = Buffer.alloc(0);
      const fail = () => { upstream.destroy(); client.destroy(); };
      const onHead = (chunk) => {
        const previousLength = answer.length;
        const scan = Buffer.concat([answer, chunk.subarray(0, MAX_HEAD + 1 - previousLength)]);
        const delimiter = scan.indexOf("\r\n\r\n");
        if (delimiter < 0) {
          if (scan.length > MAX_HEAD) fail();
          else answer = scan;
          return;
        }
        const headLength = delimiter + 4;
        if (headLength > MAX_HEAD) { fail(); return; }
        let head;
        try {
          head = closingResponseHead(scan.subarray(0, headLength));
        } catch {
          fail();
          return;
        }
        upstream.removeListener("data", onHead);
        upstream.removeListener("end", fail);
        upstream.pause();
        answer = Buffer.alloc(0);
        client.write(head);
        // Preserve body bytes in this chunk (including any beyond the bounded scan), then pipe only upstream -> client.
        respondOnce(chunk.subarray(headLength - previousLength));
      };
      upstream.on("data", onHead);
      upstream.once("end", fail);
    }

    // G8-2: the raw two-way pipe opens only after Chromium's "HTTP/1.1 101". Any other first answer is forwarded
    // as one response, then both sides close.
    function awaitSwitch(rest) {
      let answer = Buffer.alloc(0);
      const ended = () => client.end(answer, () => client.destroy());
      const onAnswer = (chunk) => {
        answer = Buffer.concat([answer, chunk]);
        const length = Math.min(answer.length, SWITCHING.length);
        const switching = answer.subarray(0, length).equals(SWITCHING.subarray(0, length));
        if (switching && answer.length < SWITCHING.length) return;
        upstream.removeListener("data", onAnswer);
        upstream.removeListener("end", ended);
        upstream.pause();
        if (!switching) { respondOnce(answer); return; }
        clearTimeout(responseTimer);
        client.write(answer);
        if (rest.length > 0) upstream.write(rest);
        upstream.pipe(client);
        client.pipe(upstream);
        client.resume();
      };
      upstream.on("data", onAnswer);
      upstream.once("end", ended);
    }
    client.on("data", onData);
  });
}

function port(raw) {
  if (!/^[0-9]{1,5}$/u.test(raw) || Number(raw) < 1 || Number(raw) > 65535) throw unavailable();
  return Number(raw);
}

async function main() {
  if (process.getuid?.() !== 0 || process.argv.length !== 2) throw unavailable();
  const externalPort = port(process.env.CDP_PORT ?? "9222");
  const internalPort = port(process.env.CDP_INTERNAL ?? "9333");
  if (externalPort === internalPort) throw unavailable();
  const address = containerAddress();
  const token = await readToken();
  const server = createCdpTokenBridge(token, internalPort);
  server.on("error", () => { process.stderr.write("[cdp-token-bridge] unavailable\n"); process.exit(1); });
  server.listen(externalPort, address);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { process.stderr.write("[cdp-token-bridge] unavailable\n"); process.exit(1); });
}
