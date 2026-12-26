// @vitest-environment jsdom
import { act, useRef, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KEYS_PATH, needPath, type StudioModelNeed } from "./model-access.js";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const api = { send };
  const connection = { info: { capabilities: ["model-keys"] }, call: (read: (client: typeof api) => unknown) => read(api) };
  return { useConnection: () => ({ connection }) };
});

const entry = { id: "support", label: "Support" };
const missing: StudioModelNeed = {
  entryId: entry.id, model: "test:example", ready: false, alternatives: [], setupCommand: null,
  provider: { id: "test", name: "Example", keyLabel: "Example key" }
};

const cleanups: Array<() => void> = [];
let releaseChunk: () => void;
beforeEach(() => {
  vi.resetModules();
  const held = new Promise<void>((resolve) => { releaseChunk = resolve; });
  // Hold the module import only; the shell, loaded sheet, and Schedules use the real modal stack.
  vi.doMock("../app/lazy-chunk.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../app/lazy-chunk.js")>();
    const importChunk: typeof actual.importChunk = async (retry, name, load) => {
      if (name === "addmodelsheet") await held;
      return actual.importChunk(retry, name, load);
    };
    return { ...actual, importChunk };
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom has no layout; model the dialogs and their controls as laid out.
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  releaseChunk();
  await vi.dynamicImportSettled();
  vi.doUnmock("../app/lazy-chunk.js");
  send.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type UseFocus = typeof import("../app/useModalFocus.js").useModalFocus;

function Schedules({ close, useModalFocus }: { close: () => void; useModalFocus: UseFocus }): ReactElement {
  const frame = useRef<HTMLDivElement>(null);
  useModalFocus(frame, close, "button");
  return <div ref={frame} role="dialog" aria-modal="true" aria-label="Schedules">
    <button onClick={close}>Close Schedules</button><button>New schedule</button>
  </div>;
}

// Run several inputs checks its model from within its own modal, which the gate must be able to cover.
function Batch({ check, close, useModalFocus }: { check: () => void; close: () => void; useModalFocus: UseFocus }): ReactElement {
  const frame = useRef<HTMLDivElement>(null);
  useModalFocus(frame, close, "button");
  return <div ref={frame} role="dialog" aria-modal="true" aria-label="Run several inputs">
    <button id="batch-check" onClick={check}>Run inputs</button>
  </div>;
}

async function mount() {
  const { useModelGate } = await import("./useModelGate.js");
  const { useModalFocus } = await import("../app/useModalFocus.js");
  function Page(): ReactElement {
    const { gate, sheet } = useModelGate();
    const [schedules, setSchedules] = useState(false);
    const [batch, setBatch] = useState(false);
    const check = () => { void gate.beforeSend?.(entry); };
    return <>
      <header><button id="schedules" onClick={() => setSchedules(true)}>Schedules</button>
        {schedules && <Schedules close={() => setSchedules(false)} useModalFocus={useModalFocus} />}</header>
      <button id="example" onClick={check}>Try example</button>
      <button id="batch" onClick={() => setBatch(true)}>Run several inputs</button>
      {batch && <Batch check={check} close={() => setBatch(false)} useModalFocus={useModalFocus} />}
      {sheet}
    </>;
  }
  const checks: Array<(need: StudioModelNeed) => void> = [];
  send.mockImplementation((method: string, path: string) => {
    if (method === "GET" && path === needPath(entry.id)) return new Promise<StudioModelNeed>((resolve) => { checks.push(resolve); });
    if (method === "GET" && path === KEYS_PATH) return Promise.resolve({ providers: [] });
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => { root.render(<Page />); });
  const find = (selector: string) => host.querySelector<HTMLElement>(selector);
  const get = (selector: string) => {
    const element = find(selector);
    if (element === null) throw new Error(`Missing control: ${selector}`);
    return element;
  };
  const activate = async (selector: string) => {
    const control = get(selector);
    await act(async () => { control.focus(); control.click(); });
  };
  const answerMissing = async () => {
    expect(checks).toHaveLength(1);
    const resolve = checks.shift()!;
    // The sheet's chunk is asked for as the sheet first opens: a chunk that is not held is in by the end of this.
    await act(async () => { resolve(missing); });
    await act(async () => { await vi.dynamicImportSettled(); });
  };
  const schedules = () => find('[aria-label="Schedules"]');
  const showSchedules = async () => {
    await activate("#schedules");
    const close = get('[aria-label="Schedules"] button');
    expect(document.activeElement).toBe(close);
    return close;
  };
  const model = () => find('[aria-labelledby="add-model-title"]');
  return { get, activate, answerMissing, schedules, showSchedules, model };
}

async function press(key: string, shiftKey = false) {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
  });
}

async function loadChunk() {
  await act(async () => { releaseChunk(); await vi.dynamicImportSettled(); });
}

it("keeps a delayed Add a model shell and its loaded replacement under Schedules", async () => {
  const { activate, answerMissing, schedules, showSchedules, model } = await mount();
  await activate("#example");
  const close = await showSchedules();
  await answerMissing();
  expect(model()?.getAttribute("aria-busy")).toBe("true");
  expect.soft(document.activeElement).toBe(close);
  await act(async () => { (document.activeElement as HTMLElement).blur(); });
  await press("Tab");
  expect.soft(document.activeElement).toBe(close);
  await act(async () => { close.focus(); });
  await loadChunk();
  expect(model()?.querySelector('[data-testid="add-model-key"]')).toBeInstanceOf(HTMLInputElement);
  expect.soft(document.activeElement).toBe(close);
  await press("Escape");
  expect.soft(schedules()).toBeNull();
  expect(model()).not.toBeNull();
});

it("keeps a delayed Add a model result from taking focus, Tab, or Escape from Schedules with the chunk loaded", async () => {
  const { activate, answerMissing, get, schedules, showSchedules, model } = await mount();
  await loadChunk();
  // Native Enter activation of the Home example dispatches a click; exercise the same handler here.
  await activate("#example");
  expect(model()).toBeNull();
  const close = await showSchedules();
  await answerMissing();
  expect(model()?.querySelector('[data-testid="add-model-key"]')).toBeInstanceOf(HTMLInputElement);
  expect.soft(document.activeElement).toBe(close);
  await act(async () => { (document.activeElement as HTMLElement).blur(); });
  expect(document.activeElement).toBe(document.body);
  await press("Tab", true);
  expect.soft(document.activeElement).toBe(get('[aria-label="Schedules"] button:last-child'));
  await press("Tab");
  expect.soft(document.activeElement).toBe(close);
  await press("Escape");
  expect.soft(schedules()).toBeNull();
  expect(model()).not.toBeNull();
  await press("Escape");
  expect(model()).toBeNull();
});

it("opens Add a model over the batch sheet that requested the model check", async () => {
  const { activate, answerMissing, get, model } = await mount();
  await loadChunk();
  await activate("#batch");
  await activate("#batch-check");
  await answerMissing();
  expect(document.activeElement).toBe(get('[data-testid="add-model-key"]'));
  await press("Escape");
  expect(model()).toBeNull();
  expect(document.activeElement).toBe(get("#batch-check"));
});

it("leaves focus in Schedules when Set it up yourself returns a missing result in the covered model sheet", async () => {
  const { activate, answerMissing, get, showSchedules } = await mount();
  await loadChunk();
  await activate("#example");
  await answerMissing();
  expect(document.activeElement).toBe(get('[data-testid="add-model-key"]'));
  await activate('[data-way="self"] input');
  await press("r");
  expect(get('[data-testid="add-model-continue"]').matches(":disabled")).toBe(true);
  const close = await showSchedules();
  await answerMissing();
  expect(get('[data-testid="add-model-line"]').getAttribute("role")).toBe("alert");
  expect(document.activeElement).toBe(close);
});
