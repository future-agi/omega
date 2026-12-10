import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, deferred, type ControlProps } from "../presets/actions.test-helpers.js";
import { MemoryDrawer } from "./MemoryDrawer.js";
import type { DrawerProps } from "../app/registry.js";
import type { StudioMemoryCreate, StudioMemoryRecord, StudioRunMemory } from "@omega/studio-protocol/client";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
const record: StudioMemoryRecord = { id: "memory-1", scope: "session", content: "Prefers concise answers", tags: ["preference"], createdAt: "2026-01-01T00:00:00.000Z" };
const hosts: ActionHost[] = [];
beforeEach(() => { vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() }); connectionState.gate.kind = "ready"; });
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
function mount(view: () => ReactNode) { const host = new ActionHost(view); hosts.push(host); return host; }
type Props = ControlProps & { "aria-label"?: string };
function elements(node: ReactNode): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Props>(child)) return;
    found.push(child, ...elements(child.props.children));
  });
  return found;
}
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
function button(host: ActionHost, label: string) {
  const result = elements(host.tree).find((item) => item.type === "button" && item.props.children === label);
  expect(result, `button ${label}`).toBeDefined();
  return result!;
}
function click(host: ActionHost, label: string) {
  const target = button(host, label);
  expect(target.props.disabled).not.toBe(true);
  target.props.onClick!(); host.render();
}
function field(host: ActionHost, label: string) {
  const result = elements(host.tree).find((item) => ["input", "textarea", "select"].includes(String(item.type)) && item.props["aria-label"] === label);
  expect(result, `field ${label}`).toBeDefined();
  return result!;
}
function change(host: ActionHost, label: string, value: string) {
  field(host, label).props.onChange!({ target: { value, checked: false } }); host.render();
}
function connect(update = vi.fn(async (_runId: string, _recordId: string, patch: { content?: string; tags?: readonly string[] }): Promise<{ record: StudioMemoryRecord }> => ({ record: { ...record, ...patch, id: "memory-edited", metadata: { supersedes: [record.id] } } }))) {
  const api = {
    getRunMemory: vi.fn<() => Promise<StudioRunMemory>>().mockResolvedValue({ available: true, records: [record] }),
    updateRunMemory: update
  };
  connectionState.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
  return api;
}

function connectCreate() {
  const records: StudioMemoryRecord[] = [record];
  const api = {
    getRunMemory: vi.fn<() => Promise<StudioRunMemory>>().mockImplementation(async () => ({ available: true, records: [...records], writableScopes: ["session", "user"] })),
    createRunMemory: vi.fn(async (_runId: string, draft: StudioMemoryCreate): Promise<{ record: StudioMemoryRecord }> => {
      const saved: StudioMemoryRecord = { ...record, id: "memory-created", content: draft.content, tags: draft.tags ?? [], scope: (Object.hasOwn(draft, "scope") ? draft.scope : undefined) ?? "session" };
      records.unshift(saved); return { record: saved };
    })
  };
  connectionState.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
  return api;
}
const drawer = (runId = "run-one") => <MemoryDrawer runId={runId} close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />;
describe("Memory add form", () => {
  it("renders required content, optional tags and only writable scopes with session selected", async () => {
    connectCreate(); const host = mount(() => drawer()); await host.settle(); click(host, "Add memory");
    expect(field(host, "Memory scope").props.value).toBe("session");
    expect(elements(field(host, "Memory scope").props.children).filter((item) => item.type === "option").map((item) => item.props.value)).toEqual(["session", "user"]);
    expect(html(host)).toMatch(/maxlength="10000"/i); expect(html(host)).toContain("required=\"\"");
    expect(button(host, "Save").props.disabled).toBe(true);
  });
  it("adds trimmed content and tags in the chosen scope and refreshes the list", async () => {
    const api = connectCreate(), host = mount(() => drawer()); await host.settle(); click(host, "Add memory");
    change(host, "Memory content", "  New fact  "); change(host, "Memory tags", " manual, useful, "); change(host, "Memory scope", "user");
    click(host, "Save"); await host.settle();
    expect(api.createRunMemory).toHaveBeenCalledExactlyOnceWith("run-one", { content: "New fact", tags: ["manual", "useful"], scope: "user" });
    expect(api.getRunMemory).toHaveBeenCalledTimes(2); expect(html(host)).toContain("New fact"); expect(html(host)).toContain(record.content);
  });
  it("cancels without writing and refuses whitespace or over-limit content and tags", async () => {
    const api = connectCreate(), host = mount(() => drawer()); await host.settle(); click(host, "Add memory");
    for (const content of ["   ", "x".repeat(10001)]) { change(host, "Memory content", content); expect(button(host, "Save").props.disabled).toBe(true); }
    change(host, "Memory content", "Draft");
    for (const tags of [Array(21).fill("tag").join(","), "x".repeat(65)]) { change(host, "Memory tags", tags); expect(button(host, "Save").props.disabled).toBe(true); }
    click(host, "Cancel"); expect(api.createRunMemory).not.toHaveBeenCalled(); click(host, "Add memory"); expect(field(host, "Memory content").props.value).toBe("");
  });
  it("keeps the create draft and one calm error on failure, then retries", async () => {
    const api = connectCreate(); api.createRunMemory.mockRejectedValueOnce(new Error("private backend detail"));
    const host = mount(() => drawer()); await host.settle(); click(host, "Add memory"); change(host, "Memory content", "Keep this draft");
    click(host, "Save"); await host.settle(); expect(field(host, "Memory content").props.value).toBe("Keep this draft");
    expect(html(host).match(/Could not save this memory\. Try again\./g)).toHaveLength(1); expect(html(host)).not.toContain("private backend detail");
    click(host, "Save"); await host.settle(); expect(api.createRunMemory).toHaveBeenCalledTimes(2); expect(html(host)).toContain("Keep this draft");
  });
  it("submits once while pending and never inserts into another run", async () => {
    const api = connectCreate(), pending = deferred<{ record: StudioMemoryRecord }>(); api.createRunMemory.mockImplementation(() => pending.promise);
    let runId = "run-one"; const host = mount(() => drawer(runId)); await host.settle(); click(host, "Add memory"); change(host, "Memory content", "First run only");
    const save = button(host, "Save").props.onClick!; save(); save(); host.render();
    expect(api.createRunMemory).toHaveBeenCalledTimes(1); expect(button(host, "Cancel").props.disabled).toBe(true);
    runId = "run-two"; host.render(); await host.settle(); pending.resolve({ record: { ...record, id: "late", content: "First run only" } }); await host.settle();
    expect(html(host)).not.toContain("First run only");
  });
  it("does not offer create for a readable store without writable scopes", async () => {
    const api = connectCreate(); let runId = "run-one";
    const host = mount(() => drawer(runId)); await host.settle(); expect(html(host)).toContain("Add memory");
    api.getRunMemory.mockResolvedValue({ available: true, records: [record], writableScopes: [] });
    runId = "run-two"; host.render(); await host.settle(); expect(html(host)).not.toContain("Add memory"); expect(html(host)).toContain(record.content);
  });
});

describe("Memory inline edit", () => {
  it("edits content and tags, refreshes the list and reopens detail on the new id", async () => {
    const api = connect();
    const edited = { ...record, id: "memory-edited", content: "Prefers detailed answers", tags: ["preference", "updated"], metadata: { supersedes: [record.id] } };
    api.getRunMemory.mockResolvedValueOnce({ available: true, records: [record] }).mockResolvedValue({ available: true, records: [edited] });
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details"); click(host, "Edit");
    expect(field(host, "Memory content").props.value).toBe(record.content);
    expect(field(host, "Memory tags").props.value).toBe("preference");
    change(host, "Memory content", edited.content); change(host, "Memory tags", "preference, updated");
    click(host, "Save"); await host.settle();
    expect(api.updateRunMemory).toHaveBeenCalledExactlyOnceWith("run-one", record.id, { content: edited.content, tags: edited.tags });
    expect(api.getRunMemory).toHaveBeenCalledTimes(2);
    expect(html(host)).toContain(edited.content);
    expect(html(host)).not.toContain(record.content);
    expect(html(host)).toContain('aria-label="Memory detail"');
    click(host, "Edit"); change(host, "Memory content", "Another edit"); click(host, "Save"); await host.settle();
    expect(api.updateRunMemory).toHaveBeenLastCalledWith("run-one", edited.id, { content: "Another edit", tags: edited.tags });
  });

  it("preserves untouched tags containing commas or empty strings during a content edit", async () => {
    const tagged = { ...record, tags: ["one,two", "", " padded "] };
    const api = connect(); api.getRunMemory.mockResolvedValue({ available: true, records: [tagged] });
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details"); click(host, "Edit");
    change(host, "Memory content", "Only content changed"); click(host, "Save"); await host.settle();
    expect(api.updateRunMemory).toHaveBeenCalledExactlyOnceWith("run-one", record.id, { content: "Only content changed", tags: tagged.tags });
  });

  it("cancels a draft without writing and reopens with the original values", async () => {
    const api = connect();
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details"); click(host, "Edit");
    change(host, "Memory content", "Discard this draft"); change(host, "Memory tags", "discard");
    click(host, "Cancel");
    expect(api.updateRunMemory).not.toHaveBeenCalled();
    expect(api.getRunMemory).toHaveBeenCalledTimes(1);
    expect(html(host)).toContain(record.content);
    expect(html(host)).not.toContain("Discard this draft");
    click(host, "Edit");
    expect(field(host, "Memory content").props.value).toBe(record.content);
    expect(field(host, "Memory tags").props.value).toBe("preference");
  });

  it("keeps the draft and shows one calm error line when saving fails", async () => {
    const api = connect();
    api.updateRunMemory.mockRejectedValue(new Error("private backend detail"));
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details"); click(host, "Edit");
    change(host, "Memory content", "Keep this draft"); click(host, "Save"); await host.settle();
    expect(html(host).match(/Could not save this memory\. Try again\./g)).toHaveLength(1);
    expect(html(host)).not.toContain("private backend detail");
    expect(field(host, "Memory content").props.value).toBe("Keep this draft");
    expect(api.getRunMemory).toHaveBeenCalledTimes(1);
    click(host, "Cancel");
    expect(html(host)).not.toContain("Could not save this memory.");
  });

  it("does not send a second save while the first is pending", async () => {
    const pending = deferred<{ record: StudioMemoryRecord }>();
    const api = connect(); api.updateRunMemory.mockImplementation(() => pending.promise);
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details"); click(host, "Edit");
    change(host, "Memory content", "Updated");
    const save = button(host, "Save").props.onClick!;
    save(); save(); host.render();
    expect(api.updateRunMemory).toHaveBeenCalledTimes(1);
    expect(button(host, "Save").props.disabled).toBe(true);
    expect(button(host, "Cancel").props.disabled).toBe(true);
    pending.resolve({ record: { ...record, id: "memory-edited", content: "Updated" } }); await host.settle();
  });

  it("does not replace another run's list when an earlier save finishes", async () => {
    const pending = deferred<{ record: StudioMemoryRecord }>();
    const second = { ...record, id: "memory-2", content: "Another conversation" };
    const api = {
      getRunMemory: vi.fn(async (id: string) => ({ available: true as const, records: id === "run-one" ? [record] : [second] })),
      updateRunMemory: vi.fn(() => pending.promise)
    };
    connectionState.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
    let activeRun = "run-one";
    const host = mount(() => <MemoryDrawer runId={activeRun} close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details"); click(host, "Edit");
    change(host, "Memory content", "Updated"); click(host, "Save");
    activeRun = "run-two"; host.render(); await host.settle();
    pending.resolve({ record: { ...record, id: "memory-edited", content: "Updated" } }); await host.settle();
    expect(html(host)).toContain(second.content);
    expect(html(host)).not.toContain(record.content);
    expect(html(host)).not.toContain("Updated");
    expect(api.updateRunMemory).toHaveBeenCalledExactlyOnceWith("run-one", record.id, { content: "Updated", tags: ["preference"] });
  });

  it("keeps memory readable without edit controls while disconnected", async () => {
    connectionState.gate.kind = "offline";
    const api = connect();
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details");
    expect(html(host)).toContain(record.content);
    expect(elements(host.tree).some((item) => item.type === "button" && item.props.children === "Edit")).toBe(false);
    expect(api.updateRunMemory).not.toHaveBeenCalled();
  });
});

describe("memory while its run executes", () => {
  const offered = (host: ActionHost, label: string) => elements(host.tree).some((item) => item.type === "button" && item.props.children === label);
  it.each(["running", "starting", "queued"] as const)("offers no Add memory, Edit or Delete while the run is %s, and offers them once it stops", async (phase) => {
    connectCreate();
    let status: string = phase;
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry"
      run={{ status } as unknown as DrawerProps["run"]} threadId={undefined} focus={undefined} />);
    await host.settle();
    expect(html(host)).toContain("Prefers concise answers");
    expect(offered(host, "Add memory")).toBe(false);
    click(host, "View details");
    expect(offered(host, "Edit")).toBe(false);
    expect(offered(host, "Delete")).toBe(false);
    status = "succeeded"; host.render(); await host.settle();
    expect(offered(host, "Add memory")).toBe(true);
  });
});
