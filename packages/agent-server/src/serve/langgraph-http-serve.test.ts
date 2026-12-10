// omega serve honours langgraph.json `http`: CORS, the disable_* toggles, and a refusal of what it does not support yet.
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-lgjson-http-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

async function serve(name: string, http: unknown, run: (handle: AgentServerHandle, token: string) => Promise<void>, studio = false): Promise<void> {
  const project = path.join(dir, name);
  await cp(FIXTURE, project, { recursive: true });
  await writeFile(path.join(project, "langgraph.json"), JSON.stringify({ http }));
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: project, port: 0, token, storePath: path.join(dir, `${name}.sqlite`), ...(studio ? { studio: true } : {}) });
  try { await run(handle, token); } finally { await handle.close(); }
}

describe("langgraph.json http on omega serve", () => {
  it("answers 404 for a disabled group before authentication, and leaves health and the other groups alone", async () => {
    await serve("disable", { disable_threads: true, disable_meta: true }, async (handle, token) => {
      const auth = { authorization: `Bearer ${token}` };
      for (const headers of [auth, {}]) {
        const threads = await fetch(`${handle.url}/studio/v1/threads`, { headers });
        expect(threads.status).toBe(404);
        expect((await threads.json()).error.code).toBe("not_found");
        expect((await fetch(`${handle.url}/studio/v1/info`, { headers })).status).toBe(404);
      }
      // Health is no group: it answers (200, or 503 while the fixture's entries cannot run), never 404.
      expect((await fetch(`${handle.url}/health`)).status).not.toBe(404);
      expect((await fetch(`${handle.url}/studio/v1/runs`, { headers: auth })).status).toBe(200);
      expect((await fetch(`${handle.url}/studio/v1/prices`, { headers: auth })).status).toBe(200);
    });
  });
  it("closes the LangGraph wire routes with the Studio ones: each disable_* group refuses its paths before authentication, and is open when off", async () => {
    const WIRE: ReadonlyArray<readonly [string, string, string, string]> = [
      ["threads", "POST", "/threads", "/studio/v1/threads"], ["threads", "POST", "/threads/search", "/studio/v1/threads"],
      ["threads", "GET", "/threads/t1/state", "/studio/v1/threads"], ["threads", "POST", "/threads/", "/studio/v1/threads"],
      ["runs", "POST", "/threads/t1/runs", "/studio/v1/runs"], ["runs", "POST", "/threads/t1/runs/stream", "/studio/v1/runs"],
      ["runs", "POST", "/runs/stream", "/studio/v1/runs"], ["runs", "POST", "/runs/wait", "/studio/v1/runs"], ["runs", "POST", "/runs/batch", "/studio/v1/runs"],
      ["runs", "POST", "/runs/", "/studio/v1/runs"],
      ["assistants", "POST", "/assistants/search", "/studio/v1/presets"], ["assistants", "GET", "/assistants/greet", "/studio/v1/presets"],
      ["assistants", "POST", "/assistants/", "/studio/v1/presets"], ["meta", "GET", "/info", "/studio/v1/info"], ["meta", "GET", "/openapi.json", "/studio/v1/info"],
      ["runs", "POST", "/runs/crons/search", "/studio/v1/runs"], ["store", "GET", "/store/items", "/studio/v1/store/items"],
      ["store", "POST", "/store/items/search", "/studio/v1/store/items/search"], ["store", "POST", "/store/namespaces", "/studio/v1/store/namespaces"]
    ];
    for (const group of ["threads", "runs", "assistants", "meta", "store"]) {
      const mine = WIRE.filter(([name]) => name === group);
      await serve(`wire-${group}`, { [`disable_${group}`]: true }, async (handle, token) => {
        for (const headers of [{ authorization: `Bearer ${token}` }, {}] as const) {
          for (const [, method, route, twin] of mine) {
            const wire = await fetch(`${handle.url}${route}?x=1`, { method, headers: { ...headers, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: "{}" } : {}) });
            expect(wire.status, `${method} ${route} with disable_${group}`).toBe(404);
            expect((await wire.json()).error.code, `${method} ${route}`).toBe("not_found");
            expect((await fetch(`${handle.url}${twin}`, { headers })).status, twin).toBe(404);
          }
        }
        // Encoded spellings are no wire route at all (never served); /ok is no group and stays up.
        expect((await fetch(`${handle.url}/%74hreads`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" })).status).toBe(404);
        expect((await fetch(`${handle.url}/ok`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
      });
    }
    // The same requests are served when the flag is off: no 404 {error:{code:not_found}} from the toggle.
    await serve("wire-open", { disable_store: true }, async (handle, token) => {
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      expect((await fetch(`${handle.url}/threads/search`, { method: "POST", headers: auth, body: "{}" })).status).toBe(200);
      expect((await fetch(`${handle.url}/assistants/search`, { method: "POST", headers: auth, body: "{}" })).status).toBe(200);
      expect((await fetch(`${handle.url}/info`, { headers: auth })).status).toBe(200);
      expect((await fetch(`${handle.url}/ok`, { headers: auth })).status).toBe(200);
    });
  });
  it("closes a thread's run paths when either disable_threads or disable_runs is set, on the wire and on the Studio twin, and serves them when neither is", async () => {
    const SUFFIXES: ReadonlyArray<readonly [string, string]> = [
      ["POST", "/runs"], ["POST", "/runs/"], ["POST", "/runs/stream"], ["POST", "/runs/wait"], ["GET", "/runs/r1"], ["GET", "/runs/r1/join"], ["POST", "/runs/r1/cancel"], ["POST", "/runs/crons"]
    ];
    // The group refusal is the front's `{error:{code:"not_found", message:"Not found"}}`; an unknown route says "route not found" and a served route its own answer.
    const notFoundByFront = async (response: Response) => {
      const body = response.status === 404 ? await response.json().catch(() => undefined) : undefined;
      return body?.error?.code === "not_found" && body?.error?.message === "Not found";
    };
    for (const flag of ["disable_threads", "disable_runs"]) {
      await serve(`thread-runs-${flag}`, { [flag]: true }, async (handle, token) => {
        for (const headers of [{ authorization: `Bearer ${token}` }, {}] as const) {
          for (const [method, suffix] of SUFFIXES) {
            for (const base of ["/threads/t1", "/studio/v1/threads/t1"]) {
              const answer = await fetch(`${handle.url}${base}${suffix}`, { method, headers: { ...headers, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: "{}" } : {}) });
              expect(await notFoundByFront(answer), `${method} ${base}${suffix} with ${flag}`).toBe(true);
            }
          }
        }
      });
    }
    await serve("thread-runs-neither", { disable_store: true }, async (handle, token) => {
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      for (const [method, suffix] of SUFFIXES) {
        for (const base of ["/threads/t1", "/studio/v1/threads/t1"]) {
          const answer = await fetch(`${handle.url}${base}${suffix}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
          expect(await notFoundByFront(answer), `${method} ${base}${suffix} with neither flag`).toBe(false);
        }
      }
    });
  });
  it("never serves an encoded spelling of a thread path under disable_threads or disable_runs: the front's unknown-route 404, the handler is not reached", async () => {
    // %2F stays encoded in the path the front groups and the router matches (one string), so no wire route matches it and no mount serves it.
    const CASES: ReadonlyArray<readonly [string, string]> = [["GET", "/threads%2Ft1%2Fstate"], ["POST", "/threads%2Fsearch"], ["POST", "/threads%2Ft1%2Fruns"], ["POST", "/threads%2Ft1%2Fruns%2Fstream"], ["GET", "/studio/v1/threads%2Ft1%2Fruns"]];
    await serve("thread-encoded", { disable_threads: true, disable_runs: true }, async (handle, token) => {
      for (const [method, route] of CASES) {
        const init = { method, ...(method === "POST" ? { body: JSON.stringify({ assistant_id: "greet" }) } : {}) };
        const answer = await fetch(`${handle.url}${route}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
        const body = await answer.json().catch(() => undefined);
        expect(answer.status, `${method} ${route}`).toBe(404);
        expect(body, `${method} ${route} is the unknown-route 404, not a LangGraph answer`).toEqual({ error: { code: "not_found", message: "route not found" } });
        // Without a token the path is no group either, so it is refused for the missing credential and is never served.
        expect([401, 404], `${method} ${route} without a token`).toContain((await fetch(`${handle.url}${route}`, init)).status);
      }
    });
    await serve("thread-encoded-open", { disable_store: true }, async (handle, token) => {
      const created = await fetch(`${handle.url}/threads%2Fsearch`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
      expect(created.status).toBe(404);
      expect((await fetch(`${handle.url}/studio/v1/runs`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    });
  });
  it("applies http.cors on top of the origin policy: an allowed origin is answered, any other is refused", async () => {
    // Credentials go to named origins only; a regex widens credential-free CORS (credentials with a regex are refused).
    await serve("cors-regex", { cors: { allow_origin_regex: "https://[a-z]+\\.partner\\.example" } }, async (handle) => {
      const answer = await fetch(`${handle.url}/studio/v1/runs`, { method: "OPTIONS", headers: { origin: "https://eu.partner.example", "access-control-request-method": "GET" } });
      expect(answer.status).toBe(204);
      expect(answer.headers.get("access-control-allow-credentials")).toBeNull();
    });
    await serve("cors", { cors: { allow_origins: ["https://app.example"], allow_headers: ["x-custom"], max_age: 42, allow_credentials: true } }, async (handle) => {
      const preflight = (origin: string) => fetch(`${handle.url}/studio/v1/runs`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "GET" } });
      const named = await preflight("https://app.example");
      expect(named.status).toBe(204);
      expect(named.headers.get("access-control-allow-origin")).toBe("https://app.example");
      expect(named.headers.get("access-control-max-age")).toBe("42");
      expect(named.headers.get("access-control-allow-headers")).toContain("x-custom");
      expect(named.headers.get("access-control-allow-credentials")).toBe("true");
      expect((await preflight("https://eu.partner.example")).status).toBe(403);
      expect((await preflight("https://evil.example")).status).toBe(403);
    });
  });
  it("disable_ui switches off every page route under --studio, whatever the path spelling", async () => {
    const pages = ["/", "/index.html", "/index.html/", "//index.html", "/INDEX.HTML", "/%69ndex.html", "/assets/index.js", "/assets/", "/assets//x.js"];
    const raw = async (url: string, pathname: string, token?: string) => {
      // fetch normalizes some spellings; send the request line exactly as written.
      const { request } = await import("node:http");
      const target = new URL(url);
      return await new Promise<number>((resolve, reject) => {
        const req = request({ host: target.hostname, port: target.port, path: pathname, method: "GET",
          headers: token === undefined ? {} : { authorization: `Bearer ${token}` } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        req.on("error", reject); req.end();
      });
    };
    // The control: --studio serves its page.
    await serve("ui-on", {}, async (handle) => {
      expect(await raw(handle.url, "/")).toBe(200);
      expect(await raw(handle.url, "/index.html")).toBe(200);
    }, true);
    await serve("ui-off", { disable_ui: true }, async (handle, token) => {
      // With the deployment token every spelling is 404 (Studio's ui group is off); without it none is ever served.
      for (const pathname of pages) expect([pathname, await raw(handle.url, pathname, token)]).toEqual([pathname, 404]);
      for (const pathname of pages) expect([pathname, await raw(handle.url, pathname)]).not.toEqual([pathname, 200]);
      // The API is untouched.
      expect((await fetch(`${handle.url}/studio/v1/runs`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    }, true);
  });
  it.each(["mount_prefix", "middleware_order", "enable_custom_route_auth", "logging_headers"])("refuses to start with http.%s, naming it", async (key) => {
    const project = path.join(dir, `refuse-${key}`);
    await cp(FIXTURE, project, { recursive: true });
    await writeFile(path.join(project, "langgraph.json"), JSON.stringify({ http: { [key]: true } }));
    await expect(startAgentServer({ projectPath: project, port: 0, token: mintServeToken(), storePath: path.join(dir, `refuse-${key}.sqlite`) })).rejects.toThrow(new RegExp(`http\\.${key} is not supported by omega serve yet`));
  });
});
