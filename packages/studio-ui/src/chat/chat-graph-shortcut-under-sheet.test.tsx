// @vitest-environment jsdom
// R6-10: the `g` Chat/Graph shortcut asks the shared modal rule, as the Timing shortcut does: with a sheet open and
// focus on the body, `g` leaves the chat where it is.
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { register, release } from "../app/modal-stack.js";
import type { EntryViewProps } from "../app/EntryView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { api: {} }, epoch: 0 }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { runs: {} } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../app/hooks.js", () => ({
  useLoad: () => ({ state: "ready", value: { kind: "agent", label: "Helper", runnable: true } }),
}));
vi.mock("../app/EntryView.js", () => ({ EntryView: () => <main>graph</main> }));
vi.mock("../interrupts/DecisionPanel.js", () => ({ DecisionPanel: () => null }));
vi.mock("@omega/studio-adapter-omega-agents/browser", () => ({ OmegaAgentObserved: () => null }));
vi.mock("../failure/load-problem.js", () => ({ entryLoadProblem: () => undefined }));
vi.mock("../story/agent-name.js", () => ({ keptEntryLabel: () => "Helper" }));
vi.mock("../story/run-defaults.js", () => ({ runDefaults: () => undefined }));
vi.mock("../story/useStepCalls.js", () => ({ useStepCalls: () => undefined }));
vi.mock("./ChatView.js", () => ({ ChatView: () => <main>chat</main> }));
vi.mock("./ModeToggle.js", () => ({ ModeToggle: () => null }));
vi.mock("./chat.css", () => ({}));

const { ChatScreen } = await import("./ChatScreen.js");

function Sheet() {
  const frame = useRef<HTMLElement | null>(null);
  return <section ref={(element) => {
    if (element !== null && frame.current === null) { frame.current = element; register(element, null); }
    if (element === null && frame.current !== null) { release(frame.current); frame.current = null; }
  }} role="dialog" aria-modal="true" aria-label="Schedules"><button type="button">Close</button></section>;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function mount(sheet: boolean) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const navigate = vi.fn();
  const props = { route: { kind: "entry", entryId: "helper", xray: 0 }, entryId: "helper", navigate } as unknown as EntryViewProps;
  const render = (open: boolean) => act(async () => { root.render(<><ChatScreen {...props} />{open && <Sheet />}</>); });
  await render(sheet);
  cleanups.push(async () => { await act(async () => { root.unmount(); }); host.remove(); });
  return { host, navigate, render };
}

const press = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "g", bubbles: true, cancelable: true }));

it("switches Chat to Graph on `g` with nothing open", async () => {
  const { navigate } = await mount(false);
  expect(press()).toBe(false);
  expect(navigate).toHaveBeenCalledTimes(1);
});

it("ignores `g` with focus on the body while a sheet is open over the chat", async () => {
  const { host, navigate, render } = await mount(true);
  const sheet = host.querySelector<HTMLElement>('[aria-label="Schedules"]')!;
  vi.spyOn(sheet, "getClientRects").mockReturnValue([sheet.getBoundingClientRect()] as unknown as DOMRectList);
  (document.activeElement as HTMLElement | null)?.blur();
  expect(document.activeElement).toBe(document.body);
  expect(press()).toBe(true);
  expect(navigate).not.toHaveBeenCalled();

  await render(false);
  expect(press()).toBe(false);
  expect(navigate).toHaveBeenCalledTimes(1);
});
