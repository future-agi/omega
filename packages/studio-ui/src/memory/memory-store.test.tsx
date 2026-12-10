import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, deferred, type ControlProps } from "../presets/actions.test-helpers.js";
import { MemoryDrawer } from "./MemoryDrawer.js";
import type { StudioRunMemory, StudioRunStoreItem, StudioRunStoreItems, StudioRunStoreNamespaces, StudioStoreItem } from "@omega/studio-protocol/client";

vi.mock("react", async (original) => {
  const hooked = (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>());
  // Like React's own useId: stable across one component's renders, different for each instance.
  let made = 0;
  return { ...hooked, useId: () => hooked.useState(() => `:r${String(++made)}:`)[0] };
});
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
const hosts: ActionHost[] = [];
beforeEach(() => { vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: () => null, getElementById: () => null }); connectionState.gate.kind = "ready"; });
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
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
const buttons = (host: ActionHost) => elements(host.tree).filter((item) => item.type === "button");
function button(host: ActionHost, label: string) {
  const result = buttons(host).find((item) => item.props.children === label);
  expect(result, `button ${label}`).toBeDefined();
  return result!;
}
function click(host: ActionHost, label: string) {
  const target = button(host, label);
  expect(target.props.disabled).not.toBe(true);
  target.props.onClick!(); host.render();
}
function change(host: ActionHost, label: string, value: string) {
  const result = elements(host.tree).find((item) => ["input", "textarea", "select"].includes(String(item.type)) && item.props["aria-label"] === label);
  expect(result, `field ${label}`).toBeDefined();
  result!.props.onChange!({ target: { value, checked: false } }); host.render();
}

const STORE_MEMORY: StudioRunMemory = { available: false, reason: "This entry does not expose its memory store here.", entryStore: true };
const items: readonly StudioStoreItem[] = [
  { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" } },
  { namespace: ["users", "u1"], key: "notes", value: { text: "<b>likes tea</b>" } }
];
function connect(overrides: Partial<{
  memory: StudioRunMemory; namespaces: () => Promise<StudioRunStoreNamespaces>; search: () => Promise<StudioRunStoreItems>; item: () => Promise<StudioRunStoreItem>;
}> = {}) {
  const api = {
    getRunMemory: vi.fn(async () => overrides.memory ?? STORE_MEMORY),
    listRunStoreNamespaces: vi.fn(overrides.namespaces ?? (async (): Promise<StudioRunStoreNamespaces> => ({ available: true, namespaces: [["users", "u1"], ["users", "u2"]] }))),
    searchRunStore: vi.fn(overrides.search ?? (async (): Promise<StudioRunStoreItems> => ({ available: true, items }))),
    getRunStoreItem: vi.fn(overrides.item ?? (async (): Promise<StudioRunStoreItem> => ({ available: true, item: items[0]! }))),
    createRunMemory: vi.fn(), updateRunMemory: vi.fn(), deleteRunMemory: vi.fn()
  };
  connectionState.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
  return api;
}
async function open() {
  const host = new ActionHost(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="graph" run={undefined} threadId={undefined} focus={undefined} />);
  hosts.push(host);
  await host.settle(); await host.settle();
  return host;
}

describe("LangGraph Store in the Memory drawer", () => {
  it("lists the Store's namespaces for a LangGraph bridge run, read-only", async () => {
    const api = connect();
    const host = await open();
    expect(api.listRunStoreNamespaces).toHaveBeenCalledExactlyOnceWith("run-one");
    const page = html(host);
    for (const text of ["LangGraph Store", "Read-only", "users.u1", "users.u2", "Namespace prefix", "Filter (JSON)", "Limit"]) expect(page).toContain(text);
    expect(page).not.toContain("This entry does not expose its memory store here.");
    const labels = buttons(host).map((item) => String(item.props.children));
    for (const label of ["Add memory", "Edit", "Delete", "Save"]) expect(labels).not.toContain(label);
    expect(buttons(host).every((item) => item.props.disabled !== true)).toBe(true);
  });

  it("searches by namespace prefix, JSON filter and limit, and shows the items", async () => {
    const api = connect();
    const host = await open();
    change(host, "Namespace prefix", "users.u1");
    change(host, "Filter (JSON)", '{"theme":"dark"}');
    change(host, "Limit", "5");
    click(host, "Search"); await host.settle();
    expect(api.searchRunStore).toHaveBeenCalledExactlyOnceWith("run-one", { namespacePrefix: ["users", "u1"], filter: { theme: "dark" }, limit: 5 });
    const page = html(host);
    expect(page).toContain("2 items");
    for (const text of ["prefs", "notes", "&lt;b&gt;likes tea&lt;/b&gt;"]) expect(page).toContain(text);
    expect(page).not.toContain("<b>likes tea</b>");
  });

  it("searches a namespace when it is chosen from the list", async () => {
    const api = connect();
    const host = await open();
    click(host, "users.u2"); await host.settle();
    expect(api.searchRunStore).toHaveBeenCalledExactlyOnceWith("run-one", { namespacePrefix: ["users", "u2"], limit: 20 });
  });

  it("shows one item, and says when it is no longer there", async () => {
    let found = true;
    const api = connect({ item: async () => ({ available: true, item: found ? items[0]! : null }) });
    const host = await open();
    click(host, "Search"); await host.settle();
    click(host, "View item"); await host.settle();
    expect(api.getRunStoreItem).toHaveBeenCalledExactlyOnceWith("run-one", ["users", "u1"], "prefs");
    expect(html(host)).toContain("Store item");
    expect(html(host)).toContain('{\n  &quot;theme&quot;: &quot;dark&quot;\n}');
    click(host, "Back to results");
    found = false;
    click(host, "View item"); await host.settle();
    expect(html(host)).toContain("This item is no longer in the Store.");
  });

  it("leaves an open item on Escape and keeps the drawer, its search and its results", async () => {
    connect();
    const host = await open();
    click(host, "Search"); await host.settle();
    click(host, "View item"); await host.settle();
    expect(html(host)).toContain("Store item");
    const captured = vi.mocked(document.addEventListener).mock.calls.filter(([type, , capture]) => type === "keydown" && capture === true);
    expect(captured.length).toBeGreaterThan(0);
    const onKey = captured.at(-1)![1] as (event: Partial<KeyboardEvent>) => void;
    const event = { key: "Escape", defaultPrevented: false, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    onKey(event); host.render();
    expect(event.stopPropagation).toHaveBeenCalled();
    expect(html(host)).not.toContain("Store item");
    expect(buttons(host).filter((item) => item.props.children === "View item")).toHaveLength(items.length);
  });

  it("explains a malformed filter or limit instead of sending it", async () => {
    const api = connect();
    const host = await open();
    change(host, "Filter (JSON)", "[1]");
    click(host, "Search"); await host.settle();
    expect(html(host)).toContain("Filter must be a JSON object.");
    change(host, "Filter (JSON)", "");
    change(host, "Limit", "0");
    click(host, "Search"); await host.settle();
    expect(html(host)).toContain("Limit must be a whole number from 1 to 100.");
    change(host, "Limit", "20");
    change(host, "Namespace prefix", "users..u1");
    click(host, "Search"); await host.settle();
    expect(html(host)).toContain("Namespace parts are separated by single dots.");
    expect(api.searchRunStore).not.toHaveBeenCalled();
  });

  it("does not reopen an item whose read finishes after the user went back to the results", async () => {
    const pending = deferred<StudioRunStoreItem>();
    connect({ item: () => pending.promise });
    const host = await open();
    click(host, "Search"); await host.settle();
    click(host, "View item");
    expect(html(host)).toContain("Reading the item");
    click(host, "Back to results");
    pending.resolve({ available: true, item: items[0]! }); await host.settle();
    expect(html(host)).not.toContain("Store item");
    expect(html(host)).toContain("2 items");
  });

  it("searches when the form is submitted with Enter", async () => {
    const api = connect();
    const host = await open();
    const form = elements(host.tree).find((item) => item.type === "form")!;
    const submit = buttons(host).find((item) => item.props.children === "Search")?.props as { type?: string } | undefined;
    expect(submit?.type).toBe("submit");
    (form.props as { onSubmit: (event: { preventDefault: () => void }) => void }).onSubmit({ preventDefault: () => undefined }); host.render(); await host.settle();
    expect(api.searchRunStore).toHaveBeenCalledTimes(1);
  });

  it("names every bound the bridge enforces instead of reporting the Store unavailable", async () => {
    const api = connect({ item: async () => ({ available: true, item: items[0]! }) });
    const host = await open();
    for (const [prefix, filter, message] of [
      [Array.from({ length: 17 }, (_, index) => `p${String(index)}`).join("."), "", "Use at most 16 namespace parts."],
      ["x".repeat(129), "", "Each namespace part is 1–128 characters, without tabs, newlines or other control characters."],
      ["users.u\t1", "", "Each namespace part is 1–128 characters, without tabs, newlines or other control characters."],
      ["", JSON.stringify({ text: "x".repeat(70_000) }), "Filter must be at most 64 KiB."]
    ] as const) {
      change(host, "Namespace prefix", prefix);
      change(host, "Filter (JSON)", filter);
      click(host, "Search"); await host.settle();
      expect(html(host), prefix.slice(0, 20)).toContain(message);
    }
    expect(api.searchRunStore).not.toHaveBeenCalled();
  });

  it("offers no View item for a key the bridge cannot read back, and says why in one quiet line", async () => {
    const long = { namespace: ["users"], key: "k".repeat(1025), value: {} };
    const api = connect({ search: async () => ({ available: true, items: [long, items[0]!] }) });
    const host = await open();
    click(host, "Search"); await host.settle();
    expect(buttons(host).filter((item) => item.props.children === "View item")).toHaveLength(1);
    expect(html(host)).toContain("This key is longer than 1024 characters, so the item cannot be opened on its own.");
    expect(api.getRunStoreItem).not.toHaveBeenCalled();
  });

  it("shows the server's Store unavailable reason without search controls", async () => {
    connect({ namespaces: async () => ({ available: false, reason: "Store unavailable: this graph does not use the bridge's Store." }) });
    const host = await open();
    expect(html(host)).toContain("Store unavailable: this graph does not use the bridge&#x27;s Store.");
    expect(buttons(host).some((item) => item.props.children === "Search")).toBe(false);
  });

  it("turns a failed read into one calm Store unavailable line", async () => {
    connect({ namespaces: async () => { throw new Error("private socket detail"); } });
    const host = await open();
    expect(html(host)).toContain("Store unavailable. Reopen Memory to try again.");
    expect(html(host)).not.toContain("private socket detail");
    const search = connect({ search: async () => ({ available: false, reason: "Store unavailable: the bridge did not answer." }) });
    const second = await open();
    click(second, "Search"); await second.settle();
    expect(search.searchRunStore).toHaveBeenCalledTimes(1);
    expect(html(second)).toContain("Store unavailable: the bridge did not answer.");
  });

  it("leaves an Omega entry's unavailable memory exactly as before", async () => {
    const api = connect({ memory: { available: false, reason: "This entry does not expose its memory store here." } });
    const host = await open();
    expect(html(host)).toContain("This entry does not expose its memory store here.");
    expect(html(host)).not.toContain("LangGraph Store");
    expect(api.listRunStoreNamespaces).not.toHaveBeenCalled();
  });

  it("does not let a slow namespace read land on another run", async () => {
    const pending = deferred<StudioRunStoreNamespaces>();
    let calls = 0;
    connect({ namespaces: () => ++calls === 1 ? pending.promise : Promise.resolve({ available: true, namespaces: [["fresh"]] }) });
    let runId = "run-one";
    const host = new ActionHost(() => <MemoryDrawer runId={runId} close={() => undefined} entryId="graph" run={undefined} threadId={undefined} focus={undefined} />);
    hosts.push(host);
    await host.settle();
    runId = "run-two"; host.render(); await host.settle();
    pending.resolve({ available: true, namespaces: [["stale"]] }); await host.settle();
    expect(html(host)).toContain("fresh");
    expect(html(host)).not.toContain("stale");
  });
});

describe("LangGraph Store: focus, announcements and the namespace cap", () => {
  const focused: string[] = [];
  const present = new Set<string>();
  beforeEach(() => {
    focused.length = 0; present.clear();
    vi.stubGlobal("document", {
      addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: () => null,
      getElementById: (id: string) => present.has(id) ? { focus: () => { focused.push(id); } } : null
    });
  });
  const statuses = (host: ActionHost) => elements(host.tree).filter((item) => (item.props as { role?: string }).role === "status");
  const idOf = (host: ActionHost, found: (item: ReactElement<Props>) => boolean) => String((elements(host.tree).find(found)?.props as { id?: unknown } | undefined)?.id);
  const prefixId = (host: ActionHost) => idOf(host, (item) => item.type === "input" && item.props["aria-label"] === "Namespace prefix");
  // The browser's own id scope, read off its prefix field: the item heading is only in the tree once an item is open.
  const headingId = (host: ActionHost) => `${prefixId(host).replace(/store-prefix$/, "")}store-item-heading`;
  const viewIds = (host: ActionHost) => buttons(host).filter((item) => item.props.children === "View item").map((item) => String((item.props as { id?: unknown }).id));
  const storeIds = (host: ActionHost) => elements(host.tree).map((item) => (item.props as { id?: unknown }).id)
    .filter((id): id is string => typeof id === "string" && id.includes("store-"));
  const escape = () => {
    const captured = vi.mocked(document.addEventListener).mock.calls.filter(([type, , capture]) => type === "keydown" && capture === true);
    const onKey = captured.at(-1)![1] as (event: Partial<KeyboardEvent>) => void;
    onKey({ key: "Escape", defaultPrevented: false, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn() });
  };

  it("focuses the item heading when an item opens, and the item's View item button on Back", async () => {
    connect();
    const host = await open();
    click(host, "Search"); await host.settle();
    const view = viewIds(host)[1]!;
    present.add(headingId(host)); present.add(view);
    const second = buttons(host).filter((item) => item.props.children === "View item")[1]!;
    second.props.onClick!(); host.render(); await host.settle();
    expect(focused).toEqual([idOf(host, (item) => item.type === "h3" && item.props.children === "Store item")]);
    expect(focused).toEqual([headingId(host)]);
    click(host, "Back to results");
    expect(focused.at(-1)).toBe(view);
  });

  it("focuses the item's View item button on Escape, and the Namespace prefix field when that button is gone", async () => {
    connect();
    const host = await open();
    click(host, "Search"); await host.settle();
    const view = viewIds(host)[0]!;
    present.add(view);
    click(host, "View item"); await host.settle();
    focused.length = 0;
    escape(); host.render();
    expect(focused).toEqual([view]);
    present.clear(); present.add(prefixId(host));
    click(host, "View item"); await host.settle();
    focused.length = 0;
    escape(); host.render();
    expect(focused).toEqual([prefixId(host)]);
  });

  it("does not move focus when a search replaces an open item", async () => {
    connect();
    const host = await open();
    click(host, "Search"); await host.settle();
    present.add(headingId(host)); present.add(prefixId(host)); present.add(viewIds(host)[0]!);
    click(host, "View item"); await host.settle();
    focused.length = 0;
    click(host, "Search"); await host.settle();
    expect(focused).toEqual([]);
  });

  it("announces searching and the result count through one persistent status region", async () => {
    const pending = deferred<StudioRunStoreItems>();
    connect({ search: () => pending.promise });
    const host = await open();
    const region = () => statuses(host).filter((item) => item.type === "p");
    expect(region()).toHaveLength(1);
    expect(renderToStaticMarkup(<>{region()[0]}</>)).not.toContain("item");
    click(host, "Search");
    expect(region()).toHaveLength(1);
    expect(renderToStaticMarkup(<>{region()[0]}</>)).toContain("Searching the Store…");
    pending.resolve({ available: true, items }); await host.settle();
    expect(region()).toHaveLength(1);
    expect(renderToStaticMarkup(<>{region()[0]}</>)).toContain("2 items");
  });

  it("says an opened item's own failure in the status region, not an earlier form problem", async () => {
    connect({ item: async () => { throw new Error("down"); } });
    const host = await open();
    click(host, "Search"); await host.settle();
    change(host, "Filter (JSON)", "{");
    click(host, "Search"); await host.settle();
    expect(html(host)).toContain("Filter must be a JSON object.");
    click(host, "View item"); await host.settle();
    const region = statuses(host).filter((item) => item.type === "p");
    expect(renderToStaticMarkup(<>{region[0]}</>)).toContain("Store unavailable. Reopen Memory to try again.");
  });

  it("keeps two Store browsers' focus ids apart, so Back returns focus to its own View item", async () => {
    connect();
    const first = await open(), second = await open();
    click(first, "Search"); await first.settle();
    click(second, "Search"); await second.settle();
    expect(storeIds(first)).toHaveLength(3);
    expect(storeIds(first).filter((id) => storeIds(second).includes(id))).toEqual([]);
    for (const host of [first, second]) for (const id of [...viewIds(host), prefixId(host), headingId(host)]) present.add(id);
    const view = viewIds(second)[1]!;
    buttons(second).filter((item) => item.props.children === "View item")[1]!.props.onClick!(); second.render(); await second.settle();
    expect(focused).toEqual([headingId(second)]);
    expect(headingId(second)).not.toBe(headingId(first));
    focused.length = 0;
    click(second, "Back to results");
    expect(focused).toEqual([view]);
    expect(viewIds(first)).not.toContain(view);
  });

  it("says the namespace list shows up to 100, in words true whether or not more exist", async () => {
    const many = Array.from({ length: 100 }, (_, index) => ["ns", String(index)]);
    connect({ namespaces: async () => ({ available: true, namespaces: many }) });
    const capped = html(await open());
    expect(capped).toContain("Showing up to 100 namespaces. Type a namespace prefix to search others.");
    expect(capped).not.toContain("search the rest");
    connect({ namespaces: async () => ({ available: true, namespaces: many.slice(0, 99) }) });
    expect(html(await open())).not.toContain("Showing up to 100 namespaces");
  });
});
