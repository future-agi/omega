import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { promptTakesEnter } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import {
  ResourceManager,
  filterResourceManagerItems,
  resourceManagerKeyAction,
  type ResourceManagerTab,
} from "./ResourceManager.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const tabs: readonly ResourceManagerTab[] = [
  {
    id: "agents",
    label: "agents",
    items: [{ id: "researcher", label: "Researcher", detail: "searches and compares" }],
  },
  {
    id: "schedules",
    label: "schedules",
    canDelete: true,
    items: [{ id: "task-1", label: "task-1", detail: "in 5m — check inbox", status: "pending" }],
  },
  { id: "memory", label: "memory", items: [] },
];

describe("ResourceManager", () => {
  it("filters by the visible label, detail, status, or id", () => {
    expect(filterResourceManagerItems(tabs[1]!.items, "inbox")).toHaveLength(1);
    expect(filterResourceManagerItems(tabs[1]!.items, "pending")).toHaveLength(1);
    expect(filterResourceManagerItems(tabs[1]!.items, "missing")).toHaveLength(0);
  });

  it("uses one key grammar for navigation, opening, deletion, and closing", () => {
    expect(resourceManagerKeyAction("", { downArrow: true })).toEqual({ kind: "move", delta: 1 });
    expect(resourceManagerKeyAction("", { rightArrow: true })).toEqual({ kind: "tab", delta: 1 });
    expect(resourceManagerKeyAction("o", {})).toEqual({ kind: "open" });
    // Nothing on the screen names a letter, so a typed word must start nothing.
    for (const letter of "abcefghilmnprstuvwxyz") expect(resourceManagerKeyAction(letter, {}), letter).toEqual({ kind: "noop" });
    expect(resourceManagerKeyAction("d", {})).toEqual({ kind: "delete" });
    expect(resourceManagerKeyAction("", { escape: true })).toEqual({ kind: "cancel" });
  });

  it("asks what to look at first, then lists the things of that kind, and Enter on one opens it", async () => {
    const onAction = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <ResourceManager
        theme={defaultTuiTheme}
        tabs={tabs}
        columns={100}
        rows={24}
        onAction={onAction}
        onClose={onClose}
      />,
    );
    const rows = (): readonly string[] => (view.lastFrame() ?? "").split("\n").map((line) => line.trimEnd());
    expect(rows()).toEqual(["", "  What do you want to look at?", "", "  ❯ agents     1", "    schedules  1", "    memory     none", "", "  Enter chooses · Esc back"]);

    view.stdin.write("\r");
    await vi.waitFor(() => expect(rows()).toEqual(["", "  agents", "", "  ❯ Researcher  searches and compares", "", "  Enter chooses · Esc back"]));
    view.stdin.write("\u001b");
    await vi.waitFor(() => expect(rows()).toContain("  ❯ agents     1"));
    expect(onClose).not.toHaveBeenCalled();
    view.stdin.write("\r");
    await vi.waitFor(() => expect(rows()).toContain("  ❯ Researcher  searches and compares"));
    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("agents", tabs[0]!.items[0], "open"),
    );
  });

  it("what can be done with a thing are lines, and deleting asks first", async () => {
    const onAction = vi.fn();
    const planned: ResourceManagerTab = { ...tabs[1]!, canCreate: true, createLabel: "Plan something new", deleteLabel: "Stop it" };
    const view = render(
      <ResourceManager theme={defaultTuiTheme} tabs={[planned]} columns={100} rows={24} onAction={onAction} onClose={() => {}} />,
    );
    const marked = (): string | undefined => (view.lastFrame() ?? "").split("\n").find((line) => line.includes("❯"))?.trim();
    expect(view.lastFrame() ?? "").toContain("Plan something new");
    view.stdin.write("\r");
    await vi.waitFor(() => expect(marked()).toBe("❯ Show it"));
    expect(view.lastFrame() ?? "").toContain("in 5m — check inbox");
    view.stdin.write("\u001b[B");
    await vi.waitFor(() => expect(marked()).toBe("❯ Stop it"));
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("No, leave it as it is"));
    expect(onAction).not.toHaveBeenCalled();
    view.stdin.write("\u001b[B");
    await vi.waitFor(() => expect(marked()).toBe("❯ No, leave it as it is"));
    await promptTakesEnter();
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("Show it"));
    expect(onAction).not.toHaveBeenCalled();
    view.stdin.write("\u001b[B");
    await vi.waitFor(() => expect(marked()).toBe("❯ Stop it"));
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("No, leave it as it is"));
    await promptTakesEnter();
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onAction.mock.calls).toEqual([["schedules", planned.items[0], "delete"]]));
  });

  it("the last line of a list adds something, also to an empty one", async () => {
    const onAction = vi.fn();
    const memory: ResourceManagerTab = { id: "memory", label: "What Omega remembers", items: [], canCreate: true, createLabel: "Remember something new", emptyLabel: "Nothing yet." };
    const view = render(<ResourceManager theme={defaultTuiTheme} tabs={[memory]} columns={100} rows={24} onAction={onAction} onClose={() => {}} />);
    expect((view.lastFrame() ?? "").split("\n").map((line) => line.trimEnd())).toEqual(["", "  What Omega remembers", "  Nothing yet.", "", "  ❯ Remember something new", "", "  Enter chooses · Esc back"]);
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onAction).toHaveBeenCalledExactlyOnceWith("memory", { id: "new", label: "new" }, "create"));
  });

  it("d asks before it deletes, and only Enter confirms", async () => {
    const onAction = vi.fn();
    const view = render(
      <ResourceManager
        theme={defaultTuiTheme}
        tabs={tabs}
        columns={100}
        rows={24}
        onAction={onAction}
        onClose={() => {}}
      />,
    );
    view.stdin.write("\x1b[C"); // right arrow → schedules
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("task-1"));
    view.stdin.write("d");
    expect(onAction).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("No, leave it as it is"));
    await promptTakesEnter();
    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("schedules", tabs[1]!.items[0], "delete"),
    );
  });

  // A held `d` auto-repeats, so a repeated `d` must never be the confirming step.
  it.each([
    ["d and Enter", "d\r"],
    ["d and two Enters", "d\r\r"],
  ])("%s in one read ask, and delete nothing", async (_name, keys) => {
    const onAction = vi.fn();
    const view = render(
      <ResourceManager theme={defaultTuiTheme} tabs={tabs} onAction={onAction} onClose={vi.fn()} />,
    );
    view.stdin.write("\x1b[C");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("task-1"));
    view.stdin.write(keys);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("No, leave it as it is"));
    expect(onAction).not.toHaveBeenCalled();
    await promptTakesEnter();
    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("schedules", tabs[1]!.items[0], "delete"),
    );
  });

  it("Tab and Enter in one read open the thing of the next kind", async () => {
    const onAction = vi.fn();
    const view = render(
      <ResourceManager theme={defaultTuiTheme} tabs={tabs} onAction={onAction} onClose={vi.fn()} />,
    );
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("What do you want to look at?"));
    view.stdin.write("\t\r\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("schedules", tabs[1]!.items[0], "open"),
    );
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it("never deletes on a repeated d", async () => {
    const onAction = vi.fn();
    const view = render(
      <ResourceManager
        theme={defaultTuiTheme}
        tabs={tabs}
        columns={100}
        rows={24}
        onAction={onAction}
        onClose={() => {}}
      />,
    );
    view.stdin.write("\x1b[C");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("task-1"));
    for (const _ of [1, 2, 3, 4]) view.stdin.write("d");
    view.stdin.write("dd");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onAction).not.toHaveBeenCalled();
  });

  it("shows the tab's delete wording and leaves rows that opt out alone", async () => {
    const onAction = vi.fn();
    const sessionTabs: readonly ResourceManagerTab[] = [
      {
        id: "sessions",
        label: "sessions",
        canDelete: true,
        deleteLabel: "clear this session's transcript",
        items: [
          { id: "s-old", label: "older session", canDelete: false },
          { id: "s-now", label: "open session", status: "current" },
        ],
      },
    ];
    const view = render(
      <ResourceManager
        theme={defaultTuiTheme}
        tabs={sessionTabs}
        columns={100}
        rows={24}
        onAction={onAction}
        onClose={() => {}}
      />,
    );
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("older session"));
    view.stdin.write("d");
    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("sessions", sessionTabs[0]!.items[0], "open"),
    );
    expect(onAction).not.toHaveBeenCalledWith("sessions", expect.anything(), "delete");

    view.stdin.write("j");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("❯ open session"));
    view.stdin.write("d");
    await vi.waitFor(() =>
      expect(view.lastFrame() ?? "").toContain("❯ clear this session's transcript"),
    );
    await promptTakesEnter();
    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("sessions", sessionTabs[0]!.items[1], "delete"),
    );
  });
});
