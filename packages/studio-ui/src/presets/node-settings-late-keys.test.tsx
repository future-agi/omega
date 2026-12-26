// @vitest-environment jsdom
// Settings for a node: a Save that comes before the server has said which providers have a key waits for that answer, so a model
// that cannot run here is refused in words and never saved. The connection and the preset store are mocked; the hook is the real one.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioModelKeys, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { NodeSettings } from "./NodeSettings.js";

const h = vi.hoisted(() => ({
  /** The answers to `GET /studio/v1/model-keys`, in the order they were asked for. */
  asked: [] as { readonly answer: (keys: unknown) => void; readonly fail: () => void }[],
  presets: undefined as unknown,
  createPreset: vi.fn(),
}));
vi.mock("../connection/ConnectionProvider.js", () => {
  const api = {
    send: (method: string, path: string) =>
      new Promise((resolve, reject) => {
        expect([method, path]).toEqual(["GET", "/studio/v1/model-keys"]);
        h.asked.push({ answer: resolve, fail: () => reject(new Error("The server went away.")) });
      }),
  };
  const connection = {
    info: { server: { name: "omega dev" }, capabilities: ["presets", "model-keys"] },
    call: (request: (client: typeof api) => Promise<unknown>) => request(api),
  };
  const value = { connection, epoch: 1, gate: { kind: "ready", info: connection.info } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("./usePresets.js", () => ({ usePresets: () => h.presets }));
vi.mock("../add-model/ModelCreditsNote.js", () => ({ ModelCreditsNote: () => null }));
vi.mock("../fork/RerunFromStep.js", () => ({ RerunFromStep: () => null }));

const catalog = {
  protocol: "studio-presets/1",
  entryId: "entry",
  defaultPresetId: null,
  presets: [],
  options: {
    agents: [
      {
        nodeId: "draft",
        agentId: "writer",
        model: "own-model",
        instructions: "Answer.",
        tools: [],
        inline: false,
      },
    ],
    contextSchema: null,
    bridgeConfigurable: true,
    problems: [],
  },
} as unknown as StudioPresetCatalog;
const keys = (source: "session" | null): StudioModelKeys =>
  ({
    providers: [{ id: "openai", name: "OpenAI", prefixes: ["openai"], source }],
  }) as unknown as StudioModelKeys;
const REFUSED =
  "openai:gpt-5 runs on OpenAI, and no credential for it is set here. Add one first, or pick another model.";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement;
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  h.asked.length = 0;
});
const q = (testId: string) => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

/** The form, with `openai:gpt-5` typed and Save pressed before any answer about keys. */
async function saveAtOnce(): Promise<void> {
  h.createPreset
    .mockReset()
    .mockResolvedValue({ id: "p1", name: "Draft settings", activeVersion: 1 });
  h.presets = {
    catalog,
    chosen: null,
    choose: vi.fn(),
    version: null,
    write: (call: (api: { createPreset: typeof h.createPreset }) => Promise<unknown>) => call(h),
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <NodeSettings
        entryId="entry"
        nodeId="draft"
        graph={undefined}
        run={undefined}
        where={undefined}
        close={() => undefined}
        openRun={() => undefined}
      />,
    ),
  );
  const box = q("settings-model") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      box,
      "openai:gpt-5",
    );
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => q("settings-save")!.click());
  expect(h.createPreset).not.toHaveBeenCalled();
  expect(q("settings-save")!.getAttribute("aria-busy")).toBe("true");
}

describe("a Save before the list of keys has come", () => {
  it("saves nothing when that model has no key, and says so", async () => {
    await saveAtOnce();
    await act(async () => h.asked.forEach(({ answer }) => answer(keys(null))));
    expect(q("settings-problem")?.textContent).toBe(REFUSED);
    expect(h.createPreset).not.toHaveBeenCalled();
    expect(q("settings-save")!.getAttribute("aria-busy")).toBe("false");
  });

  it("saves once when it has one", async () => {
    await saveAtOnce();
    await act(async () => h.asked.forEach(({ answer }) => answer(keys("session"))));
    expect(q("settings-problem")).toBeNull();
    expect(h.createPreset).toHaveBeenCalledTimes(1);
    expect(h.createPreset.mock.calls[0]![1]).toMatchObject({
      config: { nodes: { draft: { model: "openai:gpt-5" } } },
    });
  });

  it("saves when the server cannot say, as on one that never could", async () => {
    await saveAtOnce();
    await act(async () => h.asked.forEach(({ fail }) => fail()));
    expect(h.createPreset).toHaveBeenCalledTimes(1);
  });
});
