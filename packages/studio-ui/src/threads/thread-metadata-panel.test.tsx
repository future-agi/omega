// A conversation's metadata panel: key/value lines, read-only until Edit, a JSON object editor that saves the whole
// object and says a refusal in one line. Keys the server stamps are shown but are not in the editor.
// Deterministic component interactions; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioThread } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { railThread } from "./shown-thread.js";
import { STAMP_KEY } from "./thread-metadata.js";
import { ThreadMetadata } from "./ThreadMetadata.js";
import { ThreadRow } from "./ThreadRow.js";

vi.mock("react", async (original) => {
  const hooked = (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>());
  // Like React's own useId: stable across one component's renders, different for each instance.
  let made = 0;
  return { ...hooked, useId: () => hooked.useState(() => `:r${String(++made)}:`)[0] };
});
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="metadata-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const thread = (metadata: StudioThread["metadata"]): StudioThread => ({
  id: "thread_1", name: "Thread", entryId: "support", metadata, status: "idle", runs: [], runCount: 0, lastRunId: null, lastRunStatus: null,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z"
});
let host: ActionHost | undefined;
const focused: string[] = [];
const html = () => renderToStaticMarkup(host!.tree);
const editId = (on = host!) => String((controls(on.tree, "thread-metadata-edit")[0]?.props as { id?: unknown } | undefined)?.id);
const mount = (metadata: StudioThread["metadata"], save = vi.fn<(metadata: StudioThread["metadata"]) => Promise<void>>().mockResolvedValue(undefined)) => {
  const close = vi.fn();
  host = new ActionHost(() => <ThreadMetadata thread={thread(metadata)} save={save} close={close} />);
  return { save, close };
};
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
beforeEach(() => {
  focused.length = 0;
  vi.stubGlobal("document", { getElementById: (id: string) => ({ focus: () => { focused.push(id); } }) });
});

describe("a conversation's metadata", () => {
  it("shows each key and value, read-only, with an Edit and no editor", () => {
    mount({ team: "a", count: 3 });
    expect(controls(host!.tree, "thread-metadata-line").map((line) => line.props["data-testid"])).toHaveLength(2);
    expect(html()).toContain("team");
    expect(html()).toContain("count");
    expect(controls(host!.tree, "thread-metadata-edit")).toHaveLength(1);
    expect(controls(host!.tree, "metadata-json")).toHaveLength(0);
    expect(controls(host!.tree, "thread-metadata-save")).toHaveLength(0);
  });

  it("says so when there is none, and still offers Edit", () => {
    mount({});
    expect(html()).toContain("No metadata.");
    expect(controls(host!.tree, "thread-metadata-edit")).toHaveLength(1);
  });

  it("opens an editor holding only the keys a person may edit, and saves the whole object", async () => {
    const { save } = mount({ team: "a", tenant: "acme", [STAMP_KEY]: ["tenant"] });
    expect(html()).toContain("tenant");
    click(host!, "thread-metadata-edit");
    const editor = controls(host!.tree, "metadata-json")[0]!;
    expect(JSON.parse(String(editor.props.value ?? (editor.props as { defaultValue?: unknown }).defaultValue))).toEqual({ team: "a" });
    expect(JSON.stringify(editor.props)).not.toContain("tenant");
    change(host!, "metadata-json", '{ "team": "b", "owner": "ada" }');
    click(host!, "thread-metadata-save"); await host!.settle();
    expect(save).toHaveBeenCalledExactlyOnceWith({ team: "b", owner: "ada" });
    expect(controls(host!.tree, "metadata-json")).toHaveLength(0);
  });

  it("refuses text that is not a JSON object in one line, and sends nothing", async () => {
    const { save } = mount({ team: "a" });
    click(host!, "thread-metadata-edit");
    change(host!, "metadata-json", "[1]");
    click(host!, "thread-metadata-save"); await host!.settle();
    expect(save).not.toHaveBeenCalled();
    expect(html()).toContain("Metadata must be a JSON object");
    expect(controls(host!.tree, "metadata-json")).toHaveLength(1);
  });

  it("says the server's refusal in one line and keeps the edit open", async () => {
    const pending = deferred<void>();
    mount({ team: "a" }, vi.fn().mockReturnValue(pending.promise));
    click(host!, "thread-metadata-edit");
    change(host!, "metadata-json", '{ "team": "b" }');
    click(host!, "thread-metadata-save");
    pending.reject(new Error("metadata is too large")); await host!.settle();
    expect(html()).toContain("Could not save: metadata is too large");
    expect(controls(host!.tree, "metadata-json")).toHaveLength(1);
  });

  it("does not overwrite a change made since Edit was opened: it says so and saves nothing", async () => {
    let current: StudioThread["metadata"] = { team: "a" };
    const save = vi.fn<(metadata: StudioThread["metadata"]) => Promise<void>>().mockResolvedValue(undefined);
    host = new ActionHost(() => <ThreadMetadata thread={thread(current)} save={save} close={vi.fn()} />);
    click(host, "thread-metadata-edit");
    current = { team: "a", owner: "bob" }; host.render();
    change(host, "metadata-json", '{ "team": "b" }');
    click(host, "thread-metadata-save"); await host.settle();
    expect(save).not.toHaveBeenCalled();
    expect(html()).toContain("changed since you opened it");
  });

  it("sends one save while a save is on its way", async () => {
    const pending = deferred<void>();
    const save = vi.fn<(metadata: StudioThread["metadata"]) => Promise<void>>().mockReturnValue(pending.promise);
    mount({ team: "a" }, save);
    click(host!, "thread-metadata-edit");
    change(host!, "metadata-json", '{ "team": "b" }');
    click(host!, "thread-metadata-save"); click(host!, "thread-metadata-save");
    expect(save).toHaveBeenCalledTimes(1);
    pending.resolve(); await host!.settle();
  });

  it("cancel leaves the metadata as it was without saving", () => {
    const { save } = mount({ team: "a" });
    click(host!, "thread-metadata-edit"); click(host!, "thread-metadata-cancel");
    expect(save).not.toHaveBeenCalled();
    expect(controls(host!.tree, "metadata-json")).toHaveLength(0);
    expect(controls(host!.tree, "thread-metadata-edit")).toHaveLength(1);
  });

  it("moves focus to the Edit button when the panel opens, and back to it after Cancel", () => {
    mount({ team: "a" });
    const edit = editId();
    expect(edit).toContain("thread-metadata-edit");
    expect(focused).toEqual([edit]);
    click(host!, "thread-metadata-edit"); click(host!, "thread-metadata-cancel");
    expect(focused).toEqual([edit, edit]);
    expect(editId()).toBe(edit);
  });

  it("gives two panels of the same conversation different Edit ids, each focusing its own", () => {
    mount({ team: "a" });
    const first = host!;
    const second = new ActionHost(() => <ThreadMetadata thread={thread({ team: "a" })} save={vi.fn()} close={vi.fn()} />);
    try {
      expect(editId(first)).not.toBe(editId(second));
      expect(focused).toEqual([editId(first), editId(second)]);
    } finally { second.unmount(); }
  });

  it("puts focus back on the row's More button when Hide closes the panel", async () => {
    vi.stubGlobal("document", {
      addEventListener: vi.fn(), removeEventListener: vi.fn(), getElementById: (id: string) => ({ focus: () => { focused.push(id); } })
    });
    host = new ActionHost(() => <ThreadRow shown={railThread(thread({ team: "a" }), new Set<string>())} current={false} currentRunId={undefined}
      showEntry={false} openThread={vi.fn()} openRun={vi.fn()} rename={vi.fn()} askDelete={vi.fn()} copy={vi.fn()} saveMetadata={() => Promise.resolve()} />);
    // Node-only host: nothing attaches refs, so the More button's ref gets a stand-in element that records focus.
    const more = (controls(host.tree, "thread-menu")[0] as unknown as { ref?: { current: unknown } | null }).ref;
    const back = vi.fn();
    if (more != null) more.current = { focus: back };
    click(host, "thread-menu"); click(host, "thread-metadata-open");
    // The panel is its own chunk (loaded on first open), so it shows once that load settles.
    await host.settle();
    expect(controls(host.tree, "thread-metadata")).toHaveLength(1);
    expect(back).not.toHaveBeenCalled();
    click(host, "thread-metadata-close");
    expect(controls(host.tree, "thread-metadata")).toHaveLength(0);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("does not take focus from someone typing elsewhere when a save settles", async () => {
    const pending = deferred<void>();
    mount({ team: "a" }, vi.fn().mockReturnValue(pending.promise));
    const edit = editId();
    click(host!, "thread-metadata-edit");
    change(host!, "metadata-json", '{ "team": "b" }');
    click(host!, "thread-metadata-save");
    const elsewhere = { id: "rail-search" };
    vi.stubGlobal("document", { activeElement: elsewhere, body: {}, getElementById: (id: string) => ({ focus: () => { focused.push(id); } }) });
    pending.resolve(); await host!.settle();
    expect(focused).toEqual([edit]);
  });

  it("shows a string that looks like JSON in quotes", () => {
    mount({ n: "3", m: 3 });
    expect(html()).toContain("&quot;3&quot;");
  });
});
