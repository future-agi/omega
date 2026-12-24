// @vitest-environment jsdom
// The caller popover and a refused link name the tab's credential as the key page does: omega serve's is the server token, omega
// dev's the Studio key. A refused link says the tab stays signed in only while the tab holds a credential the server accepted.
// Deterministic component interactions with stubbed answers; not browser evidence.
import { StudioClientError, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallerPopover, keepWords } from "./CallerPopover.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { KeyLinkPrompt } from "./KeyLinkPrompt.js";
import { LinkKeyOffers } from "./link-offer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const info = (server: "omega serve" | "omega dev", caller: StudioCaller | undefined): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: server, version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024 },
  ...(caller === undefined ? {} : { caller })
}) as unknown as StudioInfo;
const SERVER_TOKEN = { name: "Deployment token", kind: "key", may: ["run"] } as StudioCaller;
const DEV_KEY = "a".repeat(43);
let root: Root | undefined;
let host: HTMLElement | undefined;
const done = () => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; };
afterEach(() => { done(); vi.restoreAllMocks(); });
async function mount(connection: StudioConnection, body: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>{body}</ConnectionProvider>));
  return host;
}
/** A tab whose own credential answered (`ready`) or was refused, with a link's credential the server refuses. */
async function refusedLink(server: "omega serve" | "omega dev", key: string, ready: boolean): Promise<string> {
  const connection = new StudioConnection(window.location.origin, key);
  if (ready) vi.spyOn(connection.api, "info").mockResolvedValue(info(server, server === "omega serve" ? SERVER_TOKEN : undefined));
  else vi.spyOn(connection.api, "info").mockRejectedValue(new StudioClientError(401, "unauthorized", "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, readable only by you, or in OMEGA_STUDIO_TOKEN when omega dev was started with it."));
  await connection.probe();
  const offers = new LinkKeyOffers(() => Promise.reject(new StudioClientError(401, "unauthorized", "no")));
  const page = await mount(connection, <KeyLinkPrompt offers={offers} />);
  await act(async () => { offers.offer("b".repeat(43)); });
  await vi.waitFor(() => expect(page.querySelector('[data-testid="link-offer-refused"]')).not.toBeNull());
  const text = page.querySelector('[data-testid="link-offer-refused"]')!.textContent ?? "";
  done();
  return text;
}
const BARE_KEY = /(?<!Studio )\bkey\b/i;

describe("the tab's credential by its name in the popover and on a refused link", () => {
  it("the serve popover says server token on every line, a dev link says Studio key, and a refused link claims a sign-in only when one holds", async () => {
    // The popover behind omega serve, signed in with its token: no line calls it a key.
    const connection = new StudioConnection(window.location.origin, "sk-serve-token");
    vi.spyOn(connection.api, "info").mockResolvedValue(info("omega serve", SERVER_TOKEN));
    await connection.probe();
    const page = await mount(connection, <CallerPopover caller={SERVER_TOKEN} capabilities={["runs"]} close={() => undefined} signOut={() => undefined} />);
    const popover = page.textContent ?? "";
    done();
    expect(/server token again/.test(popover), "the serve popover names its credential in what a new tab asks for").toBe(true);
    expect(/\bkey\b/i.test(popover), "the serve popover calls its credential nothing but the server token").toBe(false);
    expect(/Studio key again/.test(keepWords(true, null)), "omega dev's copied-link line names the Studio key").toBe(true);

    // A refused link in a signed-in tab names the server's credential.
    const serve = await refusedLink("omega serve", "sk-serve-token", true);
    expect(/server token was not accepted/.test(serve) && /stays signed in/.test(serve), "serve refusal names its credential").toBe(true);
    expect(/\bkey\b/i.test(serve), "serve refusal uses no other credential name").toBe(false);
    const dev = await refusedLink("omega dev", DEV_KEY, true);
    expect(/Studio key was not accepted/.test(dev) && /stays signed in/.test(dev), "dev refusal names its credential").toBe(true);
    expect(BARE_KEY.test(dev), "dev refusal uses no other credential name").toBe(false);
    // A tab whose own key was refused is not signed in: the refusal does not claim it stays so.
    const lost = await refusedLink("omega dev", DEV_KEY, false);
    expect(/not accepted/.test(lost), "the refusal is said").toBe(true);
    expect(/signed in/.test(lost), "no sign-in is claimed for a tab that holds none the server accepts").toBe(false);
  });
});
