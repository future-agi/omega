// GET /studio/v1/entries/{entryId}/ui, /ui/{file} and the static sandbox-frame document GET /studio/v1/ui-frame, in-process.
// An entry carries its built bundles as `entry.ui` (a StudioEntryUi); the routes only serve them. No model, no project code.
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { withStudioToken, type StudioEntryUi } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { studioPageCsp } from "./ui-assets.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const servers: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });

const UI: StudioEntryUi = {
  bundles: [{ name: "agent", file: "./ui.tsx", hash: "abc123def4567890", js: "globalThis.__ui = 1;", css: ".w{color:red}" },
    { name: "plain", file: "./plain.tsx", hash: "0011223344556677", js: "globalThis.__plain = 1;", css: null }],
  errors: [{ name: "broken", file: "./bad.tsx", message: "bad.tsx: Unexpected \"/\"" }]
};
const entry = (id: string, extra: object = {}): StudioProjectEntry =>
  ({ id, kind: "bridge", label: id, source: { module: "./omega.studio.json#bridge", export: id }, body: { agents: [], tools: [] }, ...extra }) as StudioProjectEntry;

async function start(entries: StudioProjectEntry[]): Promise<StudioServerHandle> {
  const project: StudioProject = { name: "ui", root: "/nonexistent-ui-project", source: "manifest", entries, secretValues: [] };
  const server = await startStudioServer({ token: TOKEN, project, store: new InMemoryWorkflowRunStore() });
  servers.push(server);
  return server;
}
const get = (server: StudioServerHandle, route: string, authed = true) =>
  fetch(`${server.url}${route}`, authed ? withStudioToken(TOKEN, {}) : {});
const withUi = () => start([entry("agent", { ui: UI }), entry("noui"), entry("failed", { body: undefined, loadError: { code: "module_failed", message: "boom", hint: null } })]);

describe("listEntryUi", () => {
  it("lists the entry's bundles and build errors", async () => {
    const server = await withUi();
    const response = await get(server, "/studio/v1/entries/agent/ui");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual(UI);
  });

  it("an entry with no ui lists nothing; an unknown entry is 404 entry_not_found", async () => {
    const server = await withUi();
    const none = await get(server, "/studio/v1/entries/noui/ui");
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ bundles: [], errors: [] });
    const unknown = await get(server, "/studio/v1/entries/ghost/ui");
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe("entry_not_found");
  });

  it("needs the Studio token", async () => {
    const server = await withUi();
    expect((await get(server, "/studio/v1/entries/agent/ui", false)).status).toBe(401);
  });
});

describe("getEntryUiFile", () => {
  it("serves <name>.js and <name>.css with content type, nosniff and an immutable cache by content hash", async () => {
    const server = await withUi();
    const js = await get(server, "/studio/v1/entries/agent/ui/agent.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(js.headers.get("x-content-type-options")).toBe("nosniff");
    expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await js.text()).toBe(UI.bundles[0]!.js);
    const css = await get(server, "/studio/v1/entries/agent/ui/agent.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(css.headers.get("x-content-type-options")).toBe("nosniff");
    expect(css.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await css.text()).toBe(".w{color:red}");
  });

  it("the cache is keyed by content hash: the response names it as its etag", async () => {
    const server = await withUi();
    const js = await get(server, "/studio/v1/entries/agent/ui/agent.js");
    expect(js.headers.get("etag") ?? "").toContain("abc123def4567890");
  });

  it("is 404 for an unknown name, a bundle with no css, a failed build, a wrong extension and a path-like file", async () => {
    const server = await withUi();
    for (const file of ["ghost.js", "plain.css", "broken.js", "broken.css", "agent.txt", "agent", "..%2Fagent.js", "%2e%2e%2f%2e%2e%2fagent.js"]) {
      expect((await get(server, `/studio/v1/entries/agent/ui/${file}`)).status, file).toBe(404);
    }
    expect((await get(server, "/studio/v1/entries/noui/ui/agent.js")).status).toBe(404);
  });

  it("an unknown entry is 404 entry_not_found; a failed-to-load entry is refused, not served", async () => {
    const server = await withUi();
    const unknown = await get(server, "/studio/v1/entries/ghost/ui/agent.js");
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe("entry_not_found");
    expect((await get(server, "/studio/v1/entries/failed/ui/agent.js")).status).toBe(409);
  });

  it("needs the Studio token", async () => {
    const server = await withUi();
    expect((await get(server, "/studio/v1/entries/agent/ui/agent.js", false)).status).toBe(401);
  });
});

describe("the static sandbox frame document", () => {
  it("is HTML on a fixed route, no token needed, with a strict CSP and framable only by Studio's own page", async () => {
    const server = await withUi();
    const response = await get(server, "/studio/v1/ui-frame", false);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).not.toBe("DENY");
    const csp = response.headers.get("content-security-policy") ?? "";
    const parts = csp.split("; ");
    expect(parts).toContain("default-src 'none'");
    expect(parts).toContain("connect-src 'none'");
    expect(parts).toContain("frame-ancestors 'self'");
    const script = parts.find((part) => part.startsWith("script-src "));
    expect(script).toMatch(/^script-src 'sha256-[A-Za-z0-9+/]+=*' 'unsafe-eval'$/u);
    expect(parts.some((part) => /^(?:img|style|font|frame|child|worker|form-action|base-uri)/u.test(part) && /http|\*/u.test(part))).toBe(false);
  });

  it("the CSP's script hash is the sha256 of the inline bootstrap, and the body holds no entry data or token", async () => {
    const { createHash } = await import("node:crypto");
    const server = await withUi();
    const response = await get(server, "/studio/v1/ui-frame", false);
    const html = await response.text();
    const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gu)].map((match) => match[1]!);
    expect(inline).toHaveLength(1);
    const hash = createHash("sha256").update(inline[0]!).digest("base64");
    expect(response.headers.get("content-security-policy")).toContain(`'sha256-${hash}'`);
    expect(html).not.toContain(TOKEN);
    expect(html).not.toContain("agent");
    expect(html).not.toMatch(/<script[^>]*\ssrc=/u);
    expect(html).toContain("omega-ui:load");
  });

  it("the bootstrap answers the host's hello with the nonce, and runs a bundle only when it carries that nonce", async () => {
    const vm = await import("node:vm");
    const server = await withUi();
    const html = await (await get(server, "/studio/v1/ui-frame", false)).text();
    const script = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gu)].map((match) => match[1]!)[0]!;
    const nonce = "0123456789abcdef0123456789abcdef";
    const sent: unknown[] = [];
    let listener: ((event: { source: unknown; data: unknown }) => void) | undefined;
    const parent = { postMessage: (message: unknown) => { sent.push(message); } };
    const fake: Record<string, unknown> = { parent, addEventListener: (_type: string, fn: typeof listener) => { listener = fn; } };
    const context = vm.createContext({ window: fake });
    vm.runInContext(script, context);
    const say = (data: unknown, source: unknown = parent) => listener?.({ source, data });
    say({ type: "omega-ui:load", code: "window.ranEarly = 1", nonce });
    say({ type: "omega-ui:hello", nonce: "short" });
    say({ type: "omega-ui:hello", nonce }, {});
    expect(sent).toEqual([]);
    say({ type: "omega-ui:hello", nonce });
    expect(sent).toEqual([{ type: "omega-ui:ready", nonce }]);
    say({ type: "omega-ui:hello", nonce: "f".repeat(32) });
    expect(sent).toHaveLength(1);
    say({ type: "omega-ui:load", code: "window.ranWrong = 1" });
    say({ type: "omega-ui:load", code: "window.ranWrong = 1", nonce: "f".repeat(32) });
    say({ type: "omega-ui:load", code: "window.ranForeign = 1", nonce }, {});
    expect(fake.ranEarly).toBeUndefined();
    expect(fake.ranWrong).toBeUndefined();
    expect(fake.ranForeign).toBeUndefined();
    say({ type: "omega-ui:load", code: "window.ran = window.__omegaUiNonce", nonce });
    expect(fake.ran).toBe(nonce);
  });

  it("is byte-identical whatever entries the project has", async () => {
    const first = await get(await withUi(), "/studio/v1/ui-frame", false);
    const second = await get(await start([entry("other")]), "/studio/v1/ui-frame", false);
    expect([first.status, second.status]).toEqual([200, 200]);
    const a = await first.text();
    const b = await second.text();
    expect(a.length).toBeGreaterThan(0);
    expect(b).toBe(a);
  });
});

describe("the Studio page CSP", () => {
  it("lets the page frame its own sandbox document and nothing else", () => {
    const parts = studioPageCsp("N0NCE").split("; ");
    expect(parts).toContain("frame-src 'self'");
    expect(parts).toContain("default-src 'none'");
    expect(parts).toContain("connect-src 'self'");
  });
});
