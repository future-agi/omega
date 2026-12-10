// The per-browser scope lock for browsers attached over CDP: one case per property; no browser. The /json/version
// cases use a loopback server started here. Endpoint keys are fixtures built from constants. The lock-file cases use
// a fresh directory under the temporary directory each, and a second Node process (test/cdp-lock-holder.ts) that
// loads the lock-file module on its own to stand for another provider process.
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  CDP_ENDPOINT_LOCK_DIRECTORY,
  CdpEndpointScopeError,
  acquireCdpEndpointScope,
  cdpEndpointKey,
  describeCdpEndpoint,
  heldCdpEndpointKeys,
  resolveCdpEndpointKey
} from "./cdp-endpoint-scope.js";
import { CdpEndpointLockUnavailableError, canonicalCdpEndpointScope, cdpEndpointLockPath, type CdpEndpointScope } from "./cdp-endpoint-lockfile.js";
import { removeCdpLockHolderScript, startCdpLockHolder, type CdpLockHolder } from "../test/cdp-lock-holder.js";

const KEY = ["cdp", "key", "fixture", "0123456789"].join("-");
const PASSWORD = ["cdp", "pass", "fixture"].join("-");

const releases: Array<() => void> = [];
function take(...args: Parameters<typeof acquireCdpEndpointScope>): () => void {
  const release = acquireCdpEndpointScope(...args);
  releases.push(release);
  return release;
}
afterEach(() => {
  for (const release of releases.splice(0)) release();
});

let versionServer: Server;
let versionPort = 0;
const versionRequests: string[] = [];
beforeAll(async () => {
  versionServer = createServer((request, response) => {
    versionRequests.push(`${request.url ?? ""} ${request.headers.authorization ?? "-"}`);
    if (request.url === "/json/version/") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ Browser: "Chrome", webSocketDebuggerUrl: `ws://localhost:${versionPort}/devtools/browser/guid-one` }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  versionPort = await new Promise<number>((resolve) => versionServer.listen(0, "127.0.0.1", () => resolve((versionServer.address() as AddressInfo).port)));
});
afterAll(async () => {
  versionServer.closeAllConnections();
  await new Promise<void>((resolve) => versionServer.close(() => resolve()));
});

describe("cdpEndpointKey", () => {
  it("names a browser by host, port, path and query; the scheme sets only the default port, and loopback names are one host", () => {
    const key = cdpEndpointKey("ws://127.0.0.1:9222/devtools/browser/0b1c");
    for (const endpoint of ["ws://localhost:9222/devtools/browser/0b1c", "http://[::1]:9222/devtools/browser/0b1c", "WS://127.0.0.2:9222/devtools/browser/0b1c#x"]) {
      expect(cdpEndpointKey(endpoint)).toBe(key);
    }
    expect(key).toBe("loopback:9222/devtools/browser/0b1c");
    expect(cdpEndpointKey("ws://127.0.0.1:9222/devtools/browser/other")).not.toBe(key);
    expect(cdpEndpointKey("ws://127.0.0.1:9223/devtools/browser/0b1c")).not.toBe(key);
    expect(cdpEndpointKey("http://browser.internal:9222")).toBe("browser.internal:9222/");
    expect(cdpEndpointKey("wss://browser.internal")).toBe("browser.internal:443/");
  });

  it("gives each browser of a hosted service on one host its own key, by query or by path", () => {
    const one = cdpEndpointKey(`wss://browsers.hosted.test/?apiKey=${KEY}&sessionId=one`);
    const two = cdpEndpointKey(`wss://browsers.hosted.test/?apiKey=${KEY}&sessionId=two`);
    expect(one).not.toBe(two);
    expect(cdpEndpointKey("wss://browsers.hosted.test/devtools/browser/one")).not.toBe(cdpEndpointKey("wss://browsers.hosted.test/devtools/browser/two"));
    expect(cdpEndpointKey(`wss://browsers.hosted.test:443/?apiKey=${KEY}&sessionId=one`)).toBe(one);
  });

  it("drops credentials from the key", () => {
    expect(cdpEndpointKey(`ws://user:${PASSWORD}@127.0.0.1:9333/devtools/browser/abc`)).toBe("loopback:9333/devtools/browser/abc");
  });
});

describe("resolveCdpEndpointKey", () => {
  it("names an http endpoint's browser by the webSocketDebuggerUrl of its /json/version, as Playwright connects", async () => {
    const wsKey = cdpEndpointKey(`ws://127.0.0.1:${versionPort}/devtools/browser/guid-one`);
    expect(await resolveCdpEndpointKey(`http://127.0.0.1:${versionPort}`)).toBe(wsKey);
    expect(await resolveCdpEndpointKey(`http://localhost:${versionPort}/`)).toBe(wsKey);
    expect(await resolveCdpEndpointKey(`ws://127.0.0.1:${versionPort}/devtools/browser/guid-one`)).toBe(wsKey);
  });

  it("sends no credentials with the lookup, and falls back to the endpoint itself when it cannot be read", async () => {
    const before = versionRequests.length;
    await resolveCdpEndpointKey(`http://user:${PASSWORD}@127.0.0.1:${versionPort}`);
    expect(versionRequests.slice(before)).toEqual(["/json/version/ -"]);
    expect(await resolveCdpEndpointKey(`http://127.0.0.1:${versionPort}/elsewhere`)).toBe(`loopback:${versionPort}/elsewhere`);
    expect(await resolveCdpEndpointKey("http://127.0.0.1:9", () => Promise.reject(new Error("refused")))).toBe("loopback:9/");
    expect(await resolveCdpEndpointKey("not a url")).toBe("not a url");
  });
});

describe("describeCdpEndpoint", () => {
  it("quotes scheme, host and port only, never credentials, path, query or fragment", () => {
    expect(describeCdpEndpoint(`wss://user:${PASSWORD}@browsers.hosted.test/devtools/browser/${KEY}?apiKey=${KEY}#${KEY}`)).toBe("wss://browsers.hosted.test");
    expect(describeCdpEndpoint("http://127.0.0.1:9222")).toBe("http://127.0.0.1:9222");
    expect(describeCdpEndpoint(`${KEY} is not a URL`)).toBe("(an endpoint that is not a URL)");
  });
});

describe("acquireCdpEndpointScope", () => {
  const endpoint = "http://127.0.0.1:9222";

  it("lets sessions with the same allowedOrigins share a browser, in any order of origins", () => {
    take(endpoint, { allowedOrigins: ["https://a.example", "https://b.example"] }, {});
    expect(() => take("http://localhost:9222/", { allowedOrigins: ["https://b.example", "https://a.example"] }, {})).not.toThrow();
  });

  it("refuses a second session whose allowedOrigins differ, naming both", () => {
    take(endpoint, { allowedOrigins: ["https://a.example"] }, {});
    expect(() => take(endpoint, { allowedOrigins: ["https://b.example"] }, {})).toThrow(new CdpEndpointScopeError(
      endpoint,
      "allowedOrigins [https://a.example]",
      "allowedOrigins [https://b.example]"
    ));
    expect(() => take(endpoint, { allowedOrigins: undefined }, {})).toThrow(
      `CDP endpoint ${endpoint} is already attached with allowedOrigins [https://a.example]; this session has no allowedOrigins. ` +
        "One browser shares its cookies, storage and allowed-origin boundary with every client attached to it, so a session " +
        "with other allowedOrigins or of another scope needs a browser of its own."
    );
  });

  it("never quotes a key in the endpoint's credentials, path or query in the refusal", () => {
    for (const keyed of [
      `ws://127.0.0.1:9333/devtools/browser/abc?token=${KEY}`,
      `ws://user:${PASSWORD}@127.0.0.1:9333/devtools/browser/abc`,
      `wss://browsers.hosted.test/?apiKey=${KEY}&sessionId=one`,
      `wss://browsers.hosted.test/${KEY}/devtools`
    ]) {
      take(keyed, { allowedOrigins: ["https://a.example"] }, {});
      const refusal = (() => {
        try {
          take(keyed, { allowedOrigins: ["https://b.example"] }, {});
        } catch (error) {
          return error as Error;
        }
        return undefined;
      })();
      expect(refusal).toBeInstanceOf(CdpEndpointScopeError);
      const text = `${refusal?.message} ${refusal?.stack} ${JSON.stringify(refusal)}`;
      for (const secret of [KEY, PASSWORD, encodeURIComponent(PASSWORD)]) expect(text).not.toContain(secret);
      expect(refusal?.message.startsWith(`CDP endpoint ${describeCdpEndpoint(keyed)} is already attached with `)).toBe(true);
    }
  });

  it("lets sessions of other scopes attach to two browsers of one hosted service, told apart by the query", () => {
    take(`wss://browsers.hosted.test/?apiKey=${KEY}&sessionId=one`, { allowedOrigins: ["https://a.example"] }, {});
    expect(() => take(`wss://browsers.hosted.test/?apiKey=${KEY}&sessionId=two`, { allowedOrigins: ["https://b.example"] }, {})).not.toThrow();
    expect(() => take(`wss://browsers.hosted.test/?apiKey=${KEY}&sessionId=one`, { allowedOrigins: ["https://b.example"] }, {})).toThrow(CdpEndpointScopeError);
  });

  it("refuses a second session of another scope with the same allowedOrigins", () => {
    take(endpoint, { allowedOrigins: ["https://a.example"], session: "workspace-1" }, {});
    expect(() => take(endpoint, { allowedOrigins: ["https://a.example"], session: "workspace-2" }, {})).toThrow(
      /already attached with allowedOrigins \[https:\/\/a\.example\] for session workspace-1; this session has allowedOrigins \[https:\/\/a\.example\] for session workspace-2\./u
    );
    expect(() => take(endpoint, { allowedOrigins: ["https://a.example"] }, {})).toThrow(CdpEndpointScopeError);
  });

  it("frees the browser once every holder has released it, and a release runs once", () => {
    const first = take(endpoint, { allowedOrigins: undefined }, {});
    const secondHolder = {};
    const second = take(endpoint, { allowedOrigins: undefined }, secondHolder);
    first();
    first();
    expect(() => take(endpoint, { allowedOrigins: ["https://a.example"] }, {})).toThrow(CdpEndpointScopeError);
    expect(heldCdpEndpointKeys()).toEqual([cdpEndpointKey(endpoint)]);
    second();
    expect(heldCdpEndpointKeys()).toEqual([]);
    expect(() => take(endpoint, { allowedOrigins: ["https://a.example"] }, {})).not.toThrow();
  });

  it("lets the only holder take the browser again with another scope", () => {
    const holder = {};
    take(endpoint, { allowedOrigins: ["https://a.example"] }, holder);
    expect(() => take(endpoint, { allowedOrigins: ["https://b.example"] }, holder)).not.toThrow();
    expect(() => take(endpoint, { allowedOrigins: ["https://a.example"] }, {})).toThrow(CdpEndpointScopeError);
  });

  it("keeps different browsers apart, and takes the key it is given", () => {
    take(endpoint, { allowedOrigins: ["https://a.example"] }, {});
    expect(() => take("http://127.0.0.1:9333", { allowedOrigins: ["https://b.example"] }, {})).not.toThrow();
    take("http://127.0.0.1:9444", { allowedOrigins: ["https://a.example"] }, {}, "loopback:9444/devtools/browser/one");
    expect(() => take("http://127.0.0.1:9444", { allowedOrigins: ["https://b.example"] }, {}, "loopback:9444/devtools/browser/two")).not.toThrow();
    expect(() => take("ws://localhost:9444/devtools/browser/one", { allowedOrigins: ["https://b.example"] }, {})).toThrow(CdpEndpointScopeError);
  });
});

describe("the lock file other provider processes share", () => {
  const endpoint = `ws://127.0.0.1:9555/devtools/browser/abc?token=${KEY}`;
  const key = cdpEndpointKey(endpoint);
  const A: CdpEndpointScope = { allowedOrigins: ["https://a.example"] };
  const B: CdpEndpointScope = { allowedOrigins: ["https://b.example"] };
  const directories: string[] = [];
  const holders: CdpLockHolder[] = [];

  afterEach(async () => {
    for (const holder of holders.splice(0)) await holder.kill();
  });
  afterAll(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
    removeCdpLockHolderScript();
  });

  function stateDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "omega-cdp-lock-"));
    directories.push(directory);
    return directory;
  }

  async function otherProcess(directory: string, scope: CdpEndpointScope): Promise<CdpLockHolder> {
    const holder = await startCdpLockHolder(directory, key, endpoint, scope);
    holders.push(holder);
    return holder;
  }

  it("refuses a session of another scope while another process holds the browser, and admits it once that process lets go", async () => {
    const directory = stateDirectory();
    const other = await otherProcess(directory, A);
    expect(other.answer).toEqual({ held: true, pid: other.pid });
    expect(() => take(endpoint, B, {}, key, directory)).toThrow(
      `CDP endpoint ws://127.0.0.1:9555 is already attached with allowedOrigins [https://a.example] by another process (pid ${other.pid}); ` +
        "this session has allowedOrigins [https://b.example]. One browser shares its cookies, storage and allowed-origin boundary " +
        "with every client attached to it, so a session with other allowedOrigins or of another scope needs a browser of its own."
    );
    expect(heldCdpEndpointKeys()).toEqual([]);
    const shared = take(endpoint, A, {}, key, directory);
    shared();
    await other.release();
    expect(() => take(endpoint, B, {}, key, directory)).not.toThrow();
  });

  it("is refused in the other process while this one holds the browser with another scope", async () => {
    const directory = stateDirectory();
    const release = take(endpoint, B, {}, key, directory);
    const other = await otherProcess(directory, A);
    expect(other.answer).toEqual({ conflict: { pid: process.pid, host: hostname(), described: "allowedOrigins [https://b.example]" } });
    release();
    const again = await otherProcess(directory, A);
    expect(again.answer).toEqual({ held: true, pid: again.pid });
  });

  it("drops the entry of a process that is gone (a stale lock) and admits the session", async () => {
    const directory = stateDirectory();
    const other = await otherProcess(directory, A);
    await other.kill();
    const file = cdpEndpointLockPath(join(directory, CDP_ENDPOINT_LOCK_DIRECTORY), key);
    expect(JSON.parse(readFileSync(file, "utf8")).holders.map((holder: { pid: number }) => holder.pid)).toEqual([other.pid]);
    const release = take(endpoint, B, {}, key, directory);
    expect(JSON.parse(readFileSync(file, "utf8")).holders.map((holder: { pid: number; scope: string }) => [holder.pid, holder.scope])).toEqual([
      [process.pid, canonicalCdpEndpointScope(B).scope]
    ]);
    release();
    expect(existsSync(file)).toBe(false);
  });

  it("breaks a mutex left by a process that is gone", async () => {
    const directory = stateDirectory();
    const other = await otherProcess(directory, A);
    await other.kill();
    const file = cdpEndpointLockPath(join(directory, CDP_ENDPOINT_LOCK_DIRECTORY), key);
    writeFileSync(`${file}.lock`, `${other.pid} ${hostname()}`);
    const started = Date.now();
    expect(() => take(endpoint, B, {}, key, directory)).not.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("names the file by a hash of the key and quotes the endpoint as scheme, host and port only", () => {
    const directory = stateDirectory();
    const release = take(endpoint, A, {}, key, directory);
    const lockDirectory = join(directory, CDP_ENDPOINT_LOCK_DIRECTORY);
    const names = readdirSync(lockDirectory);
    expect(names).toEqual([cdpEndpointLockPath(lockDirectory, key).slice(lockDirectory.length + 1)]);
    expect(names[0]).toMatch(/^[0-9a-f]{40}\.json$/u);
    const text = readFileSync(join(lockDirectory, names[0]!), "utf8");
    expect(JSON.parse(text).endpoint).toBe("ws://127.0.0.1:9555");
    expect(`${names.join(" ")} ${text}`).not.toContain(KEY);
    release();
  });

  it("throws the reason, and holds nothing, when the state directory cannot be written", () => {
    if (process.getuid?.() === 0) return; // root writes through a read-only mode
    const directory = stateDirectory();
    chmodSync(directory, 0o500);
    try {
      expect(() => take(endpoint, A, {}, key, directory)).toThrow(
        new CdpEndpointLockUnavailableError(join(directory, CDP_ENDPOINT_LOCK_DIRECTORY), "EACCES")
      );
      expect(new CdpEndpointLockUnavailableError("/state", "EACCES").message).toBe(
        "The CDP endpoint scope lock could not be taken in /state (EACCES); set stateDirectory to a directory this process can write."
      );
      expect(heldCdpEndpointKeys()).toEqual([]);
    } finally {
      chmodSync(directory, 0o700);
    }
  });
});
