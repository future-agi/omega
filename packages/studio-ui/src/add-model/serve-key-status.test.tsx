// @vitest-environment jsdom
// Under omega serve (STUDIO-10X §6.16): the server reads credential status (`model-key-status`) but takes no key over
// the API (no `model-keys`). Before a send the page still asks whether the agent's model has a credential; when it has
// none, the sheet says so and what the deployment needs, and offers no way to paste or forget a key.
import { act, useEffect, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useModelGate, type ModelGate } from "./useModelGate.js";
import type { StudioModelNeed } from "./model-access.js";

const f = vi.hoisted(() => ({
  capabilities: ["model-key-status"] as string[],
  sent: [] as Array<{ method: string; path: string }>,
  need: undefined as unknown
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const api = { send: async (method: string, path: string) => { f.sent.push({ method, path }); return f.need; } };
  const connection = { get info() { return { capabilities: f.capabilities, server: { name: "omega serve" } }; }, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) };
  return { ...actual, useConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }) };
});

const NEED: StudioModelNeed = {
  entryId: "support", model: "openai:gpt-5-mini", ready: false, provider: { id: "openai", name: "OpenAI", keyLabel: "OpenAI API key", credential: "api-key" },
  alternatives: [], setupCommand: "export OPENAI_API_KEY=<your OpenAI API key>", setupNeedsRestart: true,
  models: [{ model: "openai:gpt-5-mini", provider: "openai", ready: false }]
};

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined; host = undefined;
  f.capabilities = ["model-key-status"]; f.sent = [];
});

function Page({ seen }: { readonly seen: (gate: ModelGate) => void }): ReactElement {
  const { gate, sheet } = useModelGate();
  useEffect(() => { seen(gate); }, [gate, seen]);
  return <div>{sheet}</div>;
}

async function render(): Promise<{ page: HTMLElement; gate: () => ModelGate }> {
  let current: ModelGate | undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Page seen={(gate) => { current = gate; }} />));
  return { page: host, gate: () => current! };
}

describe("model credentials under omega serve", () => {
  // The sheets load on demand; loading the module first lets one turn finish the load and the render after it.
  beforeAll(async () => { await import("./AddModelSheet.js"); });
  it("studio-ui under serve shows the need line and no Set/Forget", async () => {
    f.need = NEED;
    const { page, gate } = await render();
    expect(gate().beforeSend).toBeDefined();
    // A failure card offers no Add a model under serve: there is no key to give.
    expect(gate().addModel).toBeUndefined();
    let answer: Promise<boolean> | undefined;
    await act(async () => { answer = gate().beforeSend!({ id: "support", label: "Support" }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(f.sent).toEqual([{ method: "GET", path: "/studio/v1/entries/support/model-need" }]);
    const sheet = page.querySelector('[data-testid="add-model"]');
    expect(sheet?.textContent).toContain("Support is written for openai:gpt-5-mini. Studio found no OpenAI credential in this deployment's environment. If the project gets it another way, send anyway.");
    expect(sheet?.textContent).toContain("OPENAI_API_KEY");
    // No way to give or forget a key: no key field, no paste choice, no Forget.
    expect(page.querySelector('[data-testid="add-model-key"]')).toBeNull();
    expect(page.textContent).not.toMatch(/Paste|for this session|Forget this key/);
    expect([...page.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Forget this key");
    // Focus starts on Check again; Check again reads the need again and goes on once it is ready.
    expect(document.activeElement?.textContent).toBe("Check again");
    await act(async () => { [...page.querySelectorAll("button")].find((button) => button.textContent === "Check again")!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(page.querySelector('[data-testid="add-model-line"]')?.textContent).toBe("Studio still finds no OpenAI credential in this deployment's environment.");
    // Cancel stops the send.
    await act(async () => { [...page.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click(); });
    expect(await answer).toBe(false);
    // Once the deployment has the credential, Check again goes on with the send.
    let again: Promise<boolean> | undefined;
    await act(async () => { again = gate().beforeSend!({ id: "support", label: "Support" }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    f.need = { ...NEED, ready: true };
    await act(async () => { [...page.querySelectorAll("button")].find((button) => button.textContent === "Check again")!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(await again).toBe(true);
    expect(page.querySelector('[data-testid="add-model"]')).toBeNull();
    // omega dev (model-keys) keeps Add a model on failure cards.
    act(() => root?.unmount()); host?.remove();
    f.capabilities = ["model-keys", "model-key-status"];
    const dev = await render();
    expect(dev.gate().addModel).toBeDefined();
  });

  const button = (page: HTMLElement, words: string) => [...page.querySelectorAll("button")].find((item) => item.textContent === words);
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  async function ask(): Promise<{ page: HTMLElement; answer: Promise<boolean> }> {
    f.need = NEED;
    const { page, gate } = await render();
    let answer: Promise<boolean> | undefined;
    await act(async () => { answer = gate().beforeSend!({ id: "support", label: "Support" }); });
    await settle();
    return { page, answer: answer! };
  }

  it("under serve a not-ready need offers Send anyway and it sends", async () => {
    const { page, answer } = await ask();
    expect(button(page, "Send anyway")).toBeDefined();
    await act(async () => { button(page, "Send anyway")!.click(); });
    expect(await answer).toBe(true);
    expect(page.querySelector('[data-testid="add-model"]')).toBeNull();
    // Sending anyway asks nothing more of the server.
    expect(f.sent).toEqual([{ method: "GET", path: "/studio/v1/entries/support/model-need" }]);
  });

  it("under serve Check again re-reads the need and keeps Send anyway", async () => {
    const { page } = await ask();
    await act(async () => { button(page, "Check again")!.click(); });
    await settle();
    expect(f.sent.map((item) => item.path)).toEqual(["/studio/v1/entries/support/model-need", "/studio/v1/entries/support/model-need"]);
    expect(button(page, "Send anyway")).toBeDefined();
  });

  it("under serve Cancel does not send", async () => {
    const { page, answer } = await ask();
    expect(button(page, "Send anyway")).toBeDefined();
    await act(async () => { button(page, "Cancel")!.click(); });
    expect(await answer).toBe(false);
  });

  it("omega dev is unchanged: the paste sheet, no Send anyway", async () => {
    f.capabilities = ["model-keys", "model-key-status"];
    const { page } = await ask();
    expect(page.querySelector('[data-testid="add-model-key"]')).not.toBeNull();
    expect(button(page, "Send anyway")).toBeUndefined();
    expect(button(page, "Continue")).toBeDefined();
  });
});
