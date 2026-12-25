// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { StudioInfo } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { loadKeyFacts } from "./key-facts-load.js";
import { ReconnectView } from "./ReconnectView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VALID_KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const OK_INFO: StudioInfo = {
  protocol: "studio-protocol/1.0",
  supported: ["1.0"],
  server: { name: "omega dev", version: "1.5.0" },
  project: { name: "demo", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1024 },
  caller: null,
} as unknown as StudioInfo;

// The gate loads these words on demand. Loaded before the first test, no test waits for them.
beforeAll(async () => {
  await loadKeyFacts();
});

let root: Root | undefined;
let host: HTMLElement | undefined;
let meta: HTMLMetaElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  meta?.remove();
  root = undefined;
  host = undefined;
  meta = undefined;
  vi.unstubAllGlobals();
});

/** The page has read what it reads by itself: the gate is set, and the card it calls for is drawn whole. No fixed wait, so a busy machine changes nothing. */
const settle = (connection: StudioConnection) =>
  act(async () => {
    await vi.waitFor(() => expect(connection.gate.kind).not.toBe("checking"), 10_000);
    await vi.dynamicImportSettled();
  });

describe("ConnectionProvider first-paint 401 guard", () => {
  it("does not fire an unauthenticated GET /studio/v1/info (401) on first paint when no token is held", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(JSON.stringify({ error: { code: "unauthorized", message: "no token" } }), {
          status: 401,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await settle(connection);

    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual(["http://127.0.0.1:4190/health"]);
    expect(urls.some((url) => url.includes("/studio/v1/info"))).toBe(false);
    expect(connection.gate).toEqual({ kind: "no-token", server: "dev" });
    expect(host.querySelector('[data-testid="gate"]')?.getAttribute("data-gate")).toBe("no-token");
    expect(host.querySelector('[data-testid="gate"]')?.getAttribute("data-server")).toBe("dev");
  });

  it("shows omega dev's own card, with its o key and key command, when the refusal of GET /health names omega dev", async () => {
    const message =
      "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project.";
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(JSON.stringify({ error: { code: "unauthorized", message } }), { status: 401 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await settle(connection);

    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "http://127.0.0.1:4190/health",
    ]);
    expect(connection.gate).toEqual({ kind: "no-token", via: "dev" });
    expect(host.querySelector("#gate-title")?.textContent).toBe(
      "Studio needs the Studio key to open.",
    );
    expect(host.textContent).toContain(
      "Press o in the terminal running omega dev to open Studio again",
    );
    expect(host.textContent).toContain("cat .omega/studio.key");
  });

  it("reads serve server kind from public GET /health when studio-serve-token meta is empty and no token is held", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/health")) {
        return new Response(
          JSON.stringify({ status: "ok", worker: "ready", deployment: null, stopped: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ error: { code: "unauthorized", message: "no token" } }),
        {
          status: 401,
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    meta = document.createElement("meta");
    meta.name = "studio-serve-token";
    meta.content = "";
    document.head.append(meta);

    const connection = new StudioConnection("http://127.0.0.1:8080", undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await settle(connection);

    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual(["http://127.0.0.1:8080/health"]);
    expect(urls.some((url) => url.includes("/studio/v1/info"))).toBe(false);
    expect(connection.gate).toEqual({ kind: "no-token", server: "serve" });
    expect(host.querySelector('[data-testid="gate"]')?.getAttribute("data-gate")).toBe("no-token");
    expect(host.querySelector('[data-testid="gate"]')?.getAttribute("data-server")).toBe("serve");
    expect(host.querySelector("#gate-title")?.textContent).toBe("Studio needs the server token.");
    expect(host.querySelector<HTMLInputElement>('[data-testid="gate-key"]')?.placeholder).toBe(
      "Paste the access token",
    );
    // This card's field has Show and Hide too, so a pasted token can be checked by eye on a phone.
    const field = host.querySelector<HTMLInputElement>('[data-testid="gate-key"]')!;
    const show = host.querySelector<HTMLButtonElement>('[data-testid="gate-key-show"]')!;
    expect([field.type, show.textContent, show.getAttribute("aria-pressed")]).toEqual(["password", "Show", "false"]);
    await act(async () => { show.click(); });
    expect([field.type, show.textContent, show.getAttribute("aria-pressed")]).toEqual(["text", "Hide", "true"]);
    await act(async () => { show.click(); });
    expect(field.type).toBe("password");
  });

  it("asks for the person's access key at once, without a request, when the page says that a person signs in here", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    meta = document.createElement("meta");
    meta.name = "studio-serve-token";
    meta.content = "sign-in";
    document.head.append(meta);
    const connection = new StudioConnection("http://127.0.0.1:8080", undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(connection.gate).toEqual({ kind: "no-token", served: true });
    expect(host.querySelector("h1")!.textContent).toBe("You're not signed in to this server.");
    expect(host.textContent).not.toMatch(/server token|--token-file|OMEGA_SERVE_TOKEN/);
    expect(host.querySelector('[data-testid="gate-problem"]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sets serve token gate without a first-paint 401 when studio-serve-token meta is present", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: "unauthorized", message: "no token" } }), {
          status: 401,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    meta = document.createElement("meta");
    meta.name = "studio-serve-token";
    meta.content = "env";
    document.head.append(meta);

    const connection = new StudioConnection("http://127.0.0.1:8080", undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await settle(connection);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(connection.gate).toEqual({ kind: "no-token", via: "serve" });
  });

  it("probes GET /studio/v1/info immediately when the connection holds a key and reaches ready", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(OK_INFO), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const connection = new StudioConnection("http://127.0.0.1:4190", VALID_KEY);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ReconnectView overlay={false} />
        </ConnectionProvider>,
      );
    });
    await settle(connection);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(connection.gate.kind).toBe("ready");
  });
});
