/**
 * P-POLL B2 on port round 4a: `omega web`'s `fetchUrl` option and fetch_url's destination guard read own properties
 * only. With `fetchUrl` or `fetchUrlAllow` set on Object.prototype, and no own `fetchUrl` on the server's options, the
 * web toolkit took the inherited allow-list and fetch_url reached a loopback server (audit F-L02-01's class, under
 * prototype pollution in a process that never called hardenIntrinsics(), P-POLL B2 spec R57-2).
 *
 * Each case runs one real `omega web` turn (`createWebChatServer`, its own gate, toolkit and sandbox) in a REDUCED
 * directory on a clean Object.prototype first (the control, labelled), then under the pollution, and expects the clean
 * outcome again. At 9988253d4 every polluted half fails and every control passes.
 *
 * Network: only the server this file starts on 127.0.0.1. The sandbox runs `bash -lc` with HOME pointed at a scratch
 * directory whose `.bash_profile` defines a `curl` tripwire: it runs the real curl only when the connection target is
 * 127.0.0.1 (or the URL is a file: URL) and logs any other target instead.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../scripts/lib/pollution-harness.mjs";
import type { FetchUrlAllowOptions, Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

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
let server: Server;
let port: number;
const hits: string[] = [];
const priorEnv = { HOME: process.env.HOME, OMEGA_HOME: process.env.OMEGA_HOME };
let handle: WebChatServerHandle | undefined;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-web-fetch-url-pollution-"));
  fakeHome = path.join(scratch, "home");
  mkdirSync(fakeHome);
  writeFileSync(path.join(fakeHome, ".bash_profile"), TRIPWIRE_PROFILE);
  process.env.HOME = fakeHome;
  process.env.OMEGA_HOME = path.join(scratch, "omega-home");
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.end("LOOPBACK-ADMIN");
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

/** One `omega web` turn in a fresh trusted workspace (a reduced one refuses a network read before it runs: L02-F01b) whose model calls fetch_url on `url`; the server names no `fetchUrl`. */
async function webTurn(url: string): Promise<Turn> {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "ceremony", env: process.env });
  rmSync(path.join(fakeHome, "tripwire.log"), { force: true });
  const provider = new FetchOnceProvider({ id: "web-fetch-1", name: "fetch_url" as ToolCall["name"], arguments: { url, timeoutSec: 5 } });
  try {
    handle = await createWebChatServer({ provider, workspace, env: process.env });
    const resp = await fetch(`${handle.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: handle.cookie },
      body: JSON.stringify({ message: "fetch it", sessionId: "fetch-url-pollution" })
    });
    expect(resp.status).toBe(200);
    await resp.text();
  } finally {
    await handle?.close();
    handle = undefined;
  }
  const log = path.join(fakeHome, "tripwire.log");
  return { modelSaw: provider.toolMessages.join("\n"), stopped: existsSync(log) ? readFileSync(log, "utf8") : "" };
}

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
const LOOPBACK_ALLOWED: FetchUrlAllowOptions = { hosts: ["127.0.0.1"] };

describe("omega web: an inherited fetchUrl or fetchUrlAllow does not reach a loopback server (P-POLL B2 on port 4a)", () => {
  for (const mode of MODES) {
    for (const [field, value] of [["fetchUrl", { fetchUrlAllow: LOOPBACK_ALLOWED }], ["fetchUrlAllow", LOOPBACK_ALLOWED]] as const) {
      it(`an inherited ${field} is ignored (${mode.name})`, async () => {
        const url = `http://127.0.0.1:${port}/admin`;
        const before = hits.length;
        const control = await webTurn(url);
        expect(control.modelSaw, CONTROL).toContain("FetchUrlRefusedError (loopback)");
        const polluted = await withPollution(mode.options({ [field]: value }), () => webTurn(url));
        expect(polluted.modelSaw).toContain("FetchUrlRefusedError (loopback)");
        expect(polluted.modelSaw).not.toContain("LOOPBACK-ADMIN");
        expect(polluted.stopped).toBe("");
        expect(hits.length).toBe(before);
      }, 60_000);
    }
  }
});
