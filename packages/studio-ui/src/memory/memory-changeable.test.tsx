import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StudioMemoryRecord, StudioRunMemory } from "@omega/studio-protocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, deferred, type ControlProps } from "../presets/actions.test-helpers.js";
import { MemoryBrowser, MemoryDrawer } from "./MemoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
// The extra optional fields keep the regression fixtures compatible with earlier protocol builds.
type RecordWithPermission = StudioMemoryRecord & { readonly changeable?: boolean; readonly shared?: boolean };
const base: RecordWithPermission = { id: "memory", scope: "session", content: "A useful fact", tags: [], createdAt: "2026-01-01T00:00:00Z" };
const sentence = "Shared memory: only an administrator can change it.";
const hosts: ActionHost[] = [];
beforeEach(() => vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() }));
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.unstubAllGlobals(); });
function controls(node: ReactNode): ReactElement<ControlProps>[] {
  const found: ReactElement<ControlProps>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<ControlProps>(child)) return;
    found.push(child);
    found.push(...controls(child.props.children));
  });
  return found;
}
function button(host: ActionHost, label: string) {
  const found = controls(host.tree).find((item) => item.props.children === label);
  expect(found, `button ${label}`).toBeDefined(); return found!;
}
function click(host: ActionHost, label: string) { button(host, label).props.onClick!(); host.render(); }
function mount(initial: RecordWithPermission) {
  let record = initial;
  const remove = vi.fn(async () => undefined), update = vi.fn(async () => record);
  const host = new ActionHost(() => <MemoryBrowser memory={{ available: true, records: [record] }} onDelete={remove} onUpdate={update} />);
  hosts.push(host); click(host, "View details");
  return { host, remove, update, replace: (next: RecordWithPermission) => { record = next; host.render(); } };
}
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);

describe("memory change controls", () => {
  it.each(["success", "failure"])("waits for authoritative permissions after creation when refresh ends in %s", async (outcome) => {
    const refresh = deferred<StudioRunMemory>();
    const api = {
      getRunMemory: vi.fn<() => Promise<StudioRunMemory>>()
        .mockResolvedValueOnce({ available: true, records: [], writableScopes: ["session"] })
        .mockImplementation(() => refresh.promise),
      createRunMemory: vi.fn(async () => ({ record: base }))
    };
    connectionState.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
    const host = new ActionHost(() => <MemoryDrawer runId="run" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
    hosts.push(host); await host.settle(); click(host, "Add memory");
    const field = controls(host.tree).find((item) => item.type === "textarea");
    expect(field).toBeDefined(); field!.props.onChange!({ target: { value: "A useful fact", checked: false } }); host.render();
    click(host, "Save"); await host.settle();
    expect(api.getRunMemory).toHaveBeenCalledTimes(2);
    expect(html(host)).toContain("Reading memories");
    expect(html(host)).not.toContain("View details");
    if (outcome === "failure") {
      refresh.reject(new Error("Unavailable")); await host.settle();
      expect(html(host)).toContain("Could not read memories");
      expect(html(host)).not.toMatch(/>(Edit|Delete|View details)<\/button>/);
    } else {
      refresh.resolve({ available: true, records: [{ ...base, changeable: false, shared: true }], writableScopes: ["session"] });
      await host.settle(); click(host, "View details");
      expect(html(host)).toContain(sentence);
      expect(html(host)).not.toMatch(/>(Edit|Delete)<\/button>/);
    }
  });
  it.each([true, undefined])("keeps Edit and Delete when changeable is %s", (changeable) => {
    const { host } = mount({ ...base, ...(changeable === undefined ? {} : { changeable }) });
    expect(html(host)).toContain(">Edit</button>"); expect(html(host)).toContain(">Delete</button>");
    expect(html(host)).not.toContain(sentence);
  });
  it.each<StudioMemoryRecord["scope"]>(["session", "global"])("explains shared %s memory without offering changes", (scope) => {
    const { host } = mount({ ...base, scope, changeable: false, shared: true });
    expect(html(host)).not.toMatch(/>(Edit|Delete)<\/button>/); expect(html(host)).toContain(sentence);
  });
  it("does not describe a non-shared read-only session as shared", () => {
    const { host } = mount({ ...base, changeable: false, shared: false });
    expect(html(host)).not.toMatch(/>(Edit|Delete)<\/button>/); expect(html(host)).not.toContain(sentence);
  });
  it.each(["Edit", "Delete"])("closes stale %s controls and refuses their callback when permission changes", async (action) => {
    const { host, replace, remove, update } = mount({ ...base, changeable: true });
    click(host, action);
    const stale = button(host, action === "Edit" ? "Save" : "Delete").props.onClick!;
    replace({ ...base, changeable: false, shared: true });
    expect(html(host)).not.toMatch(/>(Edit|Delete|Save|Keep)<\/button>/);
    stale(); await host.settle();
    expect(remove).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
    replace({ ...base, changeable: true });
    expect(html(host)).toContain(">Edit</button>"); expect(html(host)).not.toContain(">Save</button>");
  });
});
