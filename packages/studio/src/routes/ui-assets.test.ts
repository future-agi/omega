// The Studio page route in-process, against a page directory laid out like @omega/studio-ui's dist/app: a
// fresh CSP nonce in the header and in the page on every response, no caching of the page, forever-caching of
// hashed assets, and nothing served that the asset manifest does not list. No model is involved.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { findStudioUiApp, STUDIO_UI_EMBEDDERS_PLACEHOLDER, STUDIO_UI_NONCE_PLACEHOLDER } from "@omega/studio-ui";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { setStudioUiLocatorForTests, studioFrameAncestors, studioPageCsp } from "./ui-assets.js";

const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "input-final", source: "input", target: "final" }]
};
const SCRIPT = "main-ABC123.js";
const STYLE = "main-DEF456.css";

let dir = "";
let restore: () => void = () => undefined;
const servers: StudioServerHandle[] = [];

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-studio-ui-assets-"));
  await mkdir(path.join(dir, "assets"));
  await writeFile(path.join(dir, "assets", SCRIPT), "console.log('page');");
  await writeFile(path.join(dir, "assets", STYLE), "body{margin:0}");
  await writeFile(path.join(dir, "assets", "unlisted.js"), "secret()");
  await writeFile(path.join(dir, "index.html"),
    `<!doctype html><html><head><meta name="studio-embedders" content="${STUDIO_UI_EMBEDDERS_PLACEHOLDER}"><link rel="stylesheet" href="/assets/${STYLE}" nonce="${STUDIO_UI_NONCE_PLACEHOLDER}">` +
    `<script type="module" src="/assets/${SCRIPT}" nonce="${STUDIO_UI_NONCE_PLACEHOLDER}"></script></head><body><div id="root"></div></body></html>`);
  const file = (name: string, contentType: string) => ({ name, contentType, bytes: 10, gzipBytes: 10, initial: true });
  await writeFile(path.join(dir, "asset-manifest.json"), JSON.stringify({
    protocol: "studio-ui-assets/1",
    files: [file(SCRIPT, "text/javascript; charset=utf-8"), file(STYLE, "text/css; charset=utf-8"), file("../index.html", "text/html")],
    budgets: { initialGzipBytes: 20, totalGzipBytes: 20, initialLimitGzipBytes: 460800, totalLimitGzipBytes: 921600 }
  }));
});
afterEach(async () => { restore(); await Promise.all(servers.splice(0).map((server) => server.close())); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

async function start(embedOrigins?: string[]): Promise<StudioServerHandle> {
  const server = await startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore(), ...(embedOrigins === undefined ? {} : { embedOrigins }) });
  servers.push(server);
  return server;
}

describe("the Studio page route", () => {
  it("serves the built page with a fresh nonce in its CSP header and its tags, never cached", async () => {
    restore = setStudioUiLocatorForTests(() => findStudioUiApp([dir]));
    const server = await start();
    const first = await fetch(`${server.url}/`);
    const second = await fetch(`${server.url}/index.html`);
    for (const response of [first, second]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
    const nonces = await Promise.all([first, second].map(async (response) => {
      const csp = response.headers.get("content-security-policy") ?? "";
      const nonce = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];
      expect(nonce).toBeDefined();
      expect(csp).toBe(studioPageCsp(nonce!));
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'self'");
      const html = await response.text();
      expect(html).not.toContain(STUDIO_UI_NONCE_PLACEHOLDER);
      expect(html.match(new RegExp(`nonce="${nonce!.replace(/[+/=]/g, "\\$&")}"`, "g"))).toHaveLength(2);
      return nonce;
    }));
    expect(nonces[0]).not.toBe(nonces[1]);
  });

  it("serves only the assets the manifest lists, cached forever, and nothing else", async () => {
    restore = setStudioUiLocatorForTests(() => findStudioUiApp([dir]));
    const server = await start();
    const script = await fetch(`${server.url}/assets/${SCRIPT}`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(script.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await script.text()).toBe("console.log('page');");
    expect((await fetch(`${server.url}/assets/${STYLE}`)).headers.get("content-type")).toBe("text/css; charset=utf-8");
    for (const name of ["unlisted.js", "..%2Findex.html", "%2E%2E%2Fasset-manifest.json", "missing.js"]) {
      expect((await fetch(`${server.url}/assets/${name}`)).status, name).toBe(404);
    }
  });

  it("says plainly when the page was not built, while the API still answers", async () => {
    restore = setStudioUiLocatorForTests(() => findStudioUiApp([path.join(dir, "nowhere")]));
    const server = await start();
    const page = await fetch(`${server.url}/`);
    expect(page.status).toBe(503);
    expect(page.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(await page.text()).toContain("pnpm --filter @omega/studio-ui build");
    expect((await fetch(`${server.url}/studio/v1/info`, { headers: { authorization: `Bearer ${server.token}` } })).status).toBe(200);
  });
});

describe("who may frame the Studio page (omega-embed/1)", () => {
  const embeddersMeta = (html: string) => /<meta name="studio-embedders" content="([^"]*)">/.exec(html)?.[1];

  it.each([
    { name: "no embedders", given: undefined, ancestors: "'none'", frameOptions: "DENY", meta: "" },
    { name: "an empty list", given: [], ancestors: "'none'", frameOptions: "DENY", meta: "" },
    { name: "one origin", given: ["http://localhost:3031"], ancestors: "http://localhost:3031", frameOptions: null, meta: "http://localhost:3031" },
    {
      name: "two origins, normalized", given: ["HTTPS://App.FutureAGI.com:443/", "http://localhost:3031", "http://localhost:3031"],
      ancestors: "https://app.futureagi.com http://localhost:3031", frameOptions: null, meta: "https://app.futureagi.com http://localhost:3031"
    }
  ])("$name: frame-ancestors $ancestors, X-Frame-Options $frameOptions", async ({ given, ancestors, frameOptions, meta }) => {
    restore = setStudioUiLocatorForTests(() => findStudioUiApp([dir]));
    const server = await start(given);
    const page = await fetch(`${server.url}/?embed=1`);
    expect(page.status).toBe(200);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp.split("; ").filter((part) => part.startsWith("frame-ancestors"))).toEqual([`frame-ancestors ${ancestors}`]);
    expect(studioFrameAncestors(server.embedOrigins)).toBe(`frame-ancestors ${ancestors}`);
    expect(page.headers.get("x-frame-options")).toBe(frameOptions);
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("access-control-allow-origin")).toBeNull();
    const html = await page.text();
    expect(html).not.toContain(STUDIO_UI_EMBEDDERS_PLACEHOLDER);
    expect(embeddersMeta(html)).toBe(meta);
  });

  it("never lets the not-built page be framed, and refuses an embed origin that is not one", async () => {
    restore = setStudioUiLocatorForTests(() => findStudioUiApp([path.join(dir, "nowhere")]));
    const server = await start(["http://localhost:3031"]);
    expect((await fetch(`${server.url}/`)).headers.get("x-frame-options")).toBe("DENY");
    for (const bad of ["*", "null", "http://localhost:3031/dashboard", "localhost:3031"]) {
      await expect(start([bad]), bad).rejects.toThrow();
    }
  });
});
