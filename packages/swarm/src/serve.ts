/**
 * Live local Omega Swarm Fabric + Push SSE + 35-Tool Streamable HTTP MCP + Federation +
 * Omega Console-Styled Cockpit Daemon (`LiveSwarmServeDaemon`).
 *
 * Powers `omega-swarm serve [--repo .] [--port 4319] [--state-dir ~/.omega/swarms] [--token ...]`.
 * All 5 planes share the exact same disk-persisted `FractalSwarmEngine` and live SSE event bus.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { executeBoundedCommand, RemoteNodeProvider } from "./compute/providers.js";
import { FractalSwarmEngine } from "./fractal-engine.js";
import {
  createFederationSecret,
  LiveSwarmFederationNode,
  MerkleProofEnvelope,
  SemanticLeaseGraph,
  type LocalClusterMetrics,
  type VerifierLeafReceipt,
} from "./inventions/index.js";
import { ownField } from "./internal/own.js";
import { generateAllMcpClientConfigs } from "./mcp/client-configs.js";
import { createSwarmMcpServer, type SwarmMcpRuntimeAdapter } from "./mcp/runtime-adapter.js";
import type { SwarmMcpServer } from "./mcp/server.js";
import type { JsonRpcResponse } from "./mcp/stdio.js";
import {
  FileSwarmStateStore,
  type PersistedMemoryLesson,
  type PersistedTimeMachineEvent,
} from "./persistence/file-state-store.js";
import { SwarmProjectionEngine } from "./projection.js";
import type { BoardMessage, SwarmNodeState } from "./types.js";
import { SwarmWorkerRunner } from "./worker-runner.js";

export const SWARM_FABRIC_PROTOCOL = "omega-swarm-fabric/v1" as const;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4319;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SSE_SUBSCRIBERS = 100;
const MAX_SSE_BUFFERED_BYTES = 512 * 1024;
const MAX_MCP_SESSIONS = 200;
const MCP_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const MAX_MCP_BATCH_SIZE = 50;
const MAX_SCALE_TARGET_NODES = 1_000_000;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const SESSION_COOKIE_NAME = "omega_swarm_session";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const READ_ONLY_MCP_TOOLS = new Set([
  "swarm_tree",
  "swarm_status",
  "swarm_board_read",
  "swarm_nodes",
  "swarm_drive_read",
  "swarm_drive_list",
  "swarm_proof_pack",
  "swarm_connectors_list",
  "swarm_cross_repo_plan",
  "swarm_cross_repo_verify_bundle",
  "swarm_federation_status",
]);

export interface LiveSwarmServeOptions {
  readonly host?: string;
  readonly port?: number;
  readonly repoDir?: string;
  readonly stateDir?: string;
  readonly authToken?: string;
  readonly allowExec?: boolean;
  readonly clusterId?: string;
  readonly federationPort?: number;
  readonly federationToken?: string;
  readonly federationHmacSecret?: string;
  readonly signingSecret?: string;
}

export interface LiveMcpSessionInfo {
  readonly sessionId: string;
  readonly connectedAtMs: number;
  lastActivityMs: number;
  requestCount: number;
  lastMethod: string;
  lastTool?: string;
}

export interface LiveMcpActivityEvent {
  readonly activityId: string;
  readonly sessionId: string;
  readonly method: string;
  readonly toolName?: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly timestampMs: number;
}

interface SseSubscriber {
  readonly id: string;
  readonly swarmId: string | null;
  readonly res: ServerResponse;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function firstHeader(req: IncomingMessage, headerName: string): string | undefined {
  const value = Object.hasOwn(req.headers, headerName) ? req.headers[headerName] : undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRpcResponseList(
  value: JsonRpcResponse | readonly JsonRpcResponse[],
): value is readonly JsonRpcResponse[] {
  return Array.isArray(value);
}

function readStr(obj: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function readNum(obj: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function safeJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = safeJson(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, html: string): void {
  const csp =
    "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "connect-src 'self'; frame-ancestors 'none'";
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": String(Buffer.byteLength(html, "utf8")),
    "cache-control": "no-store",
    "content-security-policy": csp,
    "x-content-type-options": "nosniff",
  });
  res.end(html);
}

function statusCodeForError(err: unknown): number {
  if (err !== null && typeof err === "object" && Object.hasOwn(err, "statusCode")) {
    const code = (err as { readonly statusCode?: unknown }).statusCode;
    if (typeof code === "number" && code >= 400 && code <= 599) return code;
  }
  if (err instanceof RangeError || err instanceof TypeError) return 400;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (msg.includes("disabled") || msg.includes("outside the allowed")) return 403;
    if (msg.includes("not found") || msg.includes("unknown")) return 404;
    if (msg.includes("halted") || msg.includes("already") || msg.includes("locked")) return 409;
    if (msg.includes("required") || msg.includes("invalid") || msg.includes("exceeds")) return 400;
  }
  return 500;
}

function safeErrorLabel(statusCode: number): string {
  if (statusCode === 400) return "Invalid request";
  if (statusCode === 401) return "Unauthorized";
  if (statusCode === 403) return "Forbidden";
  if (statusCode === 404) return "Not found";
  if (statusCode === 409) return "Conflict";
  if (statusCode === 413) return "Payload too large";
  if (statusCode === 415) return "Unsupported media type";
  return "Internal server error";
}

function extractCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (cookieHeader === undefined) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return undefined;
}

function isRpcResponseOk(resp: JsonRpcResponse): boolean {
  if (resp.error !== undefined) return false;
  if (isPlainRecord(resp.result) && resp.result["isError"] === true) return false;
  return true;
}

type BodyReadOutcome =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly code: number };

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<BodyReadOutcome> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (out: BodyReadOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(out);
    };
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        req.resume();
        finish({ ok: false, code: 413 });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, code: 400 }));
  });
}

function safeDecodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.length === 0 || decoded.includes("/") || decoded.includes("..")) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (text.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function renderConsoleCockpitHtml(
  clusterId: string,
  repoDir: string,
  requiresAuth: boolean,
): string {
  const safeCluster = requiresAuth
    ? "authenticated-cluster"
    : clusterId.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const safeRepo = requiresAuth
    ? "(sign in to view)"
    : repoDir.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    "<title>Omega Swarm Fabric Cockpit</title>",
    "<style>",
    ":root {",
    "  --bg: #f8f8f7; --surface: #ffffff; --surface-muted: #f2f2f0;",
    "  --border: #e5e5e2; --text: #171717; --text-muted: #666662;",
    "  --accent: #6144dc; --accent-soft: #f3f0ff; --ok: #15803d;",
    "  --warn: #b45309; --err: #b91c1c; --mono: ui-monospace, SFMono-Regular, Menlo, monospace;",
    "  --sans: -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', sans-serif;",
    "}",
    "@media (prefers-color-scheme: dark) {",
    "  :root {",
    "    --bg: #111112; --surface: #18181b; --surface-muted: #202024;",
    "    --border: #2c2c31; --text: #f4f4f5; --text-muted: #a1a1aa;",
    "    --accent: #a792fd; --accent-soft: #1f1b33; --ok: #4ade80;",
    "    --warn: #fbbf24; --err: #f87171;",
    "  }",
    "}",
    "* { box-sizing: border-box; }",
    "body { margin: 0; font-family: var(--sans); background: var(--bg); color: var(--text); }",
    "header { display: flex; align-items: center; justify-content: space-between;",
    "  padding: 14px 20px; background: var(--surface); border-bottom: 1px solid var(--border); }",
    ".brand { display: flex; gap: 12px; align-items: baseline; }",
    ".brand h1 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }",
    ".meta { font-size: 12px; color: var(--text-muted); font-family: var(--mono); }",
    ".toolbar { display: flex; gap: 8px; align-items: center; }",
    "button, input, select { font: inherit; font-size: 13px; border-radius: 6px; }",
    "button { padding: 6px 12px; border: 1px solid var(--border); background: var(--surface);",
    "  color: var(--text); cursor: pointer; font-weight: 500; }",
    "button.primary { background: var(--accent); color: #ffffff; border-color: var(--accent); }",
    "button.danger { color: var(--err); border-color: var(--err); }",
    "input, select { padding: 6px 10px; border: 1px solid var(--border);",
    "  background: var(--surface); color: var(--text); }",
    "main { display: grid; grid-template-columns: 280px 1fr 340px; gap: 16px; padding: 16px 20px;",
    "  max-width: 1600px; margin: 0 auto; }",
    "@media (max-width: 1080px) { main { grid-template-columns: 1fr; } }",
    ".card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px;",
    "  padding: 14px; display: flex; flex-direction: column; gap: 10px; }",
    ".card h2 { margin: 0; font-size: 13px; font-weight: 600; text-transform: uppercase;",
    "  letter-spacing: 0.04em; color: var(--text-muted); }",
    ".row { width: 100%; text-align: left; display: flex; justify-content: space-between;",
    "  align-items: center; gap: 8px; padding: 8px 10px; border: 1px solid var(--border);",
    "  border-radius: 6px; cursor: pointer; background: var(--surface); }",
    ".row.active { background: var(--accent-soft); border-color: var(--accent); }",
    ".pill { font-family: var(--mono); font-size: 11px; padding: 2px 6px; border-radius: 4px;",
    "  border: 1px solid var(--border); background: var(--surface-muted); }",
    ".pill.ok { color: var(--ok); } .pill.err { color: var(--err); }",
    ".mono { font-family: var(--mono); font-size: 12px; }",
    ".feed { max-height: 260px; overflow-y: auto; display: flex;",
    "  flex-direction: column; gap: 6px; }",
    ".msg { padding: 8px; border-radius: 6px; background: var(--surface-muted); font-size: 12px; }",
    ".stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }",
    ".stat { padding: 10px; border: 1px solid var(--border); border-radius: 6px; }",
    ".stat .k { font-size: 11px; color: var(--text-muted); }",
    ".stat .v { font-size: 16px; font-weight: 600; font-family: var(--mono); margin-top: 2px; }",
    ".auth-bar { display: none; gap: 8px; align-items: center; padding: 10px 20px;",
    "  background: var(--surface-muted); border-bottom: 1px solid var(--border); }",
    ".auth-bar.visible { display: flex; }",
    "</style>",
    "</head>",
    "<body>",
    "<header>",
    '  <div class="brand">',
    "    <h1>Omega Swarm Fabric</h1>",
    `    <span class="meta">cluster=${safeCluster} repo=${safeRepo}</span>`,
    '    <span id="sse-pill" class="pill">SSE connecting</span>',
    "  </div>",
    '  <div class="toolbar">',
    '    <input id="mission-name" placeholder="Mission name" value="engineering-mission" />',
    '    <button id="btn-new-mission" class="primary">+ New Mission</button>',
    '    <button id="btn-scale">Scale +8</button>',
    '    <button id="btn-halt" class="danger">Halt</button>',
    "  </div>",
    "</header>",
    '<div id="auth-bar" class="auth-bar">',
    '  <span class="meta">Daemon token required:</span>',
    '  <input id="auth-token-input" type="password" placeholder="Paste bearer token" />',
    '  <button id="btn-auth-login" class="primary">Sign In</button>',
    "</div>",
    "<main>",
    '  <section class="card">',
    "    <h2>Active Swarms</h2>",
    '    <div id="swarm-list"></div>',
    "    <h2>Compute Fleet</h2>",
    '    <div id="node-list" class="feed"></div>',
    "  </section>",
    '  <section class="card">',
    "    <h2>Zoom 0 &amp; Zoom 1 Org Tree</h2>",
    '    <div id="zoom0-stats" class="stats"></div>',
    '    <div id="tree-list" class="feed"></div>',
    "    <h2>Merkle Proof Envelope</h2>",
    '    <div id="merkle-box" class="msg mono">Select a swarm to inspect its Merkle root.</div>',
    "  </section>",
    '  <section class="card">',
    "    <h2>Scoped Board &amp; Steer</h2>",
    '    <div id="board-feed" class="feed"></div>',
    '    <div class="toolbar">',
    '      <input id="steer-input" style="flex:1" placeholder="@worker-1 steer directive..." />',
    '      <button id="btn-steer">Send</button>',
    "    </div>",
    "    <h2>Live MCP Activity (35 Tools)</h2>",
    '    <div id="mcp-feed" class="feed"></div>',
    "  </section>",
    "</main>",
    "<script>",
    "const API = '/workspace/swarms/fabric';",
    "let selectedSwarmId = null;",
    "let es = null;",
    "const mcpEvents = [];",
    "function el(tag, cls, text) {",
    "  const node = document.createElement(tag);",
    "  if (cls) node.className = cls;",
    "  if (text !== undefined) node.textContent = String(text);",
    "  return node;",
    "}",
    "function clearNode(node) { while (node.firstChild) node.removeChild(node.firstChild); }",
    "function showAuthBar(show) {",
    "  const bar = document.getElementById('auth-bar');",
    "  bar.className = show ? 'auth-bar visible' : 'auth-bar';",
    "}",
    "async function api(path, opts) {",
    "  const r = await fetch(API + path, { credentials: 'same-origin', ...(opts || {}) });",
    "  if (r.status === 401) { showAuthBar(true); return null; }",
    "  showAuthBar(false);",
    "  return r.json();",
    "}",
    "function connectSse() {",
    "  if (es) es.close();",
    "  es = new EventSource(API + '/stream');",
    "  es.addEventListener('ready', () => {",
    "    const pill = document.getElementById('sse-pill');",
    "    pill.textContent = 'SSE live'; pill.className = 'pill ok';",
    "  });",
    "  for (const ev of ['projection', 'board', 'node.update', 'mcp.activity', 'halt']) {",
    "    es.addEventListener(ev, () => { void refreshAll(); });",
    "  }",
    "}",
    "async function refreshAll() {",
    "  const [swarmsRes, nodesRes, mcpRes] = await Promise.all([",
    "    api('/swarms'), api('/nodes'), api('/mcp/sessions')",
    "  ]);",
    "  if (!swarmsRes || !nodesRes || !mcpRes) return;",
    "  const swarms = swarmsRes.swarms || [];",
    "  if (!selectedSwarmId && swarms.length > 0) selectedSwarmId = swarms[0].id;",
    "  const swarmList = document.getElementById('swarm-list');",
    "  clearNode(swarmList);",
    "  if (swarms.length === 0) {",
    "    swarmList.appendChild(el('div', 'meta', 'No swarms yet. Click + New Mission.'));",
    "  } else {",
    "    for (const s of swarms) {",
    "      const btn = el('button', 'row' + (s.id === selectedSwarmId ? ' active' : ''));",
    "      btn.type = 'button';",
    "      btn.dataset.swarmId = String(s.id);",
    "      const left = el('span');",
    "      left.appendChild(el('strong', '', s.label));",
    "      left.appendChild(el('div', 'meta', s.id));",
    "      btn.appendChild(left);",
    "      btn.appendChild(el('span', 'pill', s.state));",
    "      btn.addEventListener('click', () => { selectedSwarmId = s.id; void refreshAll(); });",
    "      swarmList.appendChild(btn);",
    "    }",
    "  }",
    "  const nodeList = document.getElementById('node-list');",
    "  clearNode(nodeList);",
    "  const nodes = nodesRes.nodes || [];",
    "  if (nodes.length === 0) {",
    "    nodeList.appendChild(el('div', 'meta', 'No remote nodes registered.'));",
    "  } else {",
    "    for (const n of nodes) {",
    "      nodeList.appendChild(el('div', 'msg mono',",
    "        n.label + ' (' + n.arch + '/' + n.os + ') · ' + n.provider));",
    "    }",
    "  }",
    "  if (selectedSwarmId) await refreshSelected(selectedSwarmId);",
    "  renderMcp(mcpRes.recentActivity || mcpEvents);",
    "}",
    "async function refreshSelected(id) {",
    "  const [treeRes, boardRes, proofRes] = await Promise.all([",
    "    api('/swarms/' + encodeURIComponent(id) + '/tree?zoom=1&limit=25'),",
    "    api('/swarms/' + encodeURIComponent(id) + '/board'),",
    "    api('/swarms/' + encodeURIComponent(id) + '/merkle-proof')",
    "  ]);",
    "  if (!treeRes || !boardRes || !proofRes) return;",
    "  const sum = treeRes.summary || {};",
    "  const statsBox = document.getElementById('zoom0-stats');",
    "  clearNode(statsBox);",
    "  const entries = [",
    "    ['Nodes', sum.totalNodes ?? 0],",
    "    ['Active', sum.activeNodes ?? 0],",
    "    ['Proof %', Math.round((sum.proofPassRate ?? 1) * 100) + '%'],",
    "    ['Spent $', (Number(sum.budgetSpentMicroUsd || 0) / 1e6).toFixed(4)]",
    "  ];",
    "  for (const [k, v] of entries) {",
    "    const st = el('div', 'stat');",
    "    st.appendChild(el('div', 'k', k));",
    "    st.appendChild(el('div', 'v', v));",
    "    statsBox.appendChild(st);",
    "  }",
    "  const treeList = document.getElementById('tree-list');",
    "  clearNode(treeList);",
    "  const items = treeRes.items || [];",
    "  if (items.length === 0) {",
    "    treeList.appendChild(el('div', 'meta', 'Root node has no expanded children yet.'));",
    "  } else {",
    "    for (const n of items) {",
    "      const row = el('div', 'row');",
    "      const left = el('span', '', n.label + ' ');",
    "      left.appendChild(el('span', 'meta', '(' + n.role + ')'));",
    "      row.appendChild(left);",
    "      row.appendChild(el('span', 'pill', n.state));",
    "      treeList.appendChild(row);",
    "    }",
    "  }",
    "  const boardFeed = document.getElementById('board-feed');",
    "  clearNode(boardFeed);",
    "  const msgs = (boardRes.messages || []).slice(-20);",
    "  if (msgs.length === 0) {",
    "    boardFeed.appendChild(el('div', 'meta', 'Board is quiet.'));",
    "  } else {",
    "    for (const m of msgs) {",
    "      const box = el('div', 'msg');",
    "      box.appendChild(el('strong', '', '#' + m.seq + ' ' + m.authorNodeId + ': '));",
    "      box.appendChild(document.createTextNode(String(m.text || '')));",
    "      boardFeed.appendChild(box);",
    "    }",
    "  }",
    "  document.getElementById('merkle-box').textContent =",
    "    'root=' + (proofRes.merkleRoot || 'none') + ' leaves=' + (proofRes.leafCount ?? 0);",
    "}",
    "function renderMcp(list) {",
    "  const feed = document.getElementById('mcp-feed');",
    "  clearNode(feed);",
    "  const recent = (list || []).slice(-12).reverse();",
    "  if (recent.length === 0) {",
    "    feed.appendChild(el('div', 'meta', 'Waiting for MCP clients...'));",
    "    return;",
    "  }",
    "  for (const a of recent) {",
    "    feed.appendChild(el('div', 'msg mono',",
    "      (a.toolName || a.method) + ' · ' + (a.ok ? 'OK' : 'ERR') + ' · ' + a.durationMs + 'ms'));",
    "  }",
    "}",
    "document.getElementById('btn-auth-login').addEventListener('click', async () => {",
    "  const input = document.getElementById('auth-token-input');",
    "  const token = input.value.trim();",
    "  if (!token) return;",
    "  const r = await fetch(API + '/auth/session', {",
    "    method: 'POST', credentials: 'same-origin',",
    "    headers: { 'content-type': 'application/json' },",
    "    body: JSON.stringify({ token })",
    "  });",
    "  if (r.ok) { input.value = ''; showAuthBar(false); connectSse(); await refreshAll(); }",
    "});",
    "document.getElementById('btn-new-mission').addEventListener('click', async () => {",
    "  const name = document.getElementById('mission-name').value || 'engineering-mission';",
    "  const hdrs = { 'content-type': 'application/json' };",
    "  const res = await api('/swarms', {",
    "    method: 'POST', headers: hdrs,",
    "    body: JSON.stringify({ name, objective: 'Run ' + name, initialWorkers: 4 })",
    "  });",
    "  if (res && res.swarmId) selectedSwarmId = res.swarmId;",
    "  await refreshAll();",
    "});",
    "document.getElementById('btn-scale').addEventListener('click', async () => {",
    "  if (!selectedSwarmId) return;",
    "  const hdrs = { 'content-type': 'application/json' };",
    "  await api('/swarms/' + encodeURIComponent(selectedSwarmId) + '/scale', {",
    "    method: 'POST', headers: hdrs, body: JSON.stringify({ delta: 8 })",
    "  });",
    "  await refreshAll();",
    "});",
    "document.getElementById('btn-halt').addEventListener('click', async () => {",
    "  if (!selectedSwarmId) return;",
    "  const hdrs = { 'content-type': 'application/json' };",
    "  await api('/swarms/' + encodeURIComponent(selectedSwarmId) + '/halt', {",
    "    method: 'POST', headers: hdrs, body: JSON.stringify({ reason: 'cockpit halt' })",
    "  });",
    "  await refreshAll();",
    "});",
    "document.getElementById('btn-steer').addEventListener('click', async () => {",
    "  if (!selectedSwarmId) return;",
    "  const input = document.getElementById('steer-input');",
    "  if (!input.value.trim()) return;",
    "  await api('/swarms/' + encodeURIComponent(selectedSwarmId) + '/steer', {",
    "    method: 'POST', headers: {'content-type':'application/json'},",
    "    body: JSON.stringify({ message: input.value.trim() }) });",
    "  input.value = '';",
    "  await refreshAll();",
    "});",
    "connectSse();",
    "void refreshAll();",
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * Unified local Omega Swarm Fabric daemon hosting REST, Push SSE, Streamable HTTP MCP,
 * Live P2P Federation, and the Omega Console-styled Cockpit UI on one disk-persisted runtime.
 */
export class LiveSwarmServeDaemon {
  public readonly host: string;
  public readonly repoDir: string;
  public readonly stateDir: string;
  public readonly clusterId: string;
  public readonly stateStore: FileSwarmStateStore;
  public readonly engine: FractalSwarmEngine;
  public readonly projection: SwarmProjectionEngine;
  public readonly mcpServer: SwarmMcpServer;
  public readonly mcpAdapter: SwarmMcpRuntimeAdapter;
  public readonly workerRunner: SwarmWorkerRunner;
  public readonly federationNode: LiveSwarmFederationNode;

  private readonly requestedPort: number;
  private readonly bearerCredential?: string;
  private readonly allowExec: boolean;
  private readonly signingSecret: string;
  private readonly sessionCookieSecret: string;
  private readonly remoteNodeProvider: RemoteNodeProvider;
  private readonly sseSubscribers = new Map<string, SseSubscriber>();
  private readonly mcpSessions = new Map<string, LiveMcpSessionInfo>();
  private readonly recentMcpActivity: LiveMcpActivityEvent[] = [];
  private readonly merkleRootsBySwarm = new Map<string, string>();
  private readonly verifierLeavesBySwarm = new Map<string, VerifierLeafReceipt[]>();
  private readonly persistedMemoryLessons: PersistedMemoryLesson[] = [];
  private readonly persistedTimeMachineEvents: PersistedTimeMachineEvent[] = [];

  private server: Server | undefined;
  private boundPort = 0;
  private boundUrl: string | undefined;
  private federationUrl: string | undefined;
  private unsubscribeBoard: (() => void) | undefined;

  constructor(options: LiveSwarmServeOptions = {}) {
    this.host = ownField(options, "host") ?? DEFAULT_HOST;
    this.requestedPort = ownField(options, "port") ?? DEFAULT_PORT;
    this.repoDir = ownField(options, "repoDir") ?? process.cwd();
    this.stateDir = ownField(options, "stateDir") ?? join(homedir(), ".omega", "swarms");
    this.clusterId = ownField(options, "clusterId") ?? `omega-local-${randomUUID().slice(0, 8)}`;

    const token = ownField(options, "authToken");
    if (token !== undefined) {
      if (token.trim().length === 0) {
        throw new TypeError("authToken must not be empty");
      }
      this.bearerCredential = token;
    }
    if (!LOOPBACK_HOSTS.has(this.host) && this.bearerCredential === undefined) {
      throw new TypeError(`Non-loopback host "${this.host}" requires a non-empty authToken`);
    }

    this.allowExec = ownField(options, "allowExec") === true;
    this.stateStore = new FileSwarmStateStore(this.stateDir);
    this.signingSecret = this.stateStore.getOrCreateSigningKey(ownField(options, "signingSecret"));
    this.sessionCookieSecret = createFederationSecret();
    this.engine = new FractalSwarmEngine();
    this.projection = new SwarmProjectionEngine(this.engine);
    this.remoteNodeProvider = new RemoteNodeProvider();
    const semanticLeases = new SemanticLeaseGraph();
    this.workerRunner = new SwarmWorkerRunner({
      engine: this.engine,
      semanticLeaseGraph: semanticLeases,
      remoteProvider: this.remoteNodeProvider,
      defaultRepoPath: this.repoDir,
    });

    const { server, adapter } = createSwarmMcpServer({
      engine: this.engine,
      projection: this.projection,
      semanticLeases,
      stateStore: this.stateStore,
      autoPersist: false,
      workerRunner: this.workerRunner,
      signingSecret: this.signingSecret,
      allowExec: this.allowExec,
      allowedRepoRoots: [this.repoDir],
      verifierLeavesBySwarm: this.verifierLeavesBySwarm,
      memoryLessons: this.persistedMemoryLessons,
      timeMachineEvents: this.persistedTimeMachineEvents,
    });
    this.mcpServer = server;
    this.mcpAdapter = adapter;

    const fedBearer = ownField(options, "federationToken") ?? createFederationSecret();
    const fedHmac = ownField(options, "federationHmacSecret") ?? createFederationSecret();
    this.federationNode = new LiveSwarmFederationNode({
      clusterId: this.clusterId,
      region: "local",
      arch: process.arch,
      host: this.host,
      port: ownField(options, "federationPort") ?? 0,
      bearerToken: fedBearer,
      hmacSecret: fedHmac,
      capabilityBroker: this.mcpAdapter.capabilityBroker,
      getLocalMetrics: (): LocalClusterMetrics => this.collectLocalClusterMetrics(),
      onLocalHalt: (reason: string) => {
        for (const swarm of this.engine.listSwarms()) {
          if (swarm.state !== "halted") {
            this.engine.halt(swarm.id, reason);
            this.emitSse("halt", { swarmId: swarm.id, reason, state: "halted" }, swarm.id);
          }
        }
        this.persistMutation("federation.halt", { reason });
      },
    });
    this.mcpAdapter.attachFederationNode(this.federationNode);
  }

  getUrl(): string {
    if (this.boundUrl === undefined) {
      throw new Error("LiveSwarmServeDaemon is not started");
    }
    return this.boundUrl;
  }

  getPort(): number {
    return this.boundPort;
  }

  getFederationUrl(): string | undefined {
    return this.federationUrl;
  }

  /**
   * Restore persisted state from disk, wire live board subscriptions, start the federation node,
   * and listen for HTTP + SSE + MCP traffic.
   */
  async start(): Promise<{
    readonly url: string;
    readonly port: number;
    readonly mcpUrl: string;
    readonly fabricUrl: string;
    readonly federationUrl: string;
    readonly restoredSwarms: number;
  }> {
    if (this.server !== undefined && this.boundUrl !== undefined) {
      return {
        url: this.boundUrl,
        port: this.boundPort,
        mcpUrl: `${this.boundUrl}/mcp`,
        fabricUrl: `${this.boundUrl}/workspace/swarms/fabric`,
        federationUrl: this.federationUrl ?? "",
        restoredSwarms: this.engine.listSwarms().length,
      };
    }

    const restored = await this.stateStore.restoreIntoEngine(this.engine, this.signingSecret);
    for (const [sid, root] of restored.merkleRootsBySwarm.entries()) {
      this.merkleRootsBySwarm.set(sid, root);
    }
    for (const [sid, leaves] of restored.verifierLeavesBySwarm.entries()) {
      this.verifierLeavesBySwarm.set(sid, [...leaves]);
    }
    this.persistedMemoryLessons.push(...restored.memoryLessons);
    this.persistedTimeMachineEvents.push(...restored.timeMachineEvents);
    if (restored.genome !== undefined) {
      this.mcpAdapter.setGenome(restored.genome);
    }
    this.mcpAdapter.setTimeMachine(restored.timeMachine);
    for (const node of this.engine.compute.listNodes()) {
      const ep = ownField(node, "endpointUrl");
      if (ep !== undefined) {
        this.remoteNodeProvider.setNodeEndpoint(node.nodeId, ep);
      }
    }

    // Push every scoped board message live onto SSE subscribers.
    this.unsubscribeBoard = this.engine.board.subscribeAll((message: BoardMessage) => {
      this.emitSse("board", message, message.swarmId);
    });

    try {
      this.federationUrl = await this.federationNode.start();

      const srv = createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          const status = statusCodeForError(err);
          if (!res.headersSent) {
            sendJson(res, status, { error: safeErrorLabel(status) });
          } else if (!res.writableEnded) {
            res.destroy();
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(this.requestedPort, this.host, () => {
          srv.off("error", reject);
          resolve();
        });
      });

      const addr = srv.address() as AddressInfo | null;
      if (addr === null) {
        srv.close();
        throw new Error("failed to resolve LiveSwarmServeDaemon bound address");
      }
      this.server = srv;
      this.boundPort = addr.port;
      const formattedHost = this.host.includes(":") ? `[${this.host}]` : this.host;
      this.boundUrl = `http://${formattedHost}:${addr.port}`;
    } catch (err) {
      this.unsubscribeBoard?.();
      this.unsubscribeBoard = undefined;
      await this.federationNode.stop().catch(() => {});
      throw err;
    }

    return {
      url: this.boundUrl,
      port: this.boundPort,
      mcpUrl: `${this.boundUrl}/mcp`,
      fabricUrl: `${this.boundUrl}/workspace/swarms/fabric`,
      federationUrl: this.federationUrl,
      restoredSwarms: restored.swarmCount,
    };
  }

  /**
   * Flush an atomic state snapshot to disk, close all SSE streams, stop federation, and stop HTTP.
   */
  async stop(): Promise<void> {
    try {
      this.saveStateSnapshot();
    } finally {
      this.unsubscribeBoard?.();
      this.unsubscribeBoard = undefined;

      for (const sub of this.sseSubscribers.values()) {
        if (!sub.res.writableEnded) {
          sub.res.end();
        }
      }
      this.sseSubscribers.clear();

      await this.federationNode.stop().catch(() => {});

      const srv = this.server;
      this.server = undefined;
      this.boundUrl = undefined;
      this.boundPort = 0;
      if (srv !== undefined) {
        await new Promise<void>((resolve) => {
          srv.close(() => resolve());
        });
      }
    }
  }

  private collectLocalClusterMetrics(): LocalClusterMetrics {
    let totalNodes = 0;
    let activeNodes = 0;
    let completedNodes = 0;
    let budgetSpent = 0n;
    let budgetCap = 0n;
    const roots: string[] = [];

    for (const swarm of this.engine.listSwarms()) {
      const rootInfo = this.engine.getRootRollup(swarm.id);
      totalNodes += rootInfo.totalNodes;
      activeNodes += rootInfo.rollup.activeDescendants + (rootInfo.rootState === "running" ? 1 : 0);
      completedNodes +=
        rootInfo.rollup.completedDescendants + (rootInfo.rootState === "completed" ? 1 : 0);
      const acct = this.engine.budget.getAccount(swarm.rootNodeId);
      if (acct !== undefined) {
        const treeSum = this.engine.budget.getTreeSummary(swarm.rootNodeId);
        budgetSpent += treeSum.totalSpentMicroUsd;
        budgetCap += treeSum.totalAllocatedMicroUsd;
      }
      roots.push(this.getOrComputeMerkleRoot(swarm.id).merkleRoot);
    }

    return {
      totalNodes,
      activeNodes,
      completedNodes,
      budgetSpentMicroUsd: budgetSpent,
      budgetCapMicroUsd: budgetCap,
      merkleRoots: roots,
    };
  }

  private getOrComputeMerkleRoot(swarmId: string): {
    readonly merkleRoot: string;
    readonly leafCount: number;
    readonly acceptedForMerge: boolean;
    readonly proofCoveragePct: number;
  } {
    const proofs = this.engine.verifier.listProofs(swarmId, 1_000);
    const leaves: VerifierLeafReceipt[] = [...(this.verifierLeavesBySwarm.get(swarmId) ?? [])];
    if (leaves.length === 0) {
      for (const pack of proofs) {
        leaves.push({
          receiptId: pack.proofId,
          nodeId: pack.taskId,
          authorId: pack.writerNodeId,
          verifierId: pack.verifierNodeId,
          passed: pack.checks.length > 0 && pack.checks.every((c) => c.passed),
          strongVerified: pack.checks.some((c) => c.strong && c.passed),
          strongChecksExpected: pack.checks.some((c) => c.strong),
          diffDigest: pack.sealSha256,
          testDigest: pack.sealSha256,
          costMicroUsd: 0n,
          summary: `proof ${pack.proofId}`,
        });
      }
    }
    const envelope = MerkleProofEnvelope.build(swarmId, leaves);
    const card = envelope.sealProofCard({ signingKey: this.signingSecret });
    this.merkleRootsBySwarm.set(swarmId, envelope.merkleRoot);
    return {
      merkleRoot: envelope.merkleRoot,
      leafCount: envelope.leafCount,
      acceptedForMerge: card.acceptedForMerge,
      proofCoveragePct: card.proofCoveragePct,
    };
  }

  private saveStateSnapshot(): void {
    this.stateStore.saveSnapshot({
      engine: this.engine,
      genome: this.mcpAdapter.genome,
      verifierLeavesBySwarm: this.verifierLeavesBySwarm,
      memoryLessons: this.persistedMemoryLessons,
      timeMachineEvents: this.persistedTimeMachineEvents,
      signingKey: this.signingSecret,
    });
  }

  private persistMutation(
    eventType: string,
    payload: Readonly<Record<string, unknown>>,
    swarmId?: string,
  ): void {
    this.stateStore.appendWal(eventType, payload, swarmId);
    this.saveStateSnapshot();
  }

  private emitSse(eventName: string, data: unknown, swarmId?: string): void {
    const frame = `event: ${eventName}\ndata: ${safeJson(data)}\n\n`;
    for (const [subId, sub] of this.sseSubscribers.entries()) {
      if (sub.swarmId !== null && swarmId !== undefined && sub.swarmId !== swarmId) {
        continue;
      }
      if (sub.res.writableEnded || sub.res.writableLength > MAX_SSE_BUFFERED_BYTES) {
        this.sseSubscribers.delete(subId);
        if (!sub.res.writableEnded) sub.res.destroy();
        continue;
      }
      try {
        sub.res.write(frame);
      } catch {
        this.sseSubscribers.delete(subId);
      }
    }
  }

  private emitProjection(swarmId: string): void {
    if (this.engine.getSwarm(swarmId) === undefined) return;
    const zoom0 = this.projection.projectZoom0(swarmId);
    this.emitSse("projection", zoom0, swarmId);
  }

  private expectedSessionCookie(): string {
    return createHmac("sha256", this.sessionCookieSecret)
      .update(this.bearerCredential ?? "loopback", "utf8")
      .digest("hex");
  }

  private checkHostAndOrigin(req: IncomingMessage, res: ServerResponse): boolean {
    const hostHeader = firstHeader(req, "host");
    if (hostHeader !== undefined) {
      const trimmed = hostHeader.trim().toLowerCase();
      let parsedHost: URL;
      try {
        parsedHost = new URL(`http://${trimmed}`);
      } catch {
        sendJson(res, 400, { error: "Invalid Host header" });
        return false;
      }
      const reqHost =
        parsedHost.hostname.startsWith("[") && parsedHost.hostname.endsWith("]")
          ? parsedHost.hostname.slice(1, -1)
          : parsedHost.hostname;
      const bindHost = this.host.toLowerCase();
      const allowedHost = LOOPBACK_HOSTS.has(bindHost)
        ? LOOPBACK_HOSTS.has(reqHost)
        : reqHost === bindHost || bindHost === "0.0.0.0" || bindHost === "::";
      if (!allowedHost) {
        sendJson(res, 403, { error: "Host not allowed" });
        return false;
      }
      if (
        this.boundPort > 0 &&
        parsedHost.port.length > 0 &&
        Number(parsedHost.port) !== this.boundPort
      ) {
        sendJson(res, 403, { error: "Host port mismatch" });
        return false;
      }
    }

    const originHeader = firstHeader(req, "origin");
    if (originHeader !== undefined) {
      let parsedOrigin: URL;
      try {
        parsedOrigin = new URL(originHeader);
      } catch {
        sendJson(res, 403, { error: "Origin not allowed" });
        return false;
      }
      const originHost =
        parsedOrigin.hostname.startsWith("[") && parsedOrigin.hostname.endsWith("]")
          ? parsedOrigin.hostname.slice(1, -1).toLowerCase()
          : parsedOrigin.hostname.toLowerCase();
      const bindHost = this.host.toLowerCase();
      const originHostAllowed = LOOPBACK_HOSTS.has(bindHost)
        ? LOOPBACK_HOSTS.has(originHost)
        : originHost === bindHost || bindHost === "0.0.0.0" || bindHost === "::";
      const originPort =
        parsedOrigin.port.length > 0
          ? Number(parsedOrigin.port)
          : parsedOrigin.protocol === "https:"
            ? 443
            : 80;
      if (!originHostAllowed || (this.boundPort > 0 && originPort !== this.boundPort)) {
        sendJson(res, 403, { error: "Origin not allowed" });
        return false;
      }
    }
    return true;
  }

  private checkJsonContentType(req: IncomingMessage, res: ServerResponse): boolean {
    const contentType = (firstHeader(req, "content-type") ?? "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      sendJson(res, 415, { error: "Content-Type must be application/json" });
      return false;
    }
    return true;
  }

  private checkAuth(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.bearerCredential === undefined) return true;
    const authHeader = firstHeader(req, "authorization") ?? "";
    const prefix = "Bearer ";
    if (authHeader.startsWith(prefix)) {
      const candidate = authHeader.slice(prefix.length);
      if (constantTimeEquals(candidate, this.bearerCredential)) {
        return true;
      }
    }
    const cookieVal = extractCookieValue(firstHeader(req, "cookie"), SESSION_COOKIE_NAME);
    if (cookieVal !== undefined && constantTimeEquals(cookieVal, this.expectedSessionCookie())) {
      return true;
    }
    sendJson(res, 401, { error: "Unauthorized" });
    return false;
  }

  private openSseStream(req: IncomingMessage, res: ServerResponse, swarmId: string | null): void {
    if (this.sseSubscribers.size >= MAX_SSE_SUBSCRIBERS) {
      sendJson(res, 503, { error: "Too many active SSE subscribers" });
      return;
    }
    const subId = `sse_${randomUUID()}`;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(
      `event: ready\ndata: ${safeJson({
        protocol: SWARM_FABRIC_PROTOCOL,
        subscriberId: subId,
        swarmId,
        clusterId: this.clusterId,
      })}\n\n`,
    );
    if (swarmId !== null && this.engine.getSwarm(swarmId) !== undefined) {
      const z0 = this.projection.projectZoom0(swarmId);
      res.write(`event: projection\ndata: ${safeJson(z0)}\n\n`);
    }
    this.sseSubscribers.set(subId, { id: subId, swarmId, res });
    res.once("close", () => {
      this.sseSubscribers.delete(subId);
    });
  }

  private touchMcpSession(sessionId: string, rpcMethod: string, toolName?: string): void {
    const now = Date.now();
    for (const [id, info] of this.mcpSessions.entries()) {
      if (now - info.lastActivityMs > MCP_SESSION_IDLE_TTL_MS) {
        this.mcpSessions.delete(id);
      }
    }
    const existingSession = this.mcpSessions.get(sessionId);
    if (existingSession !== undefined) {
      existingSession.lastActivityMs = now;
      existingSession.requestCount += 1;
      existingSession.lastMethod = rpcMethod;
      if (toolName !== undefined) existingSession.lastTool = toolName;
      return;
    }
    if (this.mcpSessions.size >= MAX_MCP_SESSIONS) {
      const oldest = this.mcpSessions.keys().next().value;
      if (typeof oldest === "string") {
        this.mcpSessions.delete(oldest);
      }
    }
    this.mcpSessions.set(sessionId, {
      sessionId,
      connectedAtMs: now,
      lastActivityMs: now,
      requestCount: 1,
      lastMethod: rpcMethod,
      ...(toolName !== undefined ? { lastTool: toolName } : {}),
    });
  }

  private async handleMcpEndpoint(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
  ): Promise<void> {
    if (method === "DELETE") {
      const sessionId = firstHeader(req, "mcp-session-id");
      if (sessionId !== undefined) {
        this.mcpSessions.delete(sessionId);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET") {
      this.openSseStream(req, res, null);
      return;
    }

    if (method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    if (!this.checkJsonContentType(req, res)) return;

    const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
    if (!bodyRes.ok) {
      sendJson(res, bodyRes.code, { error: safeErrorLabel(bodyRes.code) });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRes.text);
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    if (Array.isArray(parsed) && parsed.length > MAX_MCP_BATCH_SIZE) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: `Batch size exceeds limit (${MAX_MCP_BATCH_SIZE})` },
      });
      return;
    }

    const sessionId = firstHeader(req, "mcp-session-id") ?? `mcp_${randomUUID()}`;
    const rpcMethod =
      isPlainRecord(parsed) && typeof parsed["method"] === "string" ? parsed["method"] : "batch";
    const singleToolName =
      isPlainRecord(parsed) &&
      rpcMethod === "tools/call" &&
      isPlainRecord(parsed["params"]) &&
      typeof parsed["params"]["name"] === "string"
        ? parsed["params"]["name"]
        : undefined;

    this.touchMcpSession(sessionId, rpcMethod, singleToolName);

    // Support both `swarm_spawn` / `swarm_post_message` aliases and canonical tool names cleanly.
    const normalizedRpc = this.normalizeMcpMessage(parsed);
    const t0 = performance.now();
    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });

    const rpcResponse = await this.handleNormalizedRpc(normalizedRpc, controller.signal);
    const durationMs = Number((performance.now() - t0).toFixed(2));
    const ok =
      rpcResponse === null ||
      (isRpcResponseList(rpcResponse)
        ? rpcResponse.every((r) => isRpcResponseOk(r))
        : isRpcResponseOk(rpcResponse));

    // Collect every called tool and touched swarm across single requests and JSON-RPC batches.
    const rpcItems: readonly unknown[] = Array.isArray(normalizedRpc)
      ? normalizedRpc
      : [normalizedRpc];
    const respItems: readonly (JsonRpcResponse | null)[] =
      rpcResponse === null ? [] : isRpcResponseList(rpcResponse) ? rpcResponse : [rpcResponse];
    const mutatingTools: string[] = [];
    const touchedSwarmIds = new Set<string>();
    const haltedSwarmIds = new Set<string>();

    for (let i = 0; i < rpcItems.length; i += 1) {
      const item = rpcItems[i];
      const itemResp = respItems[i] ?? null;
      const itemTool =
        isPlainRecord(item) &&
        item["method"] === "tools/call" &&
        isPlainRecord(item["params"]) &&
        typeof item["params"]["name"] === "string"
          ? item["params"]["name"]
          : undefined;
      const sid = this.extractTouchedSwarmId(item, itemResp);
      if (sid !== undefined) touchedSwarmIds.add(sid);
      if (itemTool !== undefined && !READ_ONLY_MCP_TOOLS.has(itemTool)) {
        mutatingTools.push(itemTool);
        if (itemTool === "swarm_halt" && sid !== undefined) {
          haltedSwarmIds.add(sid);
        }
      }
    }

    const firstToolName = singleToolName ?? mutatingTools[0];
    const firstTouched = touchedSwarmIds.values().next().value;
    const activity: LiveMcpActivityEvent = {
      activityId: `act_${randomUUID()}`,
      sessionId,
      method: rpcMethod,
      ...(firstToolName !== undefined ? { toolName: firstToolName } : {}),
      ok,
      durationMs,
      timestampMs: Date.now(),
    };
    this.recentMcpActivity.push(activity);
    if (this.recentMcpActivity.length > 100) {
      this.recentMcpActivity.shift();
    }

    if (mutatingTools.length > 0) {
      this.persistMutation(
        "mcp.tool_call",
        { tools: mutatingTools, sessionId, ok },
        typeof firstTouched === "string" ? firstTouched : undefined,
      );
      if (touchedSwarmIds.size > 0) {
        for (const sid of touchedSwarmIds) {
          this.emitProjection(sid);
        }
      } else {
        for (const s of this.engine.listSwarms()) {
          this.emitProjection(s.id);
        }
      }
      for (const sid of haltedSwarmIds) {
        this.emitSse("halt", { swarmId: sid, source: "mcp" }, sid);
      }
    }
    this.emitSse(
      "mcp.activity",
      activity,
      typeof firstTouched === "string" ? firstTouched : undefined,
    );

    const headers: Record<string, string> = {
      "mcp-session-id": sessionId,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    if (rpcResponse === null) {
      res.writeHead(202, headers);
      res.end();
      return;
    }
    sendJson(res, 200, rpcResponse, headers);
  }

  private normalizeMcpMessage(raw: unknown): unknown {
    if (Array.isArray(raw)) {
      return raw.map((item) => this.normalizeMcpMessage(item));
    }
    if (!isPlainRecord(raw)) return raw;
    if (raw["method"] !== "tools/call" || !isPlainRecord(raw["params"])) return raw;

    const params = raw["params"];
    const name = ownField(params, "name");
    const rawArgsValue = ownField(params, "arguments");
    const rawArgs = isPlainRecord(rawArgsValue) ? { ...rawArgsValue } : {};

    if (name === "swarm_spawn") {
      return {
        ...raw,
        params: {
          ...params,
          name: "swarm_expand",
          arguments: {
            ...rawArgs,
            count: typeof rawArgs["count"] === "number" ? rawArgs["count"] : 1,
          },
        },
      };
    }
    if (name === "swarm_post_message") {
      const sender =
        typeof rawArgs["sender"] === "string"
          ? rawArgs["sender"]
          : typeof rawArgs["authorNodeId"] === "string"
            ? rawArgs["authorNodeId"]
            : typeof rawArgs["author"] === "string"
              ? rawArgs["author"]
              : "mcp-client";
      const squadId =
        typeof rawArgs["squadId"] === "string"
          ? rawArgs["squadId"]
          : typeof rawArgs["scopeNodeId"] === "string"
            ? rawArgs["scopeNodeId"]
            : undefined;
      return {
        ...raw,
        params: {
          ...params,
          name: "swarm_board_post",
          arguments: {
            ...rawArgs,
            text:
              typeof rawArgs["text"] === "string"
                ? rawArgs["text"]
                : typeof rawArgs["message"] === "string"
                  ? rawArgs["message"]
                  : "",
            sender,
            ...(squadId !== undefined ? { squadId } : {}),
          },
        },
      };
    }
    if (name === "swarm_verify") {
      const authorId =
        typeof rawArgs["authorId"] === "string"
          ? rawArgs["authorId"]
          : typeof rawArgs["writerNodeId"] === "string"
            ? rawArgs["writerNodeId"]
            : undefined;
      const verifierId =
        typeof rawArgs["verifierId"] === "string"
          ? rawArgs["verifierId"]
          : typeof rawArgs["verifierNodeId"] === "string"
            ? rawArgs["verifierNodeId"]
            : undefined;
      return {
        ...raw,
        params: {
          ...params,
          name: "swarm_verify",
          arguments: {
            ...rawArgs,
            ...(authorId !== undefined ? { authorId } : {}),
            ...(verifierId !== undefined ? { verifierId } : {}),
          },
        },
      };
    }
    if (name === "swarm_federation_status") {
      return { ...raw, params: { ...params, name: "swarm_federation_status" } };
    }
    return raw;
  }

  private async handleNormalizedRpc(
    message: unknown,
    signal: AbortSignal,
  ): Promise<JsonRpcResponse | readonly JsonRpcResponse[] | null> {
    if (Array.isArray(message)) {
      if (message.length === 0) {
        return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Empty batch" } };
      }
      const out: JsonRpcResponse[] = [];
      for (const item of message) {
        const res = await this.mcpServer.handleMessage(item, signal);
        if (res !== null) out.push(res);
      }
      return out.length > 0 ? out : null;
    }
    return this.mcpServer.handleMessage(message, signal);
  }

  private extractTouchedSwarmId(
    rpcMessage: unknown,
    rpcResponse: JsonRpcResponse | readonly JsonRpcResponse[] | null,
  ): string | undefined {
    if (isPlainRecord(rpcMessage)) {
      const rpcParams = ownField(rpcMessage, "params");
      if (isPlainRecord(rpcParams)) {
        const args = ownField(rpcParams, "arguments");
        if (isPlainRecord(args)) {
          const sid = ownField(args, "swarmId");
          if (typeof sid === "string") {
            return sid;
          }
        }
      }
    }
    if (
      rpcResponse !== null &&
      !isRpcResponseList(rpcResponse) &&
      isPlainRecord(rpcResponse.result)
    ) {
      const content = rpcResponse.result["content"];
      if (Array.isArray(content) && content.length > 0 && isPlainRecord(content[0])) {
        const text = content[0]["text"];
        if (typeof text === "string") {
          const parsed = parseJsonObject(text);
          if (parsed !== null && typeof parsed["swarmId"] === "string") {
            return parsed["swarmId"];
          }
        }
      }
    }
    return undefined;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = ownField(req, "url") ?? "/";
    if (rawUrl.startsWith("//")) {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }
    let requestUrl: URL;
    try {
      requestUrl = new URL(rawUrl, "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }
    const pathname = requestUrl.pathname;

    if (!this.checkHostAndOrigin(req, res)) return;

    // 1. Live Omega Console-Styled Cockpit UI.
    if (method === "GET" && (pathname === "/" || pathname === "/cockpit")) {
      sendHtml(
        res,
        renderConsoleCockpitHtml(
          this.clusterId,
          this.repoDir,
          this.bearerCredential !== undefined,
        ),
      );
      return;
    }

    // 2. Public health endpoints.
    if (
      method === "GET" &&
      (pathname === "/health" || pathname === "/workspace/swarms/fabric/health")
    ) {
      sendJson(res, 200, {
        protocol: SWARM_FABRIC_PROTOCOL,
        ok: true,
      });
      return;
    }

    // 2b. Session cookie login for token-authenticated Cockpit UI.
    if (method === "POST" && pathname === "/workspace/swarms/fabric/auth/session") {
      if (!this.checkJsonContentType(req, res)) return;
      const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.code, { error: safeErrorLabel(bodyRes.code) });
        return;
      }
      const body = parseJsonObject(bodyRes.text);
      if (body === null) {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const presented = readStr(body, "token") ?? "";
      if (
        this.bearerCredential !== undefined &&
        !constantTimeEquals(presented, this.bearerCredential)
      ) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      sendJson(
        res,
        200,
        { ok: true },
        {
          "set-cookie":
            `${SESSION_COOKIE_NAME}=${this.expectedSessionCookie()}; ` +
            "HttpOnly; SameSite=Strict; Path=/",
        },
      );
      return;
    }

    if (!this.checkAuth(req, res)) return;

    // 3. Streamable HTTP MCP endpoints (both `/mcp` and `/workspace/swarms/fabric/mcp`).
    if (pathname === "/mcp" || pathname === "/workspace/swarms/fabric/mcp") {
      await this.handleMcpEndpoint(req, res, method);
      return;
    }

    const fabricPrefix = "/workspace/swarms/fabric";
    if (!pathname.startsWith(fabricPrefix)) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const subPath = pathname.slice(fabricPrefix.length) || "/";

    if (method === "POST" && !this.checkJsonContentType(req, res)) return;

    // 4. Global SSE stream.
    if (method === "GET" && subPath === "/stream") {
      this.openSseStream(req, res, null);
      return;
    }

    // 5. MCP sessions, configs & live activity feed.
    if (method === "GET" && subPath === "/mcp/sessions") {
      sendJson(res, 200, {
        protocol: SWARM_FABRIC_PROTOCOL,
        sessions: [...this.mcpSessions.values()],
        recentActivity: [...this.recentMcpActivity],
      });
      return;
    }

    if (method === "GET" && subPath === "/mcp/configs") {
      const baseUrl = this.boundUrl ?? `http://${this.host}:${this.boundPort}`;
      sendJson(res, 200, {
        protocol: SWARM_FABRIC_PROTOCOL,
        configs: generateAllMcpClientConfigs({
          transport: "http",
          httpUrl: `${baseUrl}/mcp`,
        }),
      });
      return;
    }

    if (method === "GET" && subPath === "/orgs") {
      sendJson(res, 200, {
        protocol: SWARM_FABRIC_PROTOCOL,
        ...(this.mcpAdapter.listOrgBlueprints() as Readonly<Record<string, unknown>>),
      });
      return;
    }

    // 6. Live Federation rollup endpoint.
    if (method === "GET" && subPath === "/federation/rollup") {
      const rollup = await this.federationNode.getFederatedRollup();
      sendJson(res, 200, {
        protocol: SWARM_FABRIC_PROTOCOL,
        federationUrl: this.federationUrl,
        rollup,
      });
      return;
    }

    // 7. Compute nodes fleet routes.
    if (subPath === "/nodes" && method === "GET") {
      sendJson(res, 200, {
        protocol: SWARM_FABRIC_PROTOCOL,
        nodes: this.engine.compute.listNodes(),
        summary: this.engine.compute.getFleetSummary(),
      });
      return;
    }

    if (subPath === "/nodes/register" && method === "POST") {
      const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.code, { error: safeErrorLabel(bodyRes.code) });
        return;
      }
      const body = parseJsonObject(bodyRes.text);
      if (body === null) {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const registered = this.mcpAdapter.registerNode(body) as {
        readonly nodeId: string;
        readonly endpointUrl?: string;
      };
      const ep = ownField(registered, "endpointUrl");
      if (ep !== undefined) {
        this.remoteNodeProvider.setNodeEndpoint(registered.nodeId, ep);
      }
      this.persistMutation("node.registered", { node: registered });
      this.emitSse("node.update", { action: "registered", node: registered });
      sendJson(res, 201, { protocol: SWARM_FABRIC_PROTOCOL, node: registered });
      return;
    }

    const nodeSegments = subPath.split("/").filter((s) => s.length > 0);
    if (nodeSegments[0] === "nodes" && nodeSegments.length === 3) {
      const nodeId = safeDecodeSegment(nodeSegments[1] ?? "");
      const action = nodeSegments[2];
      if (nodeId === null) {
        sendJson(res, 400, { error: "Invalid node id" });
        return;
      }
      if (action === "heartbeat" && method === "POST") {
        const updated = this.engine.compute.heartbeat(nodeId);
        if (updated === undefined) {
          sendJson(res, 404, { error: "Compute node not found" });
          return;
        }
        this.emitSse("node.update", { action: "heartbeat", node: updated });
        sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, node: updated });
        return;
      }
      if (action === "exec" && method === "POST") {
        if (!this.allowExec) {
          sendJson(res, 403, {
            error: "Command execution disabled. Restart with --allow-exec to enable.",
          });
          return;
        }
        const registeredNode = this.engine.compute.listNodes().find((n) => n.nodeId === nodeId);
        if (registeredNode === undefined && nodeId !== "local-host") {
          sendJson(res, 404, { error: "Compute node not found" });
          return;
        }
        const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.code, { error: safeErrorLabel(bodyRes.code) });
          return;
        }
        const body = parseJsonObject(bodyRes.text);
        if (body === null) {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        const command = readStr(body, "command");
        if (command === undefined) {
          sendJson(res, 400, { error: "command is required" });
          return;
        }
        const rawArgs =
          Object.hasOwn(body, "args") && Array.isArray(body["args"]) ? body["args"] : [];
        const args = rawArgs.filter((a): a is string => typeof a === "string");
        const timeoutMs = Math.min(30_000, Math.max(500, readNum(body, "timeoutMs") ?? 10_000));
        const controller = new AbortController();
        res.once("close", () => {
          if (!res.writableFinished) controller.abort();
        });
        const remoteEndpoint =
          registeredNode !== undefined ? ownField(registeredNode, "endpointUrl") : undefined;
        if (remoteEndpoint !== undefined) {
          this.remoteNodeProvider.setNodeEndpoint(nodeId, remoteEndpoint);
          const remoteRes = await this.remoteNodeProvider.execute(
            {
              assignmentId: `exec_${randomUUID()}`,
              swarmNodeId: nodeId,
              computeNodeId: nodeId,
              provider: "remote-node",
              arch: registeredNode?.arch ?? "arm64",
              os: registeredNode?.os ?? "linux",
              sharing: registeredNode?.sharing ?? "shared-pool",
              worktree: "shared-readonly",
              assignedAtMs: Date.now(),
            },
            {
              assignmentId: `exec_${randomUUID()}`,
              command,
              args,
              timeoutMs,
              signal: controller.signal,
            },
          );
          const result = {
            nodeId,
            exitCode: remoteRes.exitCode,
            stdout: remoteRes.stdout,
            stderr: remoteRes.stderr,
            durationMs: remoteRes.durationMs,
          };
          this.emitSse("node.update", { action: "exec", nodeId, exitCode: remoteRes.exitCode });
          sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result });
          return;
        }
        const localRes = await executeBoundedCommand({
          command,
          args,
          cwd: this.repoDir,
          timeoutMs,
          signal: controller.signal,
        });
        const result = {
          nodeId,
          exitCode: localRes.exitCode,
          stdout: localRes.stdout,
          stderr: localRes.stderr,
          durationMs: localRes.durationMs,
        };
        this.emitSse("node.update", { action: "exec", nodeId, exitCode: localRes.exitCode });
        sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result });
        return;
      }
    }

    // 8. Org blueprint launch route (`/orgs/:id/launch`).
    if (nodeSegments[0] === "orgs" && nodeSegments.length === 3 && nodeSegments[2] === "launch") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const orgId = safeDecodeSegment(nodeSegments[1] ?? "");
      if (orgId === null) {
        sendJson(res, 400, { error: "Invalid org blueprint id" });
        return;
      }
      const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.code, { error: safeErrorLabel(bodyRes.code) });
        return;
      }
      const body = parseJsonObject(bodyRes.text);
      if (body === null) {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      try {
        const launched = this.mcpAdapter.createSwarmFromOrg({ ...body, templateId: orgId }) as {
          readonly swarmId: string;
        };
        this.persistMutation("org.launched", { templateId: orgId }, launched.swarmId);
        this.emitProjection(launched.swarmId);
        sendJson(res, 201, { protocol: SWARM_FABRIC_PROTOCOL, ...launched });
      } catch {
        sendJson(res, 404, { error: "Unknown org blueprint template" });
      }
      return;
    }

    // 9. Swarms list / create routes (`/swarms`).
    if (subPath === "/swarms" && method === "GET") {
      sendJson(res, 200, {
        protocol: SWARM_FABRIC_PROTOCOL,
        swarms: this.engine.listSwarms().map((s) => ({
          ...s,
          swarmId: s.id,
          nodeCount: this.engine.getNodeCount(s.id),
          merkleRoot: this.getOrComputeMerkleRoot(s.id).merkleRoot,
        })),
      });
      return;
    }

    if (subPath === "/swarms" && method === "POST") {
      const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.code, { error: safeErrorLabel(bodyRes.code) });
        return;
      }
      const body = parseJsonObject(bodyRes.text);
      if (body === null) {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const created = this.mcpAdapter.createSwarm(body) as { readonly swarmId: string };
      const createdName = readStr(body, "name") ?? "swarm";
      this.persistMutation("swarm.created", { name: createdName }, created.swarmId);
      this.emitProjection(created.swarmId);
      sendJson(res, 201, { protocol: SWARM_FABRIC_PROTOCOL, ...created });
      return;
    }

    // 10. Per-swarm routes (`/swarms/:id/...`).
    if (nodeSegments[0] === "swarms" && nodeSegments.length >= 2) {
      const swarmId = safeDecodeSegment(nodeSegments[1] ?? "");
      if (swarmId === null) {
        sendJson(res, 400, { error: "Invalid swarm id" });
        return;
      }
      const swarm = this.engine.getSwarm(swarmId);
      if (swarm === undefined) {
        sendJson(res, 404, { error: "Swarm not found" });
        return;
      }

      const action = nodeSegments[2];
      if (action === "stream" && method === "GET") {
        this.openSseStream(req, res, swarmId);
        return;
      }

      if (action === "tree" && method === "GET") {
        const zoom = Number(requestUrl.searchParams.get("zoom") ?? "1");
        const parentId = requestUrl.searchParams.get("parentId") ?? undefined;
        const limit = Number(requestUrl.searchParams.get("limit") ?? "50");
        if (zoom === 0) {
          sendJson(res, 200, this.projection.projectZoom0(swarmId));
          return;
        }
        if (zoom === 2) {
          const scopeNodeId = parentId ?? swarm.rootNodeId;
          sendJson(res, 200, this.projection.projectZoom2(swarmId, { scopeNodeId, limit }));
          return;
        }
        sendJson(
          res,
          200,
          this.projection.projectZoom1(swarmId, {
            ...(parentId !== undefined ? { parentId } : {}),
            limit: Number.isFinite(limit) ? limit : 50,
          }),
        );
        return;
      }

      if ((action === "board" || action === "messages") && method === "GET") {
        const scopeNodeId = requestUrl.searchParams.get("scopeNodeId") ?? swarm.rootNodeId;
        const since = Number(requestUrl.searchParams.get("since") ?? "0");
        const messages = this.engine.board.read(swarmId, scopeNodeId, {
          since: Number.isFinite(since) ? since : 0,
          limit: 200,
        });
        sendJson(res, 200, {
          protocol: SWARM_FABRIC_PROTOCOL,
          swarmId,
          scopeNodeId,
          latestSeq: this.engine.board.latestSeq(swarmId, scopeNodeId),
          messages,
        });
        return;
      }

      if ((action === "board" || action === "messages") && method === "POST") {
        const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.code, { error: safeErrorLabel(bodyRes.code) });
          return;
        }
        const body = parseJsonObject(bodyRes.text);
        if (body === null) {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        const text = readStr(body, "text") ?? readStr(body, "message");
        if (text === undefined) {
          sendJson(res, 400, { error: "text is required" });
          return;
        }
        const msg = this.engine.board.post({
          swarmId,
          scopeNodeId: readStr(body, "scopeNodeId") ?? swarm.rootNodeId,
          authorNodeId: readStr(body, "authorNodeId") ?? "operator",
          text,
        });
        this.persistMutation("board.posted", { seq: msg.seq }, swarmId);
        sendJson(res, 201, { protocol: SWARM_FABRIC_PROTOCOL, message: msg });
        return;
      }

      if (action === "merkle-proof" && method === "GET") {
        const proofSummary = this.getOrComputeMerkleRoot(swarmId);
        sendJson(res, 200, {
          protocol: SWARM_FABRIC_PROTOCOL,
          swarmId,
          ...proofSummary,
        });
        return;
      }

      if (method === "POST" && action !== undefined) {
        const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.code, { error: safeErrorLabel(bodyRes.code) });
          return;
        }
        const body = parseJsonObject(bodyRes.text);
        if (body === null) {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        await this.handleSwarmMutation(swarmId, action, body, res);
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  }

  private async handleSwarmMutation(
    swarmId: string,
    action: string,
    body: Readonly<Record<string, unknown>>,
    res: ServerResponse,
  ): Promise<void> {
    if (action === "scale") {
      const current = this.engine.getNodeCount(swarmId);
      const requested =
        readNum(body, "targetNodes") ??
        readNum(body, "targetAgents") ??
        current + Math.max(1, readNum(body, "delta") ?? 4);
      const targetNodes = Math.max(1, Math.floor(requested));
      if (targetNodes > MAX_SCALE_TARGET_NODES) {
        sendJson(res, 400, { error: "Requested target node count exceeds ceiling" });
        return;
      }
      if (ownField(body, "dryRun") === true) {
        sendJson(res, 200, {
          protocol: SWARM_FABRIC_PROTOCOL,
          dryRun: true,
          previousNodes: current,
          targetNodes,
        });
        return;
      }
      const scaled = this.mcpAdapter.scaleSwarm({ swarmId, targetNodes });
      this.persistMutation("swarm.scaled", { targetNodes }, swarmId);
      this.emitProjection(swarmId);
      sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result: scaled });
      return;
    }

    if (action === "steer") {
      const message = readStr(body, "message") ?? readStr(body, "text");
      if (message === undefined) {
        sendJson(res, 400, { error: "message is required" });
        return;
      }
      const steered = this.mcpAdapter.steerSwarm({
        swarmId,
        targetNodeId: readStr(body, "targetNodeId") ?? this.engine.getSwarm(swarmId)?.rootNodeId,
        directive: message,
      });
      this.persistMutation("swarm.steered", { message }, swarmId);
      this.emitProjection(swarmId);
      sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result: steered });
      return;
    }

    if (action === "pause") {
      const paused = this.mcpAdapter.pauseSwarm({ swarmId });
      this.persistMutation("swarm.paused", {}, swarmId);
      this.emitProjection(swarmId);
      sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result: paused });
      return;
    }

    if (action === "resume") {
      const resumed = this.mcpAdapter.resumeSwarm({ swarmId });
      this.persistMutation("swarm.resumed", {}, swarmId);
      this.emitProjection(swarmId);
      sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result: resumed });
      return;
    }

    if (action === "halt") {
      const reason = readStr(body, "reason") ?? "operator halt";
      const halted = this.mcpAdapter.haltSwarm({ swarmId, reason });
      this.persistMutation("swarm.halted", { reason }, swarmId);
      this.emitSse("halt", { swarmId, reason, state: "halted" as SwarmNodeState }, swarmId);
      this.emitProjection(swarmId);
      sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result: halted });
      return;
    }

    if (action === "fork") {
      const forked = this.mcpAdapter.forkAt({ ...body, swarmId });
      this.persistMutation("swarm.forked", { swarmId }, swarmId);
      this.emitProjection(swarmId);
      sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result: forked });
      return;
    }

    if (action === "evolve") {
      const evolved = this.mcpAdapter.evolveGenome({ ...body, swarmId });
      this.persistMutation("swarm.evolved", { swarmId }, swarmId);
      this.emitProjection(swarmId);
      sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result: evolved });
      return;
    }

    if (action === "race") {
      const raced = await this.mcpAdapter.raceSpeculative({ ...body, swarmId });
      this.persistMutation("swarm.raced", { swarmId }, swarmId);
      this.emitProjection(swarmId);
      sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result: raced });
      return;
    }

    sendJson(res, 404, { error: "Unknown swarm action" });
  }
}

/**
 * Convenience helper booting a `LiveSwarmServeDaemon` and returning the active daemon + endpoints.
 */
export async function startLiveSwarmServer(options: LiveSwarmServeOptions = {}): Promise<{
  readonly daemon: LiveSwarmServeDaemon;
  readonly url: string;
  readonly port: number;
  readonly mcpUrl: string;
  readonly fabricUrl: string;
  readonly federationUrl: string;
  readonly restoredSwarms: number;
}> {
  const daemon = new LiveSwarmServeDaemon(options);
  const started = await daemon.start();
  return { daemon, ...started };
}
