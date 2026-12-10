import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, deferred, type ControlProps } from "../presets/actions.test-helpers.js";
import { MemoryDetail, MemoryDrawer } from "./MemoryDrawer.js";
import type { StudioMemoryRecord, StudioRunMemory } from "@omega/studio-protocol/client";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
const record: StudioMemoryRecord = { id: "memory-1", scope: "session", content: "Prefers concise answers", tags: [], createdAt: "2026-01-01T00:00:00.000Z" };
const hosts: ActionHost[] = [];
beforeEach(() => { vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() }); connectionState.gate.kind = "ready"; });
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
function mount(view: () => ReactNode) { const host = new ActionHost(view); hosts.push(host); return host; }
function buttons(node: ReactNode): ReactElement<ControlProps>[] {
  const found: ReactElement<ControlProps>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<ControlProps>(child)) return;
    if (child.type === "button") found.push(child);
    found.push(...buttons(child.props.children));
  });
  return found;
}
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
function click(host: ActionHost, label: string) {
  const button = buttons(host.tree).find((item) => item.props.children === label);
  expect(button, `button ${label}`).toBeDefined();
  expect(button!.props.disabled).not.toBe(true);
  button!.props.onClick!(); host.render();
}

describe("Memory delete confirmation", () => {
  it("asks inline before deleting and Keep dismisses without writing", async () => {
    const remove = vi.fn(async () => undefined);
    const host = mount(() => <MemoryDetail record={record} close={() => undefined} onDelete={remove} />);
    expect(html(host)).not.toContain("Delete this memory?");
    click(host, "Delete");
    expect(html(host)).toContain("Delete this memory? This can&#x27;t be undone.");
    expect(remove).not.toHaveBeenCalled();
    click(host, "Keep");
    expect(html(host)).not.toContain("Delete this memory?");
    expect(remove).not.toHaveBeenCalled();
    click(host, "Delete"); click(host, "Delete"); await host.settle();
    expect(remove).toHaveBeenCalledExactlyOnceWith(record.id);
  });

  it("shows one calm error line and lets the user keep the record", async () => {
    const remove = vi.fn(async () => { throw new Error("private backend detail"); });
    const host = mount(() => <MemoryDetail record={record} close={() => undefined} onDelete={remove} />);
    click(host, "Delete"); click(host, "Delete"); await host.settle();
    expect(html(host)).toContain("Could not delete this memory. Try again.");
    expect(html(host)).not.toContain("private backend detail");
    expect(html(host)).toContain(record.content);
    click(host, "Keep");
    expect(html(host)).not.toContain("Could not delete this memory.");
  });

  it("does not send a second delete while the first is pending", async () => {
    const pending = deferred<void>();
    const remove = vi.fn(() => pending.promise);
    const host = mount(() => <MemoryDetail record={record} close={() => undefined} onDelete={remove} />);
    click(host, "Delete"); click(host, "Delete");
    expect(buttons(host.tree).filter((button) => ["Delete", "Keep"].includes(String(button.props.children))).every((button) => button.props.disabled)).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    pending.resolve(); await host.settle();
  });

  it("refreshes the drawer list after the confirmed delete", async () => {
    const api = {
      getRunMemory: vi.fn<() => Promise<StudioRunMemory>>().mockResolvedValueOnce({ available: true, records: [record] }).mockResolvedValue({ available: true, records: [] }),
      deleteRunMemory: vi.fn(async () => ({ deleted: true as const }))
    };
    connectionState.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details"); click(host, "Delete");
    expect(api.deleteRunMemory).not.toHaveBeenCalled();
    click(host, "Delete"); await host.settle();
    expect(api.deleteRunMemory).toHaveBeenCalledExactlyOnceWith("run-one", record.id);
    expect(api.getRunMemory).toHaveBeenCalledTimes(2);
    expect(html(host)).toContain("No memories for this conversation yet.");
    expect(html(host)).not.toContain(record.content);
  });

  it("does not replace another run's list when an earlier delete finishes", async () => {
    const pending = deferred<{ deleted: true }>();
    const second = { ...record, id: "memory-2", content: "Another conversation" };
    const api = {
      getRunMemory: vi.fn(async (id: string) => ({ available: true as const, records: id === "run-one" ? [record] : [second] })),
      deleteRunMemory: vi.fn(() => pending.promise)
    };
    connectionState.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
    let activeRun = "run-one";
    const host = mount(() => <MemoryDrawer runId={activeRun} close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details"); click(host, "Delete"); click(host, "Delete");
    activeRun = "run-two"; host.render(); await host.settle();
    expect(html(host)).toContain(second.content);
    pending.resolve({ deleted: true }); await host.settle();
    expect(html(host)).toContain(second.content);
    expect(html(host)).not.toContain(record.content);
    expect(api.deleteRunMemory).toHaveBeenCalledExactlyOnceWith("run-one", record.id);
  });

  it("shows a calm read error if refreshing after a successful delete fails", async () => {
    const api = {
      getRunMemory: vi.fn<() => Promise<StudioRunMemory>>().mockResolvedValueOnce({ available: true, records: [record] }).mockRejectedValue(new Error("private read failure")),
      deleteRunMemory: vi.fn(async () => ({ deleted: true as const }))
    };
    connectionState.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details"); click(host, "Delete"); click(host, "Delete"); await host.settle();
    expect(html(host)).toContain("Could not read memories. Reopen Memory to try again.");
    expect(html(host)).not.toContain(record.content);
    expect(html(host)).not.toContain("private read failure");
    expect(api.deleteRunMemory).toHaveBeenCalledTimes(1);
  });

  it("keeps memory readable without delete controls while disconnected", async () => {
    connectionState.gate.kind = "offline";
    connectionState.connection.call.mockImplementation((callback: (client: unknown) => unknown) => callback({
      getRunMemory: async () => ({ available: true, records: [record] })
    }));
    const host = mount(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle(); click(host, "View details");
    expect(html(host)).toContain(record.content);
    expect(buttons(host.tree).some((button) => button.props.children === "Delete")).toBe(false);
  });
});
