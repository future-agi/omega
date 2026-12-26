// @vitest-environment jsdom
// A shared link that opens nothing (its key is not the server's any more, or it was opened without one): the reader has neither
// the project nor its terminal, so the card names no key file, no command and no field, only whom to ask. The page of who runs
// omega dev keeps its card. Component tests with a stubbed fetch; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLooksOnly } from "../run/reader-words.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
/** The server's own words (studio auth/visitors.ts VISITOR_NO_KEY and VISITOR_REFUSAL; auth/request-gate.ts). */
const NO_KEY =
  "This link does not open Studio. Ask the person who sent you this link for a new one.";
const LOOKING = "This is a shared link. It is for looking only.";
const DEV =
  "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project";
const refused = (status: number, message: string) => () =>
  new Response(JSON.stringify({ error: { code: "unauthorized", message } }), { status });

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  setLooksOnly(false);
  vi.unstubAllGlobals();
});

async function show(connection: StudioConnection, overlay = false): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <ConnectionProvider connection={connection}>
        <ReconnectView overlay={overlay} />
      </ConnectionProvider>,
    ),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return host;
}

function expectVisitorsCard(page: HTMLElement): void {
  expect(page.querySelector("#gate-title")?.textContent).toBe("This link does not open Studio.");
  expect(page.querySelector("#gate-body")?.textContent).toBe(
    "Ask the person who sent you this link for a new one.",
  );
  expect(page.textContent).not.toMatch(/omega|\.key|terminal|paste/i);
  expect(page.querySelectorAll("input, button, code")).toHaveLength(0);
}

describe("a shared link that does not open", () => {
  it("says whom to ask when its key is an old one", async () => {
    vi.stubGlobal("fetch", async () => refused(401, NO_KEY)());
    const connection = new StudioConnection("http://127.0.0.1:4190", "old");
    expect(await connection.probe()).toEqual({ kind: "rejected", shared: true });
    expectVisitorsCard(await show(connection));
  });

  it("says the same without a key, where the server's health is closed to visitors", async () => {
    vi.stubGlobal("fetch", async () => refused(403, LOOKING)());
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    expect(await connection.requireKey()).toEqual({ kind: "no-token", shared: true });
    expectVisitorsCard(await show(connection));
  });

  it("tells who runs omega dev where the key is, as before", async () => {
    vi.stubGlobal("fetch", async () => refused(401, DEV)());
    const connection = new StudioConnection("http://127.0.0.1:4190", "old");
    expect(await connection.probe()).toEqual({ kind: "rejected", via: "dev" });
    expect((await show(connection)).textContent).toContain(".omega/studio.key");
  });

  it("does not tell a visitor to restart anything when the server stops answering", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ supported: ["1.0"], server: { name: "omega dev" }, sharedLink: true }),
    );
    const connection = new StudioConnection("http://127.0.0.1:4190", "k");
    await connection.probe();
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("gone");
    });
    await connection.probe();
    const page = await show(connection, true);
    expect(page.textContent).toContain("Studio is not answering now.");
    expect(page.textContent).not.toMatch(/omega|restart/i);
  });
});
