// @vitest-environment jsdom
// A key that is not accepted reads one way everywhere: the sign-in card's refused or missing key, the popover's Use a different key
// refusal (401 or no answer) and the signed-in tab's wrong-link notice are one component (class key-problem: an icon and the words, an
// alert). The wrong-link notice is a titled toast ("Link not used") in the notices region at the page's edge, not a box over the page;
// Escape and Close close it and focus goes back where it was. Deterministic component interactions; not browser evidence.
import { StudioClientError, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header } from "../app/Header.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { linkKeyArrived } from "./key-links.js";
import { KeyLinkPrompt } from "./KeyLinkPrompt.js";
import { LinkKeyOffers } from "./link-offer.js";
import { NEXT_STEP_ACCESS_KEY, REJECTED_KEY, SIGNIN_EMPTY, SIGNIN_OLD_KEY } from "./reconnect-copy.js";
import { ReconnectView } from "./ReconnectView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const info = (caller: StudioCaller | null): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024 }, caller
}) as unknown as StudioInfo;
const ADA: StudioCaller = { name: "Ada Lovelace", kind: "user", id: "ada", may: ["run"] };
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals();
  window.sessionStorage.clear();
  await new Promise((resolve) => setTimeout(resolve, 30));
});
async function mount(connection: StudioConnection, element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>{element}</ConnectionProvider>));
  return host;
}
const find = (page: ParentNode, testid: string) => page.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
/** The one look: the component's class, its icon and an alert role. */
function expectKeyProblem(element: HTMLElement | null): void {
  expect(element, "the problem is shown").not.toBeNull();
  expect(element!.classList.contains("key-problem"), `${element!.dataset.testid} uses the one key-problem component`).toBe(true);
  expect(element!.getAttribute("role")).toBe("alert");
  expect(element!.querySelector("svg.key-problem-icon"), "with its icon").not.toBeNull();
}

/** A tab signed in as Ada that opens a link whose key the server refuses. */
async function wrongLink(): Promise<HTMLElement> {
  const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
  vi.spyOn(connection.api, "info").mockResolvedValue(info(ADA));
  await connection.probe();
  const offers = new LinkKeyOffers(() => Promise.reject(new StudioClientError(401, "unauthorized", "no valid identity")));
  const page = await mount(connection, <><main><h1>Agents</h1><button type="button" data-testid="page-button">Support</button></main><KeyLinkPrompt offers={offers} /></>);
  find(page, "page-button")!.focus();
  await act(async () => { linkKeyArrived("sk-eve-0666", connection, (key) => offers.offer(key)); });
  await vi.waitFor(() => expect(find(page, "link-offer-refused")).not.toBeNull());
  return page;
}

describe("a signed-in tab's wrong link key", () => {
  it("is a toast titled Link not used, in the notices region rather than over the page", async () => {
    const page = await wrongLink();
    const notice = find(page, "link-offer-refused")!;
    const title = notice.querySelector("h2");
    expect(title?.textContent).toBe("Link not used");
    expect(notice.textContent).toContain("The link's access key was not accepted. This tab stays signed in as Ada Lovelace (user ada).");
    const region = notice.closest(".toast-region");
    expect(region, "inside the toast region").not.toBeNull();
    expect(region!.tagName).toBe("SECTION");
    expect(region!.getAttribute("aria-label")).toBe("Notices");
    expect(notice.closest("main"), "not inside the page content").toBeNull();
    expectKeyProblem(notice);
  });

  it("closes on Escape and gives focus back", async () => {
    const page = await wrongLink();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(find(page, "link-offer-refused")).toBeNull();
    expect(document.activeElement).toBe(find(page, "page-button"));
  });

  it("closes with Close and gives focus back", async () => {
    const page = await wrongLink();
    await act(async () => { find(page, "link-offer-close")!.click(); });
    expect(find(page, "link-offer-refused")).toBeNull();
    expect(document.activeElement).toBe(find(page, "page-button"));
  });
});

describe("one look for a key problem", () => {
  it("the sign-in card's refused key and missing key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: "unauthorized", message: "This request carries no valid identity for this agent server." } }), { status: 401 })));
    const connection = new StudioConnection(window.location.origin, "sk-wrong-0001");
    await connection.probe();
    const page = await mount(connection, <ReconnectView overlay={false} />);
    const refused = find(page, "gate-problem");
    expect(refused?.textContent).toBe(`${SIGNIN_OLD_KEY} ${NEXT_STEP_ACCESS_KEY}`);
    expectKeyProblem(refused);
    await act(async () => { page.querySelector("form")!.requestSubmit(); });
    const missing = find(page, "gate-problem");
    expect(missing?.textContent).toBe(SIGNIN_EMPTY);
    expectKeyProblem(missing);
  });

  for (const [what, answer, words] of [
    ["refused", () => new Response(JSON.stringify({ error: { code: "unauthorized", message: "Unknown key" } }), { status: 401, headers: { "content-type": "application/json" } }), REJECTED_KEY],
    ["not answered", () => { throw new TypeError("Failed to fetch"); }, "The server did not answer. You are still signed in; try again."]
  ] as const) {
    it(`the popover's Use a different key, a key ${what}`, async () => {
      const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
      vi.spyOn(connection.api, "info").mockResolvedValue(info(ADA));
      await connection.probe();
      vi.stubGlobal("fetch", vi.fn(async () => answer()));
      const page = await mount(connection, <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} />);
      await act(async () => { find(page, "caller-chip")!.click(); });
      await vi.waitFor(() => expect(find(page, "caller-popover")).not.toBeNull());
      await act(async () => { find(page, "caller-switch-key")!.click(); });
      const field = find(page, "caller-key-field") as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "sk-wrong-9999");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { field.form!.requestSubmit(); });
      await vi.waitFor(() => expect(find(page, "caller-key-problem")?.textContent).toBe(words));
      expectKeyProblem(find(page, "caller-key-problem"));
    });
  }
});
