// @vitest-environment jsdom
// Add a model's keys (STUDIO-10X §6.16): the sheet lists the providers Studio has a credential for and where each comes
// from. A key given this session can be forgotten from the sheet (DELETE /studio/v1/model-keys/{provider}); a key from
// omega dev's environment cannot, and the sheet says where it comes from. A server without `model-keys` is never asked.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioModelKeys, type StudioProviderStatus } from "@omega/studio-protocol/client";
import { AddModelSheet } from "./AddModelSheet.js";
import type { StudioModelNeed } from "./model-access.js";

const f = vi.hoisted(() => ({
  capabilities: ["model-keys"] as string[],
  sent: [] as Array<{ method: string; path: string; body: unknown }>,
  answer: (_method: string, _path: string): unknown => undefined
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const api = { send: async (method: string, path: string, body?: unknown) => { f.sent.push({ method, path, body }); return f.answer(method, path); } };
  const connection = { get info() { return { capabilities: f.capabilities }; }, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) };
  return { ...actual, useConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }) };
});

const NEED: StudioModelNeed = {
  entryId: "support", model: "vertex:gemini-3.5-flash", ready: true, provider: { id: "google", name: "Google", keyLabel: "Gemini API key" },
  alternatives: [], setupCommand: "export GEMINI_API_KEY=<your Gemini API key>", setupNeedsRestart: false
};
const provider = (id: string, name: string, variable: string, set: boolean, source: StudioProviderStatus["source"]): StudioProviderStatus => ({
  id, name, keyLabel: `${name} API key`, credential: "api-key", prefixes: [id], variables: [{ name: variable, set }], source
});
const KEYS: StudioModelKeys = {
  providers: [provider("google", "Google", "GEMINI_API_KEY", false, "session"), provider("openai", "OpenAI", "OPENAI_API_KEY", true, "environment"),
    provider("anthropic", "Anthropic", "ANTHROPIC_API_KEY", false, null)]
};
const FORGOTTEN: StudioModelKeys = { providers: KEYS.providers.map((item) => (item.id === "google" ? { ...item, source: null } : item)) };

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined; host = undefined;
  f.capabilities = ["model-keys"]; f.sent = [];
});

async function open(need: StudioModelNeed = NEED, refused = true, done: (ready: boolean) => void = () => undefined): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<AddModelSheet agent="Support" need={need} refused={refused} done={done} />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return host;
}
const type = (page: HTMLElement, key: string) => act(async () => {
  const field = page.querySelector<HTMLInputElement>('[data-testid="add-model-key"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, key);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const row = (page: HTMLElement, id: string) => page.querySelector<HTMLElement>(`[data-testid="add-model-key-source"][data-provider="${id}"]`);
const forgetButtons = (page: HTMLElement) => [...page.querySelectorAll("button")].filter((button) => button.textContent === "Forget this key");

describe("forgetting a key given this session, from Add a model", () => {
  it("forget shows only for a session key and sends the forget op", async () => {
    f.answer = (method, path) => (path === "/studio/v1/model-keys" ? KEYS : method === "DELETE" ? FORGOTTEN : path.endsWith("/model-need") ? { ...NEED, ready: false } : undefined);
    const page = await open();
    expect(forgetButtons(page)).toHaveLength(1);
    expect(row(page, "google")?.contains(forgetButtons(page)[0]!)).toBe(true);
    await act(async () => { forgetButtons(page)[0]!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(f.sent.map((item) => `${item.method} ${item.path}`)).toEqual([
      "GET /studio/v1/model-keys", "DELETE /studio/v1/model-keys/google", "GET /studio/v1/entries/support/model-need"
    ]);
    expect(page.textContent).toContain("Forgot the Google key for this session.");
    expect(row(page, "google")).toBeNull();
    expect(forgetButtons(page)).toHaveLength(0);
    expect(page.textContent).toContain("Studio found no Google credentials in the environment it runs in.");
  });

  it("an environment key shows no Forget and says where it comes from", async () => {
    f.answer = (_method, path) => (path === "/studio/v1/model-keys" ? KEYS : undefined);
    const page = await open();
    const openai = row(page, "openai");
    expect(openai?.textContent).toContain("OPENAI_API_KEY");
    expect(openai?.textContent).toContain("omega dev's environment");
    expect(openai?.querySelector("button")).toBeNull();
    expect(row(page, "anthropic")).toBeNull();
  });

  it("a key kept by this sheet (provider unreachable) can be forgotten from it", async () => {
    let kept = false;
    f.answer = (method, path) => {
      if (method === "POST") { kept = true; throw new StudioClientError(503, "provider_unreachable", "Google could not be reached"); }
      return path === "/studio/v1/model-keys" ? (kept ? KEYS : FORGOTTEN) : undefined;
    };
    const page = await open({ ...NEED, ready: false }, false);
    expect(forgetButtons(page)).toHaveLength(0);
    const field = page.querySelector<HTMLInputElement>('[data-testid="add-model-key"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "AIza-not-a-real-key");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="add-model-continue"]')!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(f.sent.filter((item) => item.path === "/studio/v1/model-keys").map((item) => item.method)).toEqual(["GET", "POST", "GET"]);
    expect(row(page, "google")?.contains(forgetButtons(page)[0]!)).toBe(true);
  });

  it("a kept key goes on without the check: Send anyway reads the need and sends, without the key in another request", async () => {
    let kept = false;
    f.answer = (method, path) => {
      if (method === "POST") { kept = true; throw new StudioClientError(503, "provider_unreachable", "Google answered 404, so the key could not be checked."); }
      return path === "/studio/v1/model-keys" ? (kept ? KEYS : FORGOTTEN) : { ...NEED, ready: kept };
    };
    const done = vi.fn();
    const page = await open({ ...NEED, ready: false }, false, done);
    const anyway = () => page.querySelector<HTMLButtonElement>('[data-testid="add-model-send-anyway"]');
    expect(anyway(), "nothing to go on with yet").toBeNull();
    await type(page, "AIza-not-a-real-key");
    await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="add-model-continue"]')!.click(); });
    expect(done).not.toHaveBeenCalled();
    await act(async () => { anyway()!.click(); });
    expect(done).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.sent.filter((item) => item.method === "POST")).toHaveLength(1);
  });

  it("another key typed since is never passed over: Send anyway, which sends the kept one, goes, and Continue gives the new one", async () => {
    f.answer = (method, path) => {
      if (method === "POST") throw new StudioClientError(503, "provider_unreachable", "Google answered 404, so the key could not be checked.");
      return path === "/studio/v1/model-keys" ? KEYS : { ...NEED, ready: true };
    };
    const page = await open({ ...NEED, ready: false }, false);
    const anyway = () => page.querySelector('[data-testid="add-model-send-anyway"]');
    const next = () => act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="add-model-continue"]')!.click(); });
    await type(page, "AIza-made-up-1");
    await next();
    expect(anyway()).not.toBeNull();
    await type(page, "AIza-made-up-2");
    expect(anyway()).toBeNull();
    expect(page.querySelector('[data-testid="add-model-line"]')).toBeNull();
    await next();
    expect(anyway()).not.toBeNull();
    expect(f.sent.filter((item) => item.method === "POST").map((item) => (item.body as { key: string }).key)).toEqual(["AIza-made-up-1", "AIza-made-up-2"]);
  });

  it("nothing shown without the model-keys capability", async () => {
    f.answer = (_method, path) => (path === "/studio/v1/model-keys" ? KEYS : undefined);
    expect(forgetButtons(await open())).toHaveLength(1);
    act(() => root?.unmount()); host?.remove();
    f.capabilities = []; f.sent = [];
    const page = await open();
    expect(f.sent).toEqual([]);
    expect(page.querySelector('[data-testid="add-model-keys"]')).toBeNull();
    expect(forgetButtons(page)).toHaveLength(0);
  });
});
