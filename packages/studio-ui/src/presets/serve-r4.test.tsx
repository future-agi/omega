// @vitest-environment jsdom
// Behind omega serve a scoped caller saves an assistant the policy does not show them: the sheet confirms the save and says why it is
// not in their list, instead of "No assistants exist in your view" alone. Name-only assistants are marked in the list and in the
// picker before any click. Deterministic component interactions with a mocked connection; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PresetPicker } from "./PresetPicker.js";
import { PresetSheet } from "./PresetSheet.js";

const f = vi.hoisted(() => ({ catalog: { entryId: "entry", presets: [] as unknown[], options: { agents: [], contextSchema: null, nodes: [], problems: [] } } }));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const api = {
    presets: async () => f.catalog,
    createPreset: async (_entry: string, request: { name: string }) => ({ id: "saved-1", entryId: "entry", name: request.name }),
    send: async () => ({ presets: [] })
  };
  const info = { server: { name: "omega serve" }, capabilities: ["presets"] };
  const connection = { get info() { return info; }, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) };
  const value = { connection, epoch: 1, gate: { kind: "ready", info } };
  return { ...actual, useConnection: () => value, useOptionalConnection: () => value };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; f.catalog.presets = []; });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
async function show(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(element));
  await settle(); await settle();
  return host;
}
function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("a save the scoped caller cannot see", () => {
  it("is confirmed, and the words name why it is not in the list", async () => {
    const page = await show(<PresetSheet entryId="entry" close={() => undefined} />);
    expect(page.querySelector('[data-testid="preset-none-visible"]')).not.toBeNull();
    await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="preset-new"]')?.click(); });
    await settle();
    await act(async () => { type(page.querySelector<HTMLInputElement>('[data-testid="preset-name"]')!, "Night shift"); });
    await act(async () => { page.querySelector<HTMLFormElement>('[data-testid="preset-editor"]')!.requestSubmit(); });
    await settle(); await settle();
    const note = page.querySelector('[data-testid="preset-saved-hidden"]');
    expect(note?.textContent).toMatch(/^Saved\. It isn't in your view because /);
    expect(note?.textContent).toMatch(/access rules|permission/i);
    expect(note?.getAttribute("role")).toBe("status");
  });
});

describe("a name-only assistant", () => {
  const nameOnly = { id: "other-1", entryId: "entry", name: "Billing helper" };
  it("is marked 'Name only' in the sheet's list and 'name only' in the picker before any click", async () => {
    f.catalog.presets = [nameOnly];
    const sheet = await show(<PresetSheet entryId="entry" close={() => undefined} />);
    const row = sheet.querySelector('[data-testid="preset-row-hidden"]');
    expect(row?.textContent).toContain("Name only");
    expect(row?.getAttribute("aria-label") ?? row?.textContent).toMatch(/can't run|cannot run|name only/i);
    act(() => root?.unmount()); host?.remove();
    const picker = await show(<PresetPicker entryId="entry" />);
    const option = [...picker.querySelectorAll("option")].find((item) => item.textContent?.includes("Billing helper"));
    expect(option?.textContent).toContain("name only");
    expect(option?.disabled).toBe(true);
  });
});
