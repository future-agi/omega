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
    { id: "ship", kind: "workflow", label: "Ship" },
  ],
} as unknown as StudioGraphDocument;
const view = (
  id: string,
  next: string[],
  status = "interrupted",
  state: object = { toolJournalRunId: "workflow_lineage_1" },
) =>
  ({
    id,
    status,
    steps: [],
    checkpoints: [{ id: "c1", nextNodeIds: next, state }],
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
  vi.useRealTimers();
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
      "The step Pay Ben starts again from its beginning; what it already did outside the graph can happen a second time. A payment or a mail would go out twice; a step that only reads does no harm.",
    );
    expect(document.activeElement?.getAttribute("data-testid")).toBe("continue-again-keep");
    expect(go).not.toHaveBeenCalled();
    await press("continue-again-confirm");
    expect(go.mock.calls).toEqual([["run_1"]]);
    expect(sheet()).toBeNull();
  });

  it("takes the second press of a double click for no answer, and closes only for a press beside it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
    const event = (type: string, id: string) =>
      act(async () => {
        at(id).dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 }));
      });
    const click = async (id: string) => {
      await event("pointerdown", id);
      await event("click", id);
    };
    await draw(view("run_1", ["ben"]));
    for (const between of [60, 120, 220, 350]) {
      for (const under of ["continue-again-backdrop", "continue-again-confirm"]) {
        await act(async () => ask("run_1"));
        vi.setSystemTime(Date.now() + between);
        await click(under);
        expect(sheet(), `${under} after ${String(between)} ms`).not.toBeNull();
        vi.setSystemTime(Date.now() + 600);
        // Text that is marked with the mouse and let go beside the question.
        await event("pointerdown", "continue-again");
        await event("click", "continue-again-backdrop");
        expect(sheet()).not.toBeNull();
        await click("continue-again-backdrop");
        expect(sheet()).toBeNull();
      }
    }
    expect(go).not.toHaveBeenCalled();
    await act(async () => ask("run_1"));
    vi.setSystemTime(Date.now() + 600);
    await click("continue-again-confirm");
    expect(go.mock.calls).toEqual([["run_1"]]);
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

  it("does not ask about an agent's or a tool's step where a journal keeps their calls, and always about any other step", async () => {
    await draw(view("run_1", ["mail"]));
    await act(async () => ask("run_1"));
    expect(sheet()?.textContent).toContain("Run Write mail again?");
    await press("continue-again-keep");
    h.entry = { toolJournal: "default" };
    for (const [id, name] of [
      ["mail", "Write mail"],
      ["ben", "Pay Ben"],
    ] as const) {
      await draw(view("run_1", [id]));
      await act(async () => ask("run_1"));
      expect(sheet()?.textContent, "omega dev may have another journal by now").toContain(
        `Run ${name} again?`,
      );
      await press("continue-again-keep");
    }
    expect(go).not.toHaveBeenCalled();
    h.server = "omega serve";
    await draw(view("run_1", ["mail"]));
    await act(async () => ask("run_1"));
    expect(go).toHaveBeenCalledTimes(1);
    await draw(view("run_1", ["mail", "ben"]));
    await act(async () => ask("run_1"));
    expect(go).toHaveBeenCalledTimes(2);
    expect(sheet()).toBeNull();
    const stopped = view("run_1", ["ben"]);
    await draw({
      ...stopped,
      checkpoints: [...stopped.checkpoints, { id: "c2", phase: "failed", nextNodeIds: [] }],
    } as unknown as StudioRunView);
    await act(async () => ask("run_1"));
    expect(sheet()?.textContent).toContain("Run Pay Ben again?");
    await press("continue-again-keep");
    await draw(view("run_1", ["mail", "ship"]));
    await act(async () => ask("run_1"));
    expect(sheet()?.textContent).toContain("Run Ship again?");
    h.entry = { toolJournal: "none" };
    await press("continue-again-keep");
    await draw(view("run_1", ["ben"]));
    await act(async () => ask("run_1"));
    expect(sheet()?.textContent).toContain("Run Pay Ben again?");
    expect(go).toHaveBeenCalledTimes(2);
  });

  it("asks about a run that began before a journal was kept, though the entry keeps one now", async () => {
    for (const kept of ["omega dev", "omega serve"]) {
      h.server = kept;
      h.entry = { toolJournal: "default" };
      for (const id of ["ben", "mail"]) {
        await draw(view("run_1", [id], "interrupted", {}));
        await act(async () => ask("run_1"));
        expect(sheet()?.textContent).toContain(
          id === "ben" ? "Run Pay Ben again?" : "Run Write mail again?",
        );
        await press("continue-again-keep");
      }
    }
    expect(go).not.toHaveBeenCalled();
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

describe("while a run is read again before its question", () => {
  const readings = () => {
    const waiting: {
      readonly answer: (value: StudioRunView) => void;
      readonly fail: (error: Error) => void;
    }[] = [];
    h.getRun.mockImplementation(
      () => new Promise((answer, fail) => void waiting.push({ answer, fail })),
    );
    return waiting;
  };
  const twice = (runId: string) =>
    act(async () => {
      ask(runId);
      ask(runId);
    });

  it("asks once when Continue is pressed twice, and not again after either answer", async () => {
    for (const [answer, runs] of [
      ["continue-again-confirm", 1],
      ["continue-again-keep", 1],
    ] as const) {
      const waiting = readings();
      await draw(view("run_1", ["ben"], "running"));
      await twice("run_1");
      expect(waiting).toHaveLength(1);
      await act(async () => waiting[0]!.answer(view("run_1", ["ben"])));
      expect(sheet()?.textContent).toContain("Run Pay Ben again?");
      await press(answer);
      expect(sheet()).toBeNull();
      expect(go).toHaveBeenCalledTimes(runs);
    }
  });

  it("continues once when Continue is pressed twice and there is nothing to ask", async () => {
    const waiting = readings();
    await draw(view("run_1", ["route"], "running"));
    await twice("run_1");
    for (const { answer } of waiting) await act(async () => answer(view("run_1", ["route"])));
    expect(go.mock.calls).toEqual([["run_1"]]);
  });

  it("does nothing for a run that is no longer on screen when its reading comes, or fails", async () => {
    const waiting = readings();
    for (const next of [["ben"], ["route"]]) {
      await draw(view("run_1", [], "running"));
      await act(async () => ask("run_1"));
      await draw(view("run_2", [], "succeeded"));
      await act(async () => waiting.at(-1)!.answer(view("run_1", next)));
    }
    await draw(view("run_1", [], "running"));
    await act(async () => ask("run_1"));
    await draw(view("run_2", [], "succeeded"));
    await act(async () => waiting.at(-1)!.fail(new Error("offline")));
    expect(waiting).toHaveLength(3);
    expect(sheet()).toBeNull();
    expect(go).not.toHaveBeenCalled();
  });

  it("does nothing when the page itself is left meanwhile", async () => {
    const waiting = readings();
    await draw(view("run_1", [], "running"));
    await act(async () => ask("run_1"));
    await act(async () => root.render(null));
    await act(async () => waiting[0]!.answer(view("run_1", ["route"])));
    expect(go).not.toHaveBeenCalled();
  });

  it("asks at once when the page has the newer reading by itself, and leaves the slow one", async () => {
    const waiting = readings();
    await draw(view("run_1", [], "running"));
    await act(async () => ask("run_1"));
    await draw(view("run_1", ["ben"]));
    await act(async () => ask("run_1"));
    await press("continue-again-keep");
    await act(async () => waiting[0]!.answer(view("run_1", ["ben"])));
    expect(sheet()).toBeNull();
    expect(go).not.toHaveBeenCalled();
  });

  it("keeps the question about an earlier turn when that turn is the one that comes on screen", async () => {
    const waiting = readings();
    await draw(view("run_2", [], "succeeded"));
    await act(async () => ask("run_1"));
    await draw(view("run_1", [], "running"));
    await act(async () => waiting[0]!.answer(view("run_1", ["ben"])));
    expect(sheet()?.textContent).toContain("Run Pay Ben again?");
  });

  it("reads another run that is asked about meanwhile, and only that one counts", async () => {
    const waiting = readings();
    await draw(view("run_3", [], "succeeded"));
    await act(async () => ask("run_1"));
    await act(async () => ask("run_2"));
    await act(async () => waiting[0]!.answer(view("run_1", ["route"])));
    expect(go).not.toHaveBeenCalled();
    await act(async () => waiting[1]!.answer(view("run_2", ["ben"])));
    await press("continue-again-confirm");
    expect(go.mock.calls).toEqual([["run_2"]]);
  });
});
