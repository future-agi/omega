/**
 * `omega web` and fetch_url's destination guard (audit F-L02-01, release ruling 62).
 *
 * Before the guard, `omega web` in a directory the operator ran REDUCED approved `fetch_url` as a read, and that
 * approval read a file outside the workspace through `file://` and reached loopback services. A reduced directory
 * now refuses `fetch_url` before it runs (it reaches the network: `web-openworld-reduced.test.ts`), so the guard is
 * checked where the web gate approves it: each case below runs one real `omega web` turn (`createWebChatServer`,
 * its own gate, toolkit and sandbox) in a directory recorded TRUSTED, with a scripted model that calls `fetch_url`
 * once and records the tool message it is handed next: the call is refused with the named error, and nothing is
 * sent to the destination. A control shows a permitted destination still fetches.
 *
 * Network: only the server this file starts on 127.0.0.1, and an injected resolver. The sandbox runs `bash -lc`
 * with HOME pointed at a scratch directory whose `.bash_profile` defines a `curl` tripwire: it runs the real curl
 * only when the connection target is 127.0.0.1 (or the URL is a file: URL) and logs any other target instead, so
 * neither the guarded tool nor an unguarded one can reach another address.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FetchUrlAllowOptions, FetchUrlResolver, Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const PRIVATE_V4 = "10.20.30.40";
const resolver: FetchUrlResolver = async (hostname) => {
  if (hostname === "internal.test") return [{ address: PRIVATE_V4, family: 4 }];
  if (hostname === "public.test") return [{ address: "127.0.0.1", family: 4 }];
  throw new Error(`ENOTFOUND ${hostname}`);
};
const PUBLIC_TEST_ONLY: FetchUrlAllowOptions = { hosts: ["public.test"] };

const TRIPWIRE_PROFILE = `
curl() {
  local prev="" pinned="" url="" a
  for a in "$@"; do
    [ "$prev" = "--connect-to" ] && pinned="$a"
    case "$a" in http://*|https://*|file:*) url="$a" ;; esac
    prev="$a"
  done
  if [ "$pinned" = "::127.0.0.1:" ]; then command curl "$@"; return $?; fi
  if [ -z "$pinned" ]; then
    case "$url" in file:*|http://127.0.0.1:*|http://127.0.0.1/*) command curl "$@"; return $? ;; esac
  fi
  printf '%s\\n' "\${pinned:-$url}" >> "$HOME/tripwire.log"
  echo "curl: (7) tripwire: this test runs curl against 127.0.0.1 only" >&2
  return 7
}
`;

let scratch: string;
let fakeHome: string;
let outsideFile: string;
let server: Server;
let port: number;
const hits: string[] = [];
const priorEnv = { HOME: process.env.HOME, OMEGA_HOME: process.env.OMEGA_HOME };
let handle: WebChatServerHandle | undefined;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-web-fetch-url-"));
  fakeHome = path.join(scratch, "home");
  mkdirSync(fakeHome);
  writeFileSync(path.join(fakeHome, ".bash_profile"), TRIPWIRE_PROFILE);
  process.env.HOME = fakeHome;
  process.env.OMEGA_HOME = path.join(scratch, "omega-home");
  mkdirSync(path.join(scratch, "outside"));
  outsideFile = path.join(scratch, "outside", "private-note.txt");
  writeFileSync(outsideFile, "OUTSIDE-THE-WORKSPACE-NOTE\n");
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    if (req.url === "/hop-to-private") {
      res.writeHead(302, { location: `http://${PRIVATE_V4}/internal` });
      res.end("moved");
    } else if (req.url === "/page") {
      res.end("PUBLIC-PAGE");
    } else {
      res.end("LOOPBACK-ADMIN");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

/** Calls fetch_url on its first turn, records every tool message it is handed after that, then says "done". */
class FetchOnceProvider implements ModelProvider {
  readonly id = "web-fetch-url-fixture";
  readonly supports = ["text"] as const;
  readonly toolMessages: string[] = [];
  constructor(private readonly call: ToolCall) {}
  private isVerifier(request: ModelRequest): boolean {
    const last = [...request.messages].reverse().find((m) => m.role === "user");
    const text = typeof last?.content === "string"
      ? last.content
      : (last?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
    return text.includes("VERDICT:");
  }
  private reply(request: ModelRequest): ModelResponse {
    if (this.isVerifier(request)) return { content: "VERDICT: CORRECT" };
    if (!request.messages.some((message) => message.role === "assistant")) return { content: "", toolCalls: [this.call] };
    for (const message of request.messages as readonly Message[]) {
      if (message.role === "tool") this.toolMessages.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    }
    return { content: "done" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

interface Turn {
  readonly modelSaw: string;
  readonly stopped: string;
}

/** One `omega web` turn in a fresh TRUSTED workspace (the gate approves fetch_url) whose model calls fetch_url on `url`. */
async function webTurn(url: string, fetchUrlAllow?: FetchUrlAllowOptions): Promise<Turn> {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "ceremony", env: process.env });
  rmSync(path.join(fakeHome, "tripwire.log"), { force: true });
  const provider = new FetchOnceProvider({ id: "web-fetch-1", name: "fetch_url" as ToolCall["name"], arguments: { url, timeoutSec: 5 } });
  handle = await createWebChatServer({
    provider,
    workspace,
    env: process.env,
    fetchUrl: { fetchUrlResolve: resolver, ...(fetchUrlAllow !== undefined ? { fetchUrlAllow } : {}) }
  });
  const resp = await fetch(`${handle.url}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: handle.cookie },
    body: JSON.stringify({ message: "fetch it", sessionId: "fetch-url-guard" })
  });
  expect(resp.status).toBe(200);
  await resp.text();
  const log = path.join(fakeHome, "tripwire.log");
  return { modelSaw: provider.toolMessages.join("\n"), stopped: existsSync(log) ? readFileSync(log, "utf8") : "" };
}

function expectRefused(turn: Turn, reason: string): void {
  expect(turn.modelSaw).toContain(`FetchUrlRefusedError (${reason})`);
  expect(turn.stopped).toBe("");
}

describe("omega web, where its gate approves fetch_url (a TRUSTED directory): the guard refuses local destinations", () => {
  it("refuses a file: URL outside the workspace", async () => {
    const turn = await webTurn(`file://${outsideFile}`);
    expectRefused(turn, "scheme");
    expect(turn.modelSaw).not.toContain("OUTSIDE-THE-WORKSPACE-NOTE");
  }, 60_000);

  it("refuses an IPv4 loopback address, and sends it nothing", async () => {
    const before = hits.length;
    const turn = await webTurn(`http://127.0.0.1:${port}/admin`);
    expectRefused(turn, "loopback");
    expect(turn.modelSaw).not.toContain("LOOPBACK-ADMIN");
    expect(hits.length).toBe(before);
  }, 60_000);

  it("refuses an IPv6 loopback address", async () => {
    expectRefused(await webTurn(`http://[::1]:${port}/admin`), "loopback");
  }, 60_000);

  it("refuses an IPv4-mapped IPv6 address by its IPv4 kind", async () => {
    expectRefused(await webTurn(`http://[::ffff:127.0.0.1]:${port}/admin`), "loopback");
  }, 60_000);

  it("refuses a link-local address", async () => {
    expectRefused(await webTurn("http://169.254.169.254/latest/meta-data/"), "link-local");
  }, 60_000);

  it("refuses a private IPv4 address", async () => {
    expectRefused(await webTurn(`http://${PRIVATE_V4}/internal`), "private");
  }, 60_000);

  it("refuses a private IPv6 address", async () => {
    expectRefused(await webTurn("http://[fd00::1234]/internal"), "private");
  }, 60_000);

  it("refuses a host name that resolves to a private address", async () => {
    const turn = await webTurn("http://internal.test/");
    expectRefused(turn, "private");
    expect(turn.modelSaw).toContain(`internal.test resolves to ${PRIVATE_V4}`);
  }, 60_000);

  it("refuses a redirect from a public test server to a private address", async () => {
    const before = hits.length;
    const turn = await webTurn(`http://public.test:${port}/hop-to-private`, PUBLIC_TEST_ONLY);
    expectRefused(turn, "private");
    expect(hits.slice(before)).toEqual(["/hop-to-private"]);
  }, 60_000);

  it("control: a public URL (an allowed local server, reached through the resolver) still fetches", async () => {
    const turn = await webTurn(`http://public.test:${port}/page`, PUBLIC_TEST_ONLY);
    expect(turn.modelSaw).toContain("PUBLIC-PAGE");
    expect(turn.modelSaw).not.toContain("FetchUrlRefusedError");
    expect(turn.stopped).toBe("");
  }, 60_000);
});
