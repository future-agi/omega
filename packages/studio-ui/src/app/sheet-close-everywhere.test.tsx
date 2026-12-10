// @vitest-environment jsdom
// One close control in every loaded sheet and drawer: the header's cross icon button with a spoken name (app/chunk-frame.tsx
// SheetClose), the same as each one's loading shell draws, and no second, text Close beside it. Each keeps the test id it
// had. A chunk shown inside a sheet (a test run's results in Tests) says why it did not load and which attempt it was,
// with the same Try again as the sheets' shells (ChunkRetry).
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ModalDrawerShell } from "./chunk-frame.js";
import { DeployPanel } from "./DeployPanel.js";
import { ShortcutsSheet } from "./ShortcutsSheet.js";
import { CompareDrawer } from "../compare/CompareDrawer.js";
import { DatasetView } from "../datasets/DatasetView.js";
import { EditStateDrawer } from "../run-options/EditStateDrawer.js";
import { DEFAULT_RUN_OPTIONS, runPolicyOf } from "../run-options/run-options.js";
import { SnippetSheet } from "../run-options/SnippetSheet.js";
import { RunManySheet } from "../runs/RunManySheet.js";
import { SchedulesAction } from "../schedules/SchedulesAction.js";

const session = vi.hoisted(() => {
  const api = {
    send: async (_method: string, path: string): Promise<unknown> => path === "/studio/v1/crons" ? { crons: [], limit: 50 } : {},
    entry: () => new Promise<never>(() => undefined),
    dataset: async () => ({ protocol: "studio-datasets/1", name: "lanes", location: null, rows: [] }),
    experiments: async () => ({ protocol: "studio-experiments/1", experiments: [] })
  };
  const connection = {
    api, epoch: 0, gate: { kind: "ready" },
    info: { capabilities: [] as string[], server: { name: "omega dev" }, project: { name: "Example project", source: "manifest" } },
    call: (read: (client: typeof api) => unknown) => read(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
  return { connection, epoch: 0, gate: connection.gate };
});
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session, useOptionalConnection: () => session }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ decisions: [], project: { threads: {} } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, () => undefined] }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: () => null }));
vi.mock("../experiments/ExperimentForm.js", () => ({ ExperimentForm: () => null }));
vi.mock("../experiments/ExperimentShown.js", () => { throw new Error("Scripted test run chunk failure"); });
vi.mock("../datasets/useDatasets.js", async (original) => ({
  ...await original<typeof import("../datasets/useDatasets.js")>(),
  useExperiment: (experimentId: string | undefined) => experimentId === undefined ? undefined : { id: experimentId, dataset: "lanes" }
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => { root.render(element); });
  return host;
}

const named = (button: HTMLButtonElement) => (button.getAttribute("aria-label") ?? button.textContent ?? "").trim();
const shape = (button: Element) => {
  const copy = button.cloneNode(true) as HTMLElement;
  copy.removeAttribute("aria-label");
  copy.removeAttribute("data-testid");
  return copy.outerHTML;
};
const CheckpointDiff = CompareDrawer;
const drawer = { entryId: "entry", runId: undefined, run: undefined, threadId: undefined, focus: undefined } as const;

const sheets: readonly {
  readonly name: string; readonly element: (close: () => void) => ReactElement; readonly testId?: string;
  /** A sheet its own trigger opens and closes (no close callback from the caller). */
  readonly opener?: string;
}[] = [
  { name: "Edit state", element: (close) => <EditStateDrawer {...drawer} close={close} /> },
  { name: "Compare checkpoints", element: (close) => <CheckpointDiff {...drawer} close={close} />, testId: "checkpoint-compare-close" },
  { name: "Run several inputs", element: (close) => <RunManySheet entryId="support" agent="Support" schema={null} policy={runPolicyOf(DEFAULT_RUN_OPTIONS)}
    preset={undefined} close={close} />, testId: "run-many-close" },
  { name: "Schedules", element: () => <SchedulesAction />, opener: "Schedules" },
  { name: "Keyboard shortcuts", element: (close) => <ShortcutsSheet close={close} /> },
  { name: "Deploy", element: (close) => <DeployPanel close={close} writes={new Set()} /> },
  { name: "Copy as code", element: (close) => <SnippetSheet view={undefined} origin="http://localhost" close={close} />, testId: "snippet-close" }
];

async function opened(sheet: (typeof sheets)[number], close: () => void): Promise<HTMLElement> {
  const host = await mount(sheet.element(close));
  if (sheet.opener !== undefined) {
    const opener = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === sheet.opener)!;
    await act(async () => { opener.click(); });
  }
  const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog, `${sheet.name} is open`).not.toBeNull();
  return dialog!;
}

it.each(sheets)("the loaded $name sheet has one close control, the header's cross icon button", async (sheet) => {
  const close = vi.fn();
  const dialog = await opened(sheet, close);
  const closes = [...dialog.querySelectorAll<HTMLButtonElement>("button")].filter((button) => /^Close\b/.test(named(button)));
  expect(closes.map(named), "one close control").toEqual(["Close"]);
  const button = closes[0]!;
  expect(button.closest("header"), "in the sheet's header").not.toBeNull();
  expect(button.className).toBe("icon-button");
  expect(button.getAttribute("aria-label")).toBe("Close");
  expect(button.textContent).toBe("");
  expect(button.querySelector("svg")).not.toBeNull();
  if (sheet.testId !== undefined) expect(button.getAttribute("data-testid")).toBe(sheet.testId);
  await act(async () => { button.click(); });
  if (sheet.opener === undefined) expect(close).toHaveBeenCalledOnce();
  else expect(dialog.isConnected).toBe(false);
});

it("draws each loaded sheet's close like the shells' close", async () => {
  const shellHost = await mount(<ModalDrawerShell title="Edit state" close={() => undefined} failed={false} />);
  const shell = shape(shellHost.querySelector("header button")!);
  for (const sheet of sheets) {
    const dialog = await opened(sheet, () => undefined);
    const button = dialog.querySelector("header button");
    expect(button, `${sheet.name} has a header close`).not.toBeNull();
    expect(shape(button!), sheet.name).toBe(shell);
  }
});

it("says why a test run's results did not load and which attempt it was, beside the shared Try again", async () => {
  // The chunk tries again by itself (2 s apart) with no Try again until its last attempt fails (round 10), so the
  // automatic attempts run on fake timers here.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => { vi.useRealTimers(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  const host = await mount(<DatasetView entryId="support" name="lanes" experimentId="experiment-1" chooseExperiment={() => undefined} openRun={() => undefined} />);
  for (let pass = 0; pass < 10 && host.querySelector('[data-testid="chunk-retry"]') === null; pass++) {
    await act(async () => { vi.advanceTimersByTime(2_000); await vi.dynamicImportSettled(); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
  }
  const view = host.querySelector<HTMLElement>('[data-testid="dataset-view"]');
  expect(view).not.toBeNull();
  const retries = view!.querySelectorAll<HTMLButtonElement>('[data-testid="chunk-retry"]');
  expect(retries).toHaveLength(1);
  const retry = retries[0]!;
  expect(retry.textContent).toBe("Try again");
  expect(retry.className).toBe("button");
  expect(retry.getAttribute("data-variant")).toBe("primary");
  const id = retry.getAttribute("aria-describedby");
  expect(id, "Try again is described by the cause").not.toBeNull();
  expect(view!.querySelector(`[id="${id}"]`)?.textContent).toMatch(/^The request failed\. Attempt [1-3] of 3\./);
  expect(retry.closest("p"), "Try again is not inside the status line").toBeNull();
});
