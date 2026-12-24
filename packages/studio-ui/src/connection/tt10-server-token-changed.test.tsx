// @vitest-environment jsdom
// A key this tab signed in with that the server later refuses is the server's key that changed: the card's title says so
// (omega serve's server token, omega dev's Studio key), in the same page load and after a reload, where the key comes back
// from this tab's own slot. A key from a link that was never accepted still reads as not accepted. Every key card says the
// sign-in lasts for this tab only (sessionStorage) but the base one a refusal that names no server shows (omega dev's card);
// a host frame keeps the key in memory, so a reload asks again there.
// Deterministic component interactions with a stubbed fetch and an in-memory tab slot; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";
import * as copy from "./reconnect-copy.js";
import { intakeToken, storeToken, type StorageLike } from "./token.js";

const SERVE_REFUSAL = "This request carries no valid bearer token for this agent server.";
const DEV_REFUSAL = "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, readable only by you, or in OMEGA_STUDIO_TOKEN when omega dev was started with it.";
const SIGNIN_REFUSAL = "This request carries no valid identity for this server.";
const DEV_KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const info = (name: string) => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name, version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1024 }, caller: null
});
const ok = (name: string) => () => Promise.resolve(new Response(JSON.stringify(info(name)), { status: 200 }));
const refusedBy = (message: string) => () => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message } }), { status: 401 }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function slot(): StorageLike {
  const values = new Map<string, string>();
  return { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => { values.set(k, v); }, removeItem: (k) => { values.delete(k); } };
}
const place = (hash: string) => ({ hash, pathname: "/", search: "" });
const history = { replaceState: () => undefined };

async function show(connection: StudioConnection): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>));
  await settle();
  return host;
}
const title = (page: HTMLElement) => page.querySelector("#gate-title")?.textContent ?? null;
const problem = (page: HTMLElement) => page.querySelector('[data-testid="gate-problem"]')?.textContent ?? null;
const tabLine = (page: HTMLElement) => page.querySelector('[data-testid="gate-tab-only"]')?.textContent ?? null;

/** A tab that signed in with `key` (stored in its slot), was reloaded, and the server then refused the key. */
async function reloadRefused(key: string, refusal: string): Promise<HTMLElement> {
  const storage = slot();
  storeToken(storage, key);
  const { token, fromLink } = intakeToken(place(""), history, storage);
  expect(fromLink).toBe(false);
  vi.stubGlobal("fetch", vi.fn(refusedBy(refusal)));
  const connection = new StudioConnection("http://127.0.0.1:4190", token);
  await connection.probe();
  return show(connection);
}

describe("a key this tab signed in with, refused afterwards, names the change in the title", () => {
  it("behind omega serve, in the same page load: the title says the server token changed", async () => {
    let answer = ok("omega serve");
    vi.stubGlobal("fetch", vi.fn(() => answer()));
    const connection = new StudioConnection("http://127.0.0.1:4190", "sk-serve-token-0001");
    await connection.probe();
    answer = refusedBy(SERVE_REFUSAL);
    await connection.probe();
    const page = await show(connection);
    expect(title(page)).toBe(copy.SERVE_CHANGED_TITLE);
    expect(title(page)).toBe("The server token changed.");
    expect(problem(page)).toMatch(/server token changed/i);
    expect(problem(page)).toBe(`${copy.SERVE_TOKEN_CHANGED} ${copy.NEXT_STEP_SERVER_TOKEN}`);
    expect(problem(page)).not.toMatch(/paste it again|check it/i);
  });

  it("behind omega serve, after a reload: the token from this tab's slot is not blamed on a paste", async () => {
    const page = await reloadRefused("sk-serve-token-0001", SERVE_REFUSAL);
    expect(title(page)).toBe("The server token changed.");
    expect(problem(page)).toBe(`${copy.SERVE_TOKEN_CHANGED} ${copy.NEXT_STEP_SERVER_TOKEN}`);
    expect(problem(page)).not.toMatch(/paste it again|check it/i);
  });

  it("behind omega dev, after a reload: the title says the Studio key changed", async () => {
    const page = await reloadRefused(DEV_KEY, DEV_REFUSAL);
    expect(title(page)).toBe("The Studio key changed.");
    expect(problem(page)).toBe(copy.DEV_KEY_CHANGED);
  });

  it("a link's key the server refuses on first use still reads as not accepted", async () => {
    const storage = slot();
    const { token, fromLink } = intakeToken(place(`#t=${"c".repeat(43)}`), history, storage);
    expect(fromLink).toBe(true);
    vi.stubGlobal("fetch", vi.fn(refusedBy(DEV_REFUSAL)));
    const connection = new StudioConnection("http://127.0.0.1:4190", token);
    await connection.probe();
    const page = await show(connection);
    expect(title(page)).not.toMatch(/changed/i);
    expect(problem(page)).toBe(copy.OLD_KEY);
  });
});

describe("the key card says the sign-in lasts for this tab", () => {
  it.each([
    { name: "omega serve", refusal: SERVE_REFUSAL },
    { name: "omega dev", refusal: DEV_REFUSAL },
    { name: "a project sign-in", refusal: SIGNIN_REFUSAL }
  ])("behind $name", async ({ refusal }) => {
    vi.stubGlobal("fetch", vi.fn(refusedBy(refusal)));
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    await connection.probe();
    const page = await show(connection);
    expect(tabLine(page)).toBe("This tab stays signed in when reloaded. A new tab or window asks again.");
    expect(tabLine(page)).toBe(copy.TAB_ONLY_LINE);
  });

  it("behind a server the page cannot name: the base key card (omega dev's), which has no tab line", async () => {
    vi.stubGlobal("fetch", vi.fn(refusedBy("Unauthorized.")));
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    await connection.probe();
    const page = await show(connection);
    expect(title(page)).toBe("Studio needs the Studio key to open.");
    expect(title(page)).toBe(copy.DEV_NO_KEY_TITLE);
    expect(tabLine(page)).toBeNull();
  });
});
