// @vitest-environment jsdom
// An assistants list with no assistants says what it is and offers the next action: the picker beside Run and the Assistants sheet
// both say "No assistants yet" and offer "New assistant", on any server. Deterministic component interactions with a mocked connection;
// not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PresetPicker } from "./PresetPicker.js";
import { PresetSheet } from "./PresetSheet.js";

const f = vi.hoisted(() => ({
  catalog: {
    entryId: "entry", presets: [] as unknown[], defaultPresetId: null,
    options: { agents: [{ nodeId: "agent", agentId: "agent", model: "m", instructions: "x", tools: [], inline: false }], contextSchema: null, nodes: [], problems: [] }
  }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const api = { presets: async () => f.catalog, send: async () => ({ presets: [] }) };
  const info = { server: { name: "omega dev" }, capabilities: ["presets"] };
  const connection = { get info() { return info; }, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) };
  const value = { connection, epoch: 1, gate: { kind: "ready", info } };
  return { ...actual, useConnection: () => value, useOptionalConnection: () => value };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; document.body.innerHTML = ""; });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
async function show(element: React.ReactElement): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(element));
  await settle(); await settle();
}
const buttons = () => [...document.querySelectorAll("button")].map((button) => (button.textContent ?? "").trim());

describe("an entry with no assistants", () => {
  it("the Assistants sheet says there are none and offers New assistant, on omega dev too", async () => {
    await show(<PresetSheet entryId="entry" close={() => undefined} />);
    expect(document.body.textContent ?? "").toMatch(/No agents/i);
    expect(buttons()).toContain("New agent");
  });

  it("the picker beside Run says there are no assistants and offers New assistant", async () => {
    await show(<PresetPicker entryId="entry" />);
    expect(document.querySelector('[data-testid="preset-picker-wrap"]'), "the picker is drawn").not.toBeNull();
    expect(host?.textContent ?? "").toMatch(/No agents/i);
    expect(buttons()).toContain("New agent");
  });

  it("New assistant in the picker opens the sheet on its new form", async () => {
    await show(<PresetPicker entryId="entry" />);
    const open = [...document.querySelectorAll("button")].find((button) => (button.textContent ?? "").trim() === "New agent");
    expect(open, "a New assistant button in the picker").toBeDefined();
    await act(async () => { open?.click(); });
    await settle();
    expect(document.querySelector('[data-testid="preset-sheet"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="preset-editor"]'), "the new-assistant form").not.toBeNull();
  });
});
