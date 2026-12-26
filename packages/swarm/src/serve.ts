/**
 * Live local Omega Swarm Fabric + Push SSE + 35-Tool Streamable HTTP MCP + Federation +
 * Omega Console-Styled Cockpit Daemon (`LiveSwarmServeDaemon`).
 *
 * Powers `omega-swarm serve [--repo .] [--port 4319] [--state-dir ~/.omega/swarms] [--token ...]`.
 * All 5 planes share the exact same disk-persisted `FractalSwarmEngine` and live SSE event bus.
 */

import { execFile } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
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

const execFileAsync = promisify(execFile);

export const SWARM_FABRIC_PROTOCOL = "omega-swarm-fabric/v1" as const;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4319;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export interface LiveSwarmServeOptions {
  readonly host?: string;
  readonly port?: number;
  readonly repoDir?: string;
  readonly stateDir?: string;
  readonly authToken?: string;
  readonly allowExec?: boolean;
  readonly clusterId?: string;
  readonly federationPort?: number;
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
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": String(Buffer.byteLength(html, "utf8")),
    "cache-control": "no-store",
  });
  res.end(html);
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

function renderConsoleCockpitHtml(clusterId: string, repoDir: string): string {
  const safeCluster = clusterId.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const safeRepo = repoDir.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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
    "  --accent: #1d4ed8; --accent-soft: #eff6ff; --ok: #15803d;",
    "  --warn: #b45309; --err: #b91c1c; --mono: ui-monospace, SFMono-Regular, Menlo, monospace;",
    "  --sans: -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', sans-serif;",
    "}",
    "@media (prefers-color-scheme: dark) {",
    "  :root {",
    "    --bg: #111112; --surface: #18181b; --surface-muted: #202024;",
    "    --border: #2c2c31; --text: #f4f4f5; --text-muted: #a1a1aa;",
    "    --accent: #60a5fa; --accent-soft: #172554; --ok: #4ade80;",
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
    ".row { display: flex; justify-content: space-between; align-items: center; gap: 8px;",
    "  padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; }",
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
    "const mcpEvents = [];",
    "const esc = (s) => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');",
    "async function api(path, opts) {",
    "  const r = await fetch(API + path, opts);",
    "  return r.json();",
    "}",
    "async function refreshAll() {",
    "  const [swarmsRes, nodesRes, mcpRes] = await Promise.all([",
    "    api('/swarms'), api('/nodes'), api('/mcp/sessions')",
    "  ]);",
    "  const swarms = swarmsRes.swarms || [];",
    "  if (!selectedSwarmId && swarms.length > 0) selectedSwarmId = swarms[0].id;",
    "  document.getElementById('swarm-list').innerHTML = swarms.map((s) =>",
    "    `<div class=\"row ${s.id === selectedSwarmId ? 'active' : ''}\"` +",
    "    ` onclick=\"selectSwarm('${esc(s.id)}')\">` +",
    '    `<span><strong>${esc(s.label)}</strong><div class="meta">${esc(s.id)}</div></span>` +',
    '    `<span class="pill">${esc(s.state)}</span></div>`',
    "  ).join('') || '<div class=\"meta\">No swarms yet. Click + New Mission.</div>';",
    "  const nodes = nodesRes.nodes || [];",
    "  document.getElementById('node-list').innerHTML = nodes.map((n) =>",
    '    `<div class="msg mono">${esc(n.label)} (${esc(n.arch)}/${esc(n.os)})` +',
    "    ` · ${esc(n.provider)}</div>`",
    "  ).join('') || '<div class=\"meta\">No remote nodes registered.</div>';",
    "  if (selectedSwarmId) await refreshSelected(selectedSwarmId);",
    "  renderMcp(mcpRes.recentActivity || mcpEvents);",
    "}",
    "async function refreshSelected(id) {",
    "  const [treeRes, boardRes, proofRes] = await Promise.all([",
    "    api('/swarms/' + encodeURIComponent(id) + '/tree?zoom=1&limit=25'),",
    "    api('/swarms/' + encodeURIComponent(id) + '/board'),",
    "    api('/swarms/' + encodeURIComponent(id) + '/merkle-proof')",
    "  ]);",
    "  const sum = treeRes.summary || {};",
    "  document.getElementById('zoom0-stats').innerHTML = [",
    "    ['Nodes', sum.totalNodes ?? 0],",
    "    ['Active', sum.activeNodes ?? 0],",
    "    ['Proof %', Math.round((sum.proofPassRate ?? 1) * 100) + '%'],",
    "    ['Spent $', (Number(sum.budgetSpentMicroUsd || 0) / 1e6).toFixed(4)]",
    "  ].map(([k,v]) =>",
    '    `<div class="stat"><div class="k">${k}</div><div class="v">${esc(v)}</div></div>`',
    "  ).join('');",
    "  const items = treeRes.items || [];",
    "  document.getElementById('tree-list').innerHTML = items.map((n) =>",
    '    `<div class="row"><span>${esc(n.label)}` +',
    '    ` <span class="meta">(${esc(n.role)})</span></span>` +',
    '    `<span class="pill">${esc(n.state)}</span></div>`',
    "  ).join('') || '<div class=\"meta\">Root node has no expanded children yet.</div>';",
    "  const msgs = boardRes.messages || [];",
    "  document.getElementById('board-feed').innerHTML = msgs.slice(-20).map((m) =>",
    '    `<div class="msg"><strong>#${esc(m.seq)} ${esc(m.authorNodeId)}</strong>:` +',
    "    ` ${esc(m.text)}</div>`",
    "  ).join('') || '<div class=\"meta\">Board is quiet.</div>';",
    "  document.getElementById('merkle-box').textContent =",
    "    'root=' + (proofRes.merkleRoot || 'none') + ' leaves=' + (proofRes.leafCount ?? 0);",
    "}",
    "function renderMcp(list) {",
    "  const recent = (list || []).slice(-12).reverse();",
    "  document.getElementById('mcp-feed').innerHTML = recent.map((a) =>",
    '    `<div class="msg mono">${esc(a.toolName || a.method)}` +',
    "    ` · ${a.ok ? 'OK' : 'ERR'} · ${esc(a.durationMs)}ms</div>`",
    "  ).join('') || '<div class=\"meta\">Waiting for MCP clients...</div>';",
    "}",
    "window.selectSwarm = (id) => { selectedSwarmId = id; void refreshAll(); };",
    "document.getElementById('btn-new-mission').onclick = async () => {",
    "  const name = document.getElementById('mission-name').value || 'engineering-mission';",
    "  const hdrs = { 'content-type': 'application/json' };",
    "  const res = await api('/swarms', {",
    "    method: 'POST', headers: hdrs,",
    "    body: JSON.stringify({ name, objective: 'Run ' + name, initialWorkers: 4 })",
    "  });",
    "  if (res.swarmId) selectedSwarmId = res.swarmId;",
    "  await refreshAll();",
    "};",
    "document.getElementById('btn-scale').onclick = async () => {",
    "  if (!selectedSwarmId) return;",
    "  const hdrs = { 'content-type': 'application/json' };",
    "  await api('/swarms/' + encodeURIComponent(selectedSwarmId) + '/scale', {",
    "    method: 'POST', headers: hdrs, body: JSON.stringify({ delta: 8 })",
    "  });",
    "  await refreshAll();",
    "};",
    "document.getElementById('btn-halt').onclick = async () => {",
    "  if (!selectedSwarmId) return;",
    "  const hdrs = { 'content-type': 'application/json' };",
    "  await api('/swarms/' + encodeURIComponent(selectedSwarmId) + '/halt', {",
    "    method: 'POST', headers: hdrs, body: JSON.stringify({ reason: 'cockpit halt' })",
    "  });",
    "  await refreshAll();",
    "};",
    "document.getElementById('btn-steer').onclick = async () => {",
    "  if (!selectedSwarmId) return;",
    "  const input = document.getElementById('steer-input');",
    "  if (!input.value.trim()) return;",
    "  await api('/swarms/' + encodeURIComponent(selectedSwarmId) + '/steer', {",
    "    method: 'POST', headers: {'content-type':'application/json'},",
    "    body: JSON.stringify({ message: input.value.trim() }) });",
    "  input.value = '';",
    "  await refreshAll();",
    "};",
    "const es = new EventSource(API + '/stream');",
    "es.addEventListener('ready', () => {",
    "  const pill = document.getElementById('sse-pill');",
    "  pill.textContent = 'SSE live'; pill.className = 'pill ok';",
    "});",
    "for (const ev of ['projection', 'board', 'node.update', 'mcp.activity', 'halt']) {",
    "  es.addEventListener(ev, () => { void refreshAll(); });",
    "}",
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

    this.signingSecret = ownField(options, "signingSecret") ?? `omega-serve-secret-${randomUUID()}`;
    this.allowExec = ownField(options, "allowExec") === true;
    this.stateStore = new FileSwarmStateStore(this.stateDir);
    this.engine = new FractalSwarmEngine();
    this.projection = new SwarmProjectionEngine(this.engine);
    const semanticLeases = new SemanticLeaseGraph();
    this.workerRunner = new SwarmWorkerRunner({
      engine: this.engine,
      semanticLeaseGraph: semanticLeases,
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
    });
    this.mcpServer = server;
    this.mcpAdapter = adapter;

    const fedSecret = this.bearerCredential ?? createFederationSecret();
    this.federationNode = new LiveSwarmFederationNode({
      clusterId: this.clusterId,
      region: "local",
      arch: process.arch,
      host: this.host,
      port: ownField(options, "federationPort") ?? 0,
      bearerToken: fedSecret,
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

    // Push every scoped board message live onto SSE subscribers.
    this.unsubscribeBoard = this.engine.board.subscribeAll((message: BoardMessage) => {
      this.emitSse("board", message, message.swarmId);
    });

    this.federationUrl = await this.federationNode.start();

    const srv = createServer((req, res) => {
      void this.handleRequest(req, res);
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
      throw new Error("failed to resolve LiveSwarmServeDaemon bound address");
    }
    this.server = srv;
    this.boundPort = addr.port;
    this.boundUrl = `http://${this.host}:${addr.port}`;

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
    this.saveStateSnapshot();
    this.unsubscribeBoard?.();
    this.unsubscribeBoard = undefined;

    for (const sub of this.sseSubscribers.values()) {
      if (!sub.res.writableEnded) {
        sub.res.end();
      }
    }
    this.sseSubscribers.clear();

    await this.federationNode.stop();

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
      if (sub.res.writableEnded) {
        this.sseSubscribers.delete(subId);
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

  private checkAuth(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.bearerCredential === undefined) return true;
    const authHeader = firstHeader(req, "authorization") ?? "";
    const prefix = "Bearer ";
    if (!authHeader.startsWith(prefix)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return false;
    }
    const candidate = authHeader.slice(prefix.length);
    if (!constantTimeEquals(candidate, this.bearerCredential)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return false;
    }
    return true;
  }

  private openSseStream(req: IncomingMessage, res: ServerResponse, swarmId: string | null): void {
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
    req.on("close", () => {
      this.sseSubscribers.delete(subId);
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

    const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
    if (!bodyRes.ok) {
      sendJson(res, bodyRes.code, { error: "Request body rejected" });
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

    const sessionId = firstHeader(req, "mcp-session-id") ?? `mcp_${randomUUID()}`;
    const rpcMethod =
      isPlainRecord(parsed) && typeof parsed["method"] === "string" ? parsed["method"] : "batch";
    const toolName =
      isPlainRecord(parsed) &&
      rpcMethod === "tools/call" &&
      isPlainRecord(parsed["params"]) &&
      typeof parsed["params"]["name"] === "string"
        ? parsed["params"]["name"]
        : undefined;

    const now = Date.now();
    const existingSession = this.mcpSessions.get(sessionId);
    if (existingSession !== undefined) {
      existingSession.lastActivityMs = now;
      existingSession.requestCount += 1;
      existingSession.lastMethod = rpcMethod;
      if (toolName !== undefined) existingSession.lastTool = toolName;
    } else {
      this.mcpSessions.set(sessionId, {
        sessionId,
        connectedAtMs: now,
        lastActivityMs: now,
        requestCount: 1,
        lastMethod: rpcMethod,
        ...(toolName !== undefined ? { lastTool: toolName } : {}),
      });
    }

    // Support both `swarm_spawn` / `swarm_post_message` aliases and canonical tool names cleanly.
    const normalizedRpc = this.normalizeMcpMessage(parsed);
    const t0 = performance.now();
    const controller = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    const rpcResponse = await this.handleNormalizedRpc(normalizedRpc, controller.signal);
    const durationMs = Number((performance.now() - t0).toFixed(2));
    const ok =
      rpcResponse === null ||
      (isRpcResponseList(rpcResponse)
        ? rpcResponse.every((r) => r.error === undefined)
        : rpcResponse.error === undefined);

    const activity: LiveMcpActivityEvent = {
      activityId: `act_${randomUUID()}`,
      sessionId,
      method: rpcMethod,
      ...(toolName !== undefined ? { toolName } : {}),
      ok,
      durationMs,
      timestampMs: Date.now(),
    };
    this.recentMcpActivity.push(activity);
    if (this.recentMcpActivity.length > 100) {
      this.recentMcpActivity.shift();
    }

    const touchedSwarmId = this.extractTouchedSwarmId(normalizedRpc, rpcResponse);
    if (toolName !== undefined) {
      this.persistMutation("mcp.tool_call", { toolName, sessionId, ok }, touchedSwarmId);
      if (touchedSwarmId !== undefined) {
        this.emitProjection(touchedSwarmId);
      } else {
        for (const s of this.engine.listSwarms()) {
          this.emitProjection(s.id);
        }
      }
      if (toolName === "swarm_halt" && touchedSwarmId !== undefined) {
        this.emitSse("halt", { swarmId: touchedSwarmId, source: "mcp" }, touchedSwarmId);
      }
    }
    this.emitSse("mcp.activity", activity, touchedSwarmId);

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
    const requestUrl = new URL(ownField(req, "url") ?? "/", "http://127.0.0.1");
    const pathname = requestUrl.pathname;

    // 1. Live Omega Console-Styled Cockpit UI.
    if (method === "GET" && (pathname === "/" || pathname === "/cockpit")) {
      sendHtml(res, renderConsoleCockpitHtml(this.clusterId, this.repoDir));
      return;
    }

    // 2. Public health endpoints.
    if (
      method === "GET" &&
      (pathname === "/health" || pathname === "/workspace/swarms/fabric/health")
    ) {
      const fleet = this.engine.compute.getFleetSummary();
      sendJson(res, 200, {
        protocol: SWARM_FABRIC_PROTOCOL,
        ok: true,
        clusterId: this.clusterId,
        swarmCount: this.engine.listSwarms().length,
        computeNodes: fleet.totalNodes,
        sseSubscribers: this.sseSubscribers.size,
        mcpSessions: this.mcpSessions.size,
      });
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

    // 4. Global SSE stream.
    if (method === "GET" && subPath === "/stream") {
      this.openSseStream(req, res, null);
      return;
    }

    // 5. MCP sessions & live activity feed.
    if (method === "GET" && subPath === "/mcp/sessions") {
      sendJson(res, 200, {
        protocol: SWARM_FABRIC_PROTOCOL,
        sessions: [...this.mcpSessions.values()],
        recentActivity: [...this.recentMcpActivity],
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
      const body = bodyRes.ok ? parseJsonObject(bodyRes.text) : null;
      if (body === null) {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const registered = this.mcpAdapter.registerNode(body);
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
        const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
        const body = bodyRes.ok ? parseJsonObject(bodyRes.text) : null;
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
        const t0 = performance.now();
        try {
          const out = await execFileAsync(command, args, { cwd: this.repoDir, timeout: timeoutMs });
          const result = {
            nodeId,
            exitCode: 0,
            stdout: out.stdout,
            stderr: out.stderr,
            durationMs: Number((performance.now() - t0).toFixed(2)),
          };
          this.emitSse("node.update", { action: "exec", nodeId, exitCode: 0 });
          sendJson(res, 200, { protocol: SWARM_FABRIC_PROTOCOL, result });
        } catch {
          sendJson(res, 200, {
            protocol: SWARM_FABRIC_PROTOCOL,
            result: {
              nodeId,
              exitCode: 1,
              stdout: "",
              stderr: "command execution failed",
              durationMs: Number((performance.now() - t0).toFixed(2)),
            },
          });
        }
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
      const body = bodyRes.ok ? parseJsonObject(bodyRes.text) : null;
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
          nodeCount: this.engine.getNodeCount(s.id),
          merkleRoot: this.getOrComputeMerkleRoot(s.id).merkleRoot,
        })),
      });
      return;
    }

    if (subPath === "/swarms" && method === "POST") {
      const bodyRes = await readRequestBody(req, MAX_BODY_BYTES);
      const body = bodyRes.ok ? parseJsonObject(bodyRes.text) : null;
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
        const body = bodyRes.ok ? parseJsonObject(bodyRes.text) : null;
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
        const body = bodyRes.ok ? parseJsonObject(bodyRes.text) : null;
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
      const targetNodes =
        readNum(body, "targetNodes") ?? current + Math.max(1, readNum(body, "delta") ?? 4);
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
