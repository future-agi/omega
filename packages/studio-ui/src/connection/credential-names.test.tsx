// @vitest-environment jsdom
// Each credential has one name on the key page and in the caller popover: omega serve's credential is the server token, omega dev's is
// the Studio key (a link carrying it is the Studio link). An empty Open asks for that credential by name, and a #t= link whose token
// the page cannot take says so instead of opening a card with no word about it. Deterministic component interactions with a stubbed
// fetch; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioCaller } from "@omega/studio-protocol/client";
import { chipWords, signedInWords, signOutWords } from "./caller-words.js";
import { roleWords } from "./CallerPopover.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";
import { intakeToken } from "./token.js";

const SERVE_REFUSAL = "This request carries no valid bearer token for this agent server.";
const DEV_REFUSAL = "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, readable only by you, or in OMEGA_STUDIO_TOKEN when omega dev was started with it.";
const WRONG = "sk-wrong-0002";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const unmount = () => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; };
afterEach(() => { unmount(); vi.unstubAllGlobals(); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function show(refusal: string, key: string | undefined, linkRefused = false): Promise<HTMLElement> {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: refusal } }), { status: 401 }))));
  const connection = new StudioConnection("http://127.0.0.1:4190", key);
  if (linkRefused) connection.linkRefused = true;
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>));
  await settle();
  return host;
}
async function submit(page: HTMLElement, value: string): Promise<void> {
  const input = page.querySelector<HTMLInputElement>('[data-testid="gate-key"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { page.querySelector<HTMLFormElement>(".reconnect-form")!.requestSubmit(); });
  await settle(); await settle();
}
const problem = (page: HTMLElement) => page.querySelector('[data-testid="gate-problem"]')?.textContent ?? null;
const OTHER_THAN_SERVER_TOKEN = /Studio link|Studio key|Deployment token|\bkey\b/;
const OTHER_THAN_STUDIO_KEY = /server token|Deployment token|(?<!Studio |\.)\bkey\b/; // .omega/studio.key is a file name

describe("one name per credential", () => {
  it("names the server token and the Studio key alone, asks for each by name when empty, and says when a link's token is not taken", async () => {
    // omega serve: an empty Open, a refused token and the card around them say "server token" and nothing else.
    let page = await show(SERVE_REFUSAL, undefined);
    await submit(page, "  ");
    expect(problem(page) === "Paste the server token first.", "an empty serve submit asks for the serve credential by its name").toBe(true);
    unmount();
    page = await show(SERVE_REFUSAL, WRONG);
    expect(problem(page) === "That server token was not accepted. Check it and paste it again. If it still fails, ask your operator for a new server token.", "a refused serve credential is named as such").toBe(true);
    expect(OTHER_THAN_SERVER_TOKEN.test(page.textContent ?? ""), "the serve card uses no other credential name").toBe(false);
    unmount();

    // omega dev: an empty Open, a refused key and the card say "Studio key" (or the link that carries it).
    page = await show(DEV_REFUSAL, undefined);
    expect(OTHER_THAN_STUDIO_KEY.test(page.textContent ?? ""), "the dev card uses no other credential name").toBe(false);
    await submit(page, "");
    expect(problem(page) === "Paste the Studio link or key first.", "an empty dev submit asks for what its field asks for").toBe(true);
    await submit(page, "nonsense");
    expect(problem(page) === "That is not a Studio link or Studio key.", "a dev paste of the wrong shape names the dev credential").toBe(true);
    unmount();
    page = await show(DEV_REFUSAL, "a".repeat(43));
    // The refusal itself is neutral on every card ("That key was not accepted."): the page cannot tell an old key from one never issued.
    expect(problem(page) === "That key was not accepted. Check it and paste it again.", "the refused dev card says the key was not accepted").toBe(true);
    expect(OTHER_THAN_STUDIO_KEY.test((page.textContent ?? "").replace("That key was not accepted.", "")), "the refused dev card uses no other credential name").toBe(false);
    unmount();

    // A #t= link whose token the page cannot take: the intake reports it, and the card says it.
    const replaced: string[] = [];
    const intake = intakeToken({ hash: "#t=wr ng&/e/x", pathname: "/", search: "" }, { replaceState: (_d, _u, url) => { replaced.push(String(url)); } }, undefined);
    expect(intake.token === undefined && intake.linkRefused === true, "a link token of the wrong shape is reported, not dropped").toBe(true);
    expect(intakeToken({ hash: "#/e/x", pathname: "/", search: "" }, { replaceState: () => undefined }, undefined).linkRefused === true, "no link token, nothing to report").toBe(false);
    page = await show(SERVE_REFUSAL, undefined, true);
    expect(problem(page) === "That link's token was not accepted.", "the card says the link's token was not taken").toBe(true);
    unmount();

    // The caller popover and chip: omega serve's token is the server token there too.
    const token = { name: "Deployment token", kind: "key" } as StudioCaller;
    expect(chipWords(token) === "Server token", "the chip names the serve credential").toBe(true);
    expect(signedInWords(token) === "Signed in with the server token", "the popover title names the serve credential").toBe(true);
    expect(signOutWords(token) === "Use a different server token", "the popover action names the serve credential").toBe(true);
    expect(roleWords(token).startsWith("Server token"), "the popover role names the serve credential").toBe(true);
  });
});

describe("a link's refused token is said about the link only", () => {
  it("is not said when the card is about the tab's own refused key, and is said once only", async () => {
    // A malformed link in a tab whose stored Studio key the server later refuses: the card is about that key, not the link.
    let page = await show(DEV_REFUSAL, "a".repeat(43), true);
    expect(problem(page) === "That link's token was not accepted.", "a refused stored key is not reported as the link's").toBe(false);
    unmount();
    // A card that is about the link says it, and a later card does not say it again.
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: SERVE_REFUSAL } }), { status: 401 }))));
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    connection.linkRefused = true;
    await connection.probe();
    const render = async () => {
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      await act(async () => root!.render(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>));
      await settle();
      return host;
    };
    page = await render();
    expect(problem(page) === "That link's token was not accepted.", "the card about the link says so").toBe(true);
    unmount();
    page = await render();
    expect(problem(page), "the link's refusal is said once").toBe(null);
  });
});
