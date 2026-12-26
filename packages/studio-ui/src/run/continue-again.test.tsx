// @vitest-environment jsdom
// The question before a cut-off run goes on: nothing runs until it is answered, whichever Continue was pressed.
import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { againWords, useContinueGuard } from "./ContinueAgain.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ server: "omega dev", entry: {} as object, getRun: vi.fn() }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = {
    get info() {
      return { server: { name: h.server } };
    },
    call: (work: (api: unknown) => Promise<unknown>) => work({ getRun: h.getRun }),
  };
  return { useConnection: () => ({ connection }) };
});

const graph = {
  nodes: [
    { id: "ben", kind: "tool", label: "Pay Ben" },
    { id: "route", kind: "decision", label: "Route" },
    { id: "mail", kind: "agent", label: "Write mail" },
  ],
} as unknown as StudioGraphDocument;
const view = (id: string, next: string[], status = "interrupted") =>
  ({
    id,
    status,
    steps: [],
    checkpoints: [{ id: "c1", nextNodeIds: next }],
  }) as unknown as StudioRunView;

const go = vi.fn();
const look = vi.fn();
let root: Root;
let host: HTMLDivElement;
let ask: (runId: string, view?: StudioRunView) => void;

function Page({ shown }: { readonly shown: StudioRunView | undefined }) {
  const guard = useContinueGuard({
    shown: shown && { runId: shown.id, status: shown.status, view: shown },
    entry: h.entry,
    graph,
    go,
    look,
  });
  ask = guard.ask;
  return <main>{guard.sheet}</main>;
}
const draw = (shown: StudioRunView | undefined) =>
  act(async () => root.render(<Page shown={shown} />));
const press = (id: string) =>
  act(async () => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
const sheet = () => host.querySelector('[data-testid="continue-again"]');

beforeEach(() => {
  h.server = "omega dev";
  h.entry = {};
  h.getRun.mockReset();
  go.mockReset();
  look.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("Continue of a run that was cut off", () => {
  it("says it of several steps, and of one that could not be read", () => {
    expect(againWords([{ name: "Pay Ben" }, { name: "Pay Cleo" }])).toBe(
      "The steps Pay Ben and Pay Cleo start again from their beginning; what they already did outside the graph can happen a second time.",
    );
    expect(againWords([])).toContain("The step that was at work starts again from its beginning;");
  });

  it("names the step that runs again and what that can mean, and runs nothing before the answer", async () => {
    await draw(view("run_1", ["ben"]));
    await act(async () => ask("run_1"));
    expect(sheet()?.textContent).toContain("Run Pay Ben again?");
    expect(sheet()?.textContent).toContain(
      "The step Pay Ben starts again from its beginning; what it already did outside the graph can happen a second time. That can be a payment or a mail.",
    );
    expect(document.activeElement?.getAttribute("data-testid")).toBe("continue-again-keep");
    expect(go).not.toHaveBeenCalled();
    await press("continue-again-confirm");
    expect(go.mock.calls).toEqual([["run_1"]]);
    expect(sheet()).toBeNull();
  });

  it("goes away without a run on Not now, on Esc and with another turn, and shows the step on demand", async () => {
    await draw(view("run_1", ["ben"]));
    await act(async () => ask("run_1"));
    await press("continue-again-keep");
    expect(sheet()).toBeNull();
    await act(async () => ask("run_1"));
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(sheet()).toBeNull();
    await act(async () => ask("run_1"));
    await press("continue-again-look");
    expect(look).toHaveBeenCalledWith("ben");
    await act(async () => ask("run_1"));
    await draw(view("run_2", ["ben"]));
    expect(sheet()).toBeNull();
    expect(go).not.toHaveBeenCalled();
  });

  it("does not ask about an agent's step where a journal keeps its calls, and always about any other step", async () => {
    await draw(view("run_1", ["mail"]));
    await act(async () => ask("run_1"));
    expect(sheet()?.textContent).toContain("Run Write mail again?");
    await press("continue-again-keep");
    h.entry = { toolJournal: "default" };
    await draw(view("run_1", ["mail"]));
    await act(async () => ask("run_1"));
    expect(go).toHaveBeenCalledTimes(1);
    await draw(view("run_1", ["mail", "ben"]));
    await act(async () => ask("run_1"));
    expect(sheet()?.textContent).toContain("Run Pay Ben again?");
    expect(go).toHaveBeenCalledTimes(1);
  });

  it("does not ask where nothing outside can happen twice: a paused run, a step inside the run, an agent under omega serve", async () => {
    await draw(view("run_1", ["ben"], "paused"));
    await act(async () => ask("run_1"));
    await draw(view("run_1", ["route"]));
    await act(async () => ask("run_1"));
    h.server = "omega serve";
    await draw(view("run_1", ["mail"]));
    await act(async () => ask("run_1"));
    expect(go).toHaveBeenCalledTimes(3);
    expect(sheet()).toBeNull();
  });

  it("reads a run again whose reading is from before its stop, and asks in general words when it cannot", async () => {
    await draw(view("run_2", []));
    await act(async () => ask("run_1", view("run_1", ["ben"])));
    expect(sheet()?.textContent).toContain("Run Pay Ben again?");
    expect(h.getRun).not.toHaveBeenCalled();
    await press("continue-again-keep");
    h.getRun.mockResolvedValueOnce(view("run_1", ["ben"]));
    await act(async () => ask("run_1", view("run_1", ["route"], "running")));
    expect(h.getRun).toHaveBeenCalledWith("run_1");
    expect(sheet()?.textContent).toContain("Run Pay Ben again?");
    await press("continue-again-keep");
    h.getRun.mockRejectedValueOnce(new Error("offline"));
    await act(async () => ask("run_1"));
    expect(sheet()?.textContent).toContain("Continue this run?");
    expect(go).not.toHaveBeenCalled();
    await press("continue-again-confirm");
    expect(go.mock.calls).toEqual([["run_1"]]);
  });
});
