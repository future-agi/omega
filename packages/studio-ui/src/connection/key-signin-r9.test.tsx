// @vitest-environment jsdom
// The key card's error path: a stale problem goes as soon as the field is edited; a project sign-in names its credential "access key"
// throughout and omega serve's card "server token"; a key this tab had kept that stops working says so by the project's name (not
// "check it and paste it again"), and every refusal ends with the next step. The key field has a Show toggle. Deterministic
// component interactions; not browser evidence.
import { StudioClientError, type StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";
import { intakeToken, KEY_PROJECT_STORAGE_KEY, TOKEN_STORAGE_KEY } from "./token.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const SIGNIN_401 = "This request carries no valid identity for this agent server.";
const SERVE_401 = "Missing or invalid bearer token for this agent server.";
const info = (): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024 },
  caller: { name: "Ada Lovelace", kind: "user", id: "ada", may: ["run"] }
}) as unknown as StudioInfo;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals();
  window.sessionStorage.clear();
  // A later intake with nothing stored: no key this tab had kept.
  intakeToken({ hash: "", pathname: "/", search: "" }, { replaceState: () => undefined }, window.sessionStorage);
});
const refusing = (message: string) => vi.fn(async () => new Response(JSON.stringify({ error: { code: "unauthorized", message } }), { status: 401 }));
async function mount(connection: StudioConnection): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><ReconnectView overlay={connection.wasReady} /></ConnectionProvider>));
  return host;
}
const find = (page: ParentNode, testid: string) => page.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
async function type(page: HTMLElement, value: string): Promise<void> {
  const field = find(page, "gate-key") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = (page: HTMLElement) => act(async () => { page.querySelector("form")!.requestSubmit(); });
/** A sign-in card for a key this tab was handed (not kept from before). */
async function signinCard(message = SIGNIN_401): Promise<HTMLElement> {
  vi.stubGlobal("fetch", refusing(message));
  const connection = new StudioConnection(window.location.origin, "sk-wrong-0001");
  await connection.probe();
  return mount(connection);
}

describe("a stale key problem", () => {
  it("goes as soon as the key field is edited: a refused key, an empty submit, a pasted key refused", async () => {
    const page = await signinCard();
    expect(find(page, "gate-problem")).not.toBeNull();
    await type(page, "s");
    expect(find(page, "gate-problem"), "the refused key's line goes on the first edit").toBeNull();
    expect(find(page, "gate-key")!.getAttribute("aria-invalid")).toBe("false");
    await type(page, "");
    await submit(page);
    expect(find(page, "gate-problem")).not.toBeNull();
    await type(page, "sk-");
    expect(find(page, "gate-problem"), "the empty submit's line goes on the next edit").toBeNull();
    await type(page, "sk-other-0002");
    await submit(page);
    await vi.waitFor(() => expect(find(page, "gate-problem")).not.toBeNull());
    await type(page, "sk-other-0003");
    expect(find(page, "gate-problem"), "a pasted key's refusal goes on the next edit").toBeNull();
  });
});

describe("one term per server kind", () => {
  it("a project sign-in says access key in every problem line, never Studio link or key", async () => {
    const page = await signinCard();
    expect(find(page, "gate-problem")!.textContent).toContain("That access key was not accepted.");
    await submit(page);
    expect(find(page, "gate-problem")!.textContent).toBe("Paste your access key first.");
    await type(page, "https://example.test/#nothing");
    await submit(page);
    expect(find(page, "gate-problem")!.textContent).toBe("That is not an access key or a Studio link.");
    expect(page.textContent).not.toMatch(/Studio link or key|server token/);
  });

  it("omega serve's token server says server token, and no access key", async () => {
    const page = await signinCard(SERVE_401);
    expect(find(page, "gate-problem")!.textContent).toContain("That server token was not accepted.");
    await submit(page);
    expect(find(page, "gate-problem")!.textContent).toBe("Paste the server token first.");
    expect(page.textContent).not.toMatch(/access key/);
  });
});

describe("after a rejection, the next step", () => {
  it("a refused key ends with asking the operator, in the card's own term", async () => {
    expect(find(await signinCard(), "gate-problem")!.textContent).toContain("If it still fails, ask your operator for a new access key.");
    act(() => root?.unmount());
    expect(find(await signinCard(SERVE_401), "gate-problem")!.textContent).toContain("If it still fails, ask your operator for a new server token.");
    act(() => root?.unmount());
    // A refusal that names no server, its /health refused too, shows the base key card (omega dev's): its title, and no
    // problem line before a pasted key is refused.
    const unnamed = await signinCard("Unknown key");
    expect(unnamed.querySelector("#gate-title")?.textContent).toBe("This tab lost its connection to omega dev.");
    expect(find(unnamed, "gate-problem")).toBeNull();
  });
});

describe("a key this tab had kept that stops working", () => {
  it("mid-session: says the key for the project is no longer accepted, not check it and paste it again", async () => {
    const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
    const asked = vi.spyOn(connection.api, "info").mockResolvedValue(info());
    await connection.probe();
    const page = await mount(connection);
    asked.mockRejectedValue(new StudioClientError(401, "unauthorized", SIGNIN_401));
    await act(async () => { await connection.probe(); });
    const problem = find(page, "gate-problem")!.textContent;
    expect(problem).toContain("Your key for support-desk is no longer accepted.");
    expect(problem).toContain("If it still fails, ask your operator for a new access key.");
    expect(problem).not.toContain("Check it and paste it again");
  });

  it("on a reload: the kept key's project name, or the key this tab was using when no name is known", async () => {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, "sk-ada-0001");
    const { token } = intakeToken({ hash: "", pathname: "/", search: "" }, { replaceState: () => undefined }, window.sessionStorage);
    vi.stubGlobal("fetch", refusing(SIGNIN_401));
    const connection = new StudioConnection(window.location.origin, token);
    await connection.probe();
    const page = await mount(connection);
    expect(find(page, "gate-problem")!.textContent).toContain("The key this tab was using is no longer accepted.");
    expect(find(page, "gate-problem")!.textContent).not.toContain("Check it and paste it again");
    act(() => root?.unmount());
    // The tab kept the project its key opened before the reload: the card names it.
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, "sk-ada-0001");
    window.sessionStorage.setItem(KEY_PROJECT_STORAGE_KEY, "support-desk");
    const again = intakeToken({ hash: "", pathname: "/", search: "" }, { replaceState: () => undefined }, window.sessionStorage);
    const reloaded = new StudioConnection(window.location.origin, again.token);
    await reloaded.probe();
    expect(find(await mount(reloaded), "gate-problem")!.textContent).toContain("Your key for support-desk is no longer accepted.");
  });

  it("a key pasted in the card and refused keeps check it and paste it again", async () => {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, "sk-ada-0001");
    const { token } = intakeToken({ hash: "", pathname: "/", search: "" }, { replaceState: () => undefined }, window.sessionStorage);
    vi.stubGlobal("fetch", refusing(SIGNIN_401));
    const connection = new StudioConnection(window.location.origin, token);
    await connection.probe();
    const page = await mount(connection);
    await type(page, "sk-other-0002");
    await submit(page);
    await vi.waitFor(() => expect(find(page, "gate-problem")?.textContent).toContain("That access key was not accepted. Check it and paste it again."));
  });
});

describe("the gate's key field", () => {
  it("has a Show toggle that reveals the paste, pressed state said", async () => {
    const page = await signinCard();
    const show = find(page, "gate-key-show")!;
    const field = find(page, "gate-key") as HTMLInputElement;
    expect(show.tagName).toBe("BUTTON");
    expect(show.textContent).toBe("Show");
    expect(show.getAttribute("aria-controls")).toBe("gate-key");
    expect(show.getAttribute("aria-pressed")).toBe("false");
    expect(field.type).toBe("password");
    await act(async () => { show.click(); });
    expect(show.getAttribute("aria-pressed")).toBe("true");
    expect(field.type).toBe("text");
  });
});

describe("the signed-out note", () => {
  /** The card a tab that signed out reloads into: fresh modules, the sign-out mark kept, and no key. */
  async function afterSignOut(message: string): Promise<string | null | undefined> {
    vi.resetModules();
    window.sessionStorage.setItem("omega.studio.signedOut", "out");
    vi.stubGlobal("fetch", refusing(message));
    const fresh = { connection: await import("./connection.js"), provider: await import("./ConnectionProvider.js"), view: await import("./ReconnectView.js") };
    const connection = new fresh.connection.StudioConnection(window.location.origin, undefined);
    await connection.probe();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<fresh.provider.ConnectionProvider connection={connection}><fresh.view.ReconnectView overlay={false} /></fresh.provider.ConnectionProvider>));
    const words = find(host, "gate-signed-out")?.textContent;
    act(() => root?.unmount()); host.remove();
    return words;
  }

  it("names the card's own credential: the access key on a sign-in, the server token on omega serve", async () => {
    const signin = await afterSignOut(SIGNIN_401);
    expect(signin).toBe("You signed out. To sign back in, open the link your operator sent or paste your access key below.");
    const serve = await afterSignOut(SERVE_401);
    expect(serve).toBe("You signed out. To sign back in, paste the server token below.");
    const neutral = await afterSignOut("Unknown key");
    expect(neutral).toBe("You signed out. To sign back in, open your Studio link again or paste your key below.");
  });
});
