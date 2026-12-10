// Loopback fakes for the Future AGI platform deploy tests: a fake FA session exchange and a fake
// omega-deploy/1 platform on one 127.0.0.1 server. Deterministic fixtures only; no futureagi.com call.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ownField } from "./own-fields.js";
import { tmpdir } from "node:os";
import path from "node:path";

export const API_KEY = "fake-fa-api-key-AAAA1111";
export const SECRET_KEY = "fake-fa-secret-key-BBBB2222";
export const ID = "dep-0123456789abcdef";
export const VIEW = {
  id: ID, name: "serve-fixture", revision: 2, status: "live", url: "https://d1.example", studioUrl: null, message: null as string | null,
  liveRevision: 2, urlReach: "network", urlNote: null
};
export const HEALTH = { health: { status: "ok", httpStatus: 200, revision: 2, checkedAt: "2026-11-19T10:00:00Z" }, liveRevision: 2 };

export interface Seen { readonly method: string; readonly url: string; readonly headers: IncomingMessage["headers"]; readonly body: string }
export interface FakeOptions {
  /** Answers the nth (1-based) exchange; default: a fresh unique assertion. */
  readonly exchange?: (n: number, req: IncomingMessage, res: ServerResponse) => boolean | void;
  /** Answers a platform request before the default routes; return true when handled. */
  readonly platform?: (req: IncomingMessage, res: ServerResponse, authorization: string) => boolean | void;
  readonly viewMessage?: (authorization: string) => string | null;
  /** "reject": the gateway answers 401 to a key-pair request, so the command falls back to the exchange. Default: served. */
  readonly keyPair?: "serve" | "reject";
  /** A deployment access token the create answer carries (omega-deploy/1 `accessToken`); default: none. */
  readonly createToken?: string;
}
export interface Fake {
  readonly origin: string;
  readonly exchanges: Seen[];
  readonly platform: Seen[];
  readonly other: Seen[];
  readonly issued: string[];
  close(): Promise<void>;
}

export const isExchange = (url: string) => url.split("?")[0]!.endsWith("/accounts/omega/session-exchange/");

export async function fakePlatform(options: FakeOptions = {}): Promise<Fake> {
  const exchanges: Seen[] = [], platform: Seen[] = [], other: Seen[] = [], issued: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const seen: Seen = { method: req.method ?? "", url: ownField(req, "url") ?? "", headers: req.headers, body };
      const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (isExchange(seen.url)) {
        exchanges.push(seen);
        if (options.exchange?.(exchanges.length, req, res) === true) return;
        const assertion = `omega_delegate_fixture${exchanges.length}.${"x".repeat(24)}${exchanges.length}`;
        issued.push(assertion);
        // The Future AGI session exchange's answer shape.
        json(200, { accessToken: assertion, tokenType: "Bearer", expiresIn: 60 });
        return;
      }
      if (!seen.url.includes("/workspace/deployments")) { other.push(seen); json(404, {}); return; }
      platform.push(seen);
      const authorization = String(req.headers.authorization ?? "");
      const keyed = req.headers["x-api-key"] !== undefined || req.headers["x-secret-key"] !== undefined;
      // The gateway refuses key headers together with a bearer (mixed credentials).
      if (keyed && authorization !== "") { json(401, { code: "mixed_credentials" }); return; }
      if (keyed && options.keyPair === "reject") { json(401, { code: "omega_key_pair_refused" }); return; }
      if (options.platform?.(req, res, authorization) === true) return;
      const view = { ...VIEW, message: options.viewMessage?.(authorization) ?? null };
      const route = seen.url.split("?")[0]!.replace(/^.*\/workspace\/deployments/, "");
      if (req.method === "POST" && route === "") { json(202, { ...view, status: "building", url: null, ...(options.createToken === undefined ? {} : { accessToken: options.createToken }) }); return; }
      if (req.method === "GET" && route === "") { json(200, { deployments: [view] }); return; }
      if (req.method === "GET" && route === `/${ID}`) { json(200, view); return; }
      if (req.method === "GET" && route === `/${ID}/health`) { json(200, HEALTH); return; }
      json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, exchanges, platform, other, issued,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}

export interface Workdir { readonly dir: string; readonly keyFile: string; cleanup(): Promise<void> }
export async function workdir(): Promise<Workdir> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-platform-deploy-"));
  const keyFile = path.join(dir, "fa-keys");
  await writeFile(keyFile, `${API_KEY}\n${SECRET_KEY}\n`, { mode: 0o600 });
  return { dir, keyFile, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return {
    out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env },
    text: () => [...out, ...err].join("\n")
  };
}
